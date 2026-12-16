// OAR's suggested CLI versions, read live (docs/contracts/suggested-runtime-versions.md).
//
// The web's model field says "a newer {runtime} version adds models" when the
// Computer's CLI is below OAR's suggested floor. That floor shipped only inside
// the @botiverse/oar package, so a new model needed an OAR release and a Raft
// bump first. Behind SUGGESTED_RUNTIME_VERSIONS_LIVE_FEATURE_FLAG_KEY each
// server process now reads OAR's published copy of the same manifest about
// hourly and serves the merge on the machine list (`suggestedRuntimeVersions`).
//
// What the remote copy can and cannot do:
// - It only moves the hint's version and reason text. Each entry served is
//   `{ version, reason }`; every other field (evidence URLs, anything new) is
//   dropped, and nothing here is read by the upgrade path (the daemon upgrades
//   to whatever its installer resolves, never to this version).
// - A runtime id must be in the bundled manifest or Raft's runtime catalog
//   (RUNTIMES): those are the only ids the web looks a hint up by.
// - A version must be plain semver (no `v`, no build metadata) and at least the
//   bundled one: a lower or invalid entry is dropped and the bundled one kept.
// - The reason is cut to plain text: tags, URLs and markup characters removed,
//   whitespace collapsed, at most REASON_MAX_CHARS.
// - Unreachable, non-200, redirected, oversized, slow or invalid: the bundled
//   copy (or the last good merge) stays. Readers never wait for GitHub.

import {
  SUGGESTED_VERSIONS_URL,
  checkSuggestedVersion,
  parseSuggestedVersions,
  suggestedVersions as bundledSuggestedVersions,
} from "@botiverse/oar/suggested-versions";
import type { SuggestedVersionEntry, SuggestedVersionsManifest } from "@botiverse/oar/suggested-versions";
import { RUNTIMES } from "@botiverse/raft-shared";
import { isPrivacyModeOn } from "../config/privacyMode";
import { addTraceEvent, errorClassOf, withTraceRoot } from "../tracing/semanticTrace";

export const SUGGESTED_VERSIONS_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
/** Up to this much is added to each wait so replicas don't fetch in step. */
export const SUGGESTED_VERSIONS_REFRESH_JITTER_MS = 10 * 60 * 1000;
/** After a failed fetch, try again sooner than the full interval. */
export const SUGGESTED_VERSIONS_RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
export const SUGGESTED_VERSIONS_FETCH_TIMEOUT_MS = 5_000;
export const SUGGESTED_VERSIONS_MAX_BODY_BYTES = 64 * 1024;
export const SUGGESTED_VERSIONS_REASON_MAX_CHARS = 160;
const VERSION_MAX_CHARS = 64;

/** The one served entry shape: the hint's version and reason, nothing else. */
export interface ServedSuggestedVersionEntry {
  readonly version: string;
  readonly reason: string;
}

/** `suggestedRuntimeVersions` on `GET /api/servers/:id/machines`; parses with OAR's `parseSuggestedVersions`. */
export interface ServedSuggestedVersions {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly runtimes: Readonly<Record<string, ServedSuggestedVersionEntry>>;
}

export type SuggestedVersionsFetchFailure =
  | "timeout"
  | "network"
  | "http_status"
  | "too_large"
  | "invalid_json"
  | "invalid_manifest";

export type SuggestedVersionDropReason = "unknown_runtime" | "invalid_version" | "lower_version" | "invalid_reason";

export const SUGGESTED_VERSIONS_FETCH_FAILED_EVENT = "suggested_runtime_versions.fetch_failed";
export const SUGGESTED_VERSIONS_ENTRY_DROPPED_EVENT = "suggested_runtime_versions.entry_dropped";

const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Plain semver as OAR compares it, without a `v` prefix or build metadata, and short. */
export function isStrictSuggestedVersion(value: string): boolean {
  return value.length <= VERSION_MAX_CHARS && STRICT_SEMVER.test(value);
}

const HTML_TAG = /<[^>]*>?/gu;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/gu;
const URL_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|javascript:|data:)\S*/giu;
// A bare host (`example.com`, `evil.io/path`) a renderer might autolink.
const BARE_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b(?:\/\S*)?/giu;
// Letters, marks, digits, spaces and ordinary sentence punctuation (ASCII and
// CJK full-width). Everything else (`<>[]{}` backticks, `*#|~^\` `=`, `@`,
// controls, bidi overrides, emoji) goes.
const DISALLOWED_REASON_CHARS = /[^\p{L}\p{M}\p{N} .,;:!?'"()/+\-_%&，。；：！？（）、]/gu;

/** How much of a served reason is sanitised at all; the rest is dropped unread. */
export const SUGGESTED_VERSIONS_REASON_INPUT_MAX_CHARS = 1_000;

/**
 * What of a served reason the filters see: its first
 * SUGGESTED_VERSIONS_REASON_INPUT_MAX_CHARS code points, NFKC-normalised, cut
 * to the same count again. Some filters are quadratic on a crafted string, and
 * the 64 KiB body cap alone would let one refresh hold the event loop for
 * seconds; NFKC can expand one character into many (U+FDFA into 18), hence the
 * second cut. Far above the 160 kept, so a real reason arrives whole. (A code
 * point is at most two UTF-16 units, so the first slice never drops one kept.)
 */
export function boundedReasonInput(raw: string): string {
  const firstCodePoints = (text: string) => Array.from(text.slice(0, SUGGESTED_VERSIONS_REASON_INPUT_MAX_CHARS * 2))
    .slice(0, SUGGESTED_VERSIONS_REASON_INPUT_MAX_CHARS)
    .join("");
  return firstCodePoints(firstCodePoints(raw).normalize("NFKC"));
}

/**
 * The reason as plain text: no tags, links, URLs or markup characters, one
 * line, at most SUGGESTED_VERSIONS_REASON_MAX_CHARS characters. Empty when
 * nothing readable is left. Characters are filtered before URLs and hosts are
 * looked for, so a removed character (a zero-width space, a soft hyphen, `★`)
 * can't hide one: `evil\u200B.com` is `evil.com` by then, and goes. Repeated
 * until nothing changes.
 */
export function sanitizeSuggestedVersionReason(raw: string): string {
  let text = boundedReasonInput(raw);
  for (let pass = 0; pass < 5; pass += 1) {
    const before = text;
    text = text
      .normalize("NFKC")
      .replace(MARKDOWN_LINK, "$1")
      .replace(HTML_TAG, " ")
      .replace(/\s+/gu, " ")
      .replace(DISALLOWED_REASON_CHARS, "")
      .replace(URL_LIKE, " ")
      .replace(BARE_HOST, " ")
      .replace(/ {2,}/gu, " ")
      .trim();
    if (text === before) break;
  }
  const chars = Array.from(text);
  if (chars.length <= SUGGESTED_VERSIONS_REASON_MAX_CHARS) return text;
  return `${chars.slice(0, SUGGESTED_VERSIONS_REASON_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** Runtime ids the remote copy may name: the bundled manifest's and Raft's runtime catalog's. */
export function allowedSuggestedVersionRuntimeIds(
  bundled: SuggestedVersionsManifest = bundledSuggestedVersions,
): ReadonlySet<string> {
  return new Set([...Object.keys(bundled.runtimes), ...RUNTIMES.map((runtime) => runtime.id)]);
}

function servedEntry(entry: SuggestedVersionEntry): ServedSuggestedVersionEntry {
  return { version: entry.version, reason: entry.reason };
}

function bundledServed(bundled: SuggestedVersionsManifest): Record<string, ServedSuggestedVersionEntry> {
  const runtimes: Record<string, ServedSuggestedVersionEntry> = {};
  for (const [id, entry] of Object.entries(bundled.runtimes)) runtimes[id] = servedEntry(entry);
  return runtimes;
}

const UPDATED_AT = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+Z)?$/u;

export interface MergeOutcome {
  manifest: ServedSuggestedVersions;
  dropped: Array<{ runtime: string | null; reason: SuggestedVersionDropReason }>;
}

/**
 * The bundled manifest with each acceptable remote entry laid over it. A
 * runtime the remote copy leaves out, or names with an entry that fails a
 * rule, keeps its bundled entry. `dropped[].runtime` is null for an id that is
 * not allowed (remote text is never reported).
 */
export function mergeSuggestedVersions(
  remote: SuggestedVersionsManifest,
  bundled: SuggestedVersionsManifest = bundledSuggestedVersions,
): MergeOutcome {
  const allowed = allowedSuggestedVersionRuntimeIds(bundled);
  const runtimes = bundledServed(bundled);
  const dropped: MergeOutcome["dropped"] = [];
  for (const [id, entry] of Object.entries(remote.runtimes)) {
    if (!allowed.has(id)) {
      dropped.push({ runtime: null, reason: "unknown_runtime" });
      continue;
    }
    if (!isStrictSuggestedVersion(entry.version)) {
      dropped.push({ runtime: id, reason: "invalid_version" });
      continue;
    }
    // Same comparator as the web's hint: advice for "installed = remote
    // version" against the bundled floor means the remote one is lower.
    if (Object.hasOwn(bundled.runtimes, id) && checkSuggestedVersion(id, entry.version, bundled) !== null) {
      dropped.push({ runtime: id, reason: "lower_version" });
      continue;
    }
    const reason = sanitizeSuggestedVersionReason(entry.reason);
    if (!reason) {
      dropped.push({ runtime: id, reason: "invalid_reason" });
      continue;
    }
    runtimes[id] = { version: entry.version, reason };
  }
  const updatedAt = UPDATED_AT.test(remote.updatedAt) ? remote.updatedAt : bundled.updatedAt;
  return { manifest: { schemaVersion: 1, updatedAt, runtimes }, dropped };
}

type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

class FetchFailure extends Error {
  constructor(readonly failure: SuggestedVersionsFetchFailure, readonly status?: number) {
    super(failure);
  }
}

async function readCappedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FetchFailure("too_large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  // The timeout covers the body too, whatever the fetch does with its signal.
  const onAbort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new FetchFailure("timeout");
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FetchFailure("too_large");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** One read of the fixed OAR URL, validated with OAR's parser; throws FetchFailure. */
async function fetchRemoteManifest(fetchImpl: FetchImpl, timeoutMs: number): Promise<SuggestedVersionsManifest> {
  let response: Response;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetchImpl(SUGGESTED_VERSIONS_URL, {
      signal,
      redirect: "error",
      headers: { accept: "application/json, text/plain" },
    });
  } catch {
    throw new FetchFailure(signal.aborted ? "timeout" : "network");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new FetchFailure("http_status", response.status);
  }
  let text: string;
  try {
    text = await readCappedBody(response, SUGGESTED_VERSIONS_MAX_BODY_BYTES, signal);
  } catch (error) {
    if (error instanceof FetchFailure) throw error;
    throw new FetchFailure(signal.aborted ? "timeout" : "network");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FetchFailure("invalid_json");
  }
  const manifest = parseSuggestedVersions(raw);
  if (!manifest) throw new FetchFailure("invalid_manifest");
  return manifest;
}

export interface SuggestedRuntimeVersionsSourceOptions {
  fetchImpl?: FetchImpl;
  /** Whether the live read is on now (the flag); a throw counts as off. */
  isEnabled?: () => Promise<boolean>;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;
  bundled?: SuggestedVersionsManifest;
}

export interface SuggestedRuntimeVersionsSource {
  /**
   * What the machine list serves: the last good merge while the flag is on,
   * else null (the web then uses its bundled copy). Never waits on the
   * network: a due refresh starts in the background.
   */
  current(): Promise<ServedSuggestedVersions | null>;
  /** Tests: the refresh `current()` last started, if any. */
  pendingRefresh(): Promise<void> | null;
}

export function createSuggestedRuntimeVersionsSource(
  options: SuggestedRuntimeVersionsSourceOptions = {},
): SuggestedRuntimeVersionsSource {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const isEnabled = options.isEnabled ?? isLiveSuggestedVersionsFlagOn;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? SUGGESTED_VERSIONS_FETCH_TIMEOUT_MS;
  const bundled = options.bundled ?? bundledSuggestedVersions;

  let lastGood: ServedSuggestedVersions | null = null;
  let nextRefreshAt = 0;
  let inFlight: Promise<void> | null = null;

  const scheduleNext = (baseMs: number) => {
    nextRefreshAt = now() + baseMs + Math.floor(random() * SUGGESTED_VERSIONS_REFRESH_JITTER_MS);
  };

  const refresh = () =>
    withTraceRoot(null, "server.suggested_runtime_versions.refresh", { surface: "server", kind: "internal" }, async () => {
      // Until this attempt succeeds, the next is the failure retry, even if
      // something below throws.
      scheduleNext(SUGGESTED_VERSIONS_RETRY_AFTER_FAILURE_MS);
      let remote: SuggestedVersionsManifest;
      try {
        remote = await fetchRemoteManifest(fetchImpl, timeoutMs);
      } catch (error) {
        const failure = error instanceof FetchFailure ? error.failure : "network";
        const status = error instanceof FetchFailure ? error.status : undefined;
        addTraceEvent(SUGGESTED_VERSIONS_FETCH_FAILED_EVENT, {
          failure,
          ...(status !== undefined ? { http_status: status } : {}),
          ...(error instanceof FetchFailure ? {} : { error_class: errorClassOf(error) }),
        });
        console.warn(`[suggested-runtime-versions] fetch failed: ${failure}${status !== undefined ? ` (HTTP ${status})` : ""}; keeping ${lastGood ? "the last good copy" : "the bundled copy"}`);
        return;
      }
      const { manifest, dropped } = mergeSuggestedVersions(remote, bundled);
      lastGood = manifest;
      scheduleNext(SUGGESTED_VERSIONS_REFRESH_INTERVAL_MS);
      for (const drop of dropped) {
        addTraceEvent(SUGGESTED_VERSIONS_ENTRY_DROPPED_EVENT, {
          reason: drop.reason,
          ...(drop.runtime ? { runtime: drop.runtime } : {}),
        });
      }
      if (dropped.length > 0) {
        console.warn(`[suggested-runtime-versions] dropped ${dropped.length} entr${dropped.length === 1 ? "y" : "ies"}: ${dropped.map((d) => `${d.runtime ?? "(unknown runtime)"}=${d.reason}`).join(", ")}`);
      }
    });

  return {
    async current() {
      if (isPrivacyModeOn()) return null;
      let enabled = false;
      try {
        enabled = await isEnabled();
      } catch {
        enabled = false;
      }
      if (!enabled) return null;
      if (!inFlight && now() >= nextRefreshAt) {
        inFlight = refresh()
          .catch(() => {})
          .finally(() => {
            inFlight = null;
          });
      }
      return lastGood;
    },
    pendingRefresh() {
      return inFlight;
    },
  };
}

async function isLiveSuggestedVersionsFlagOn(): Promise<boolean> {
  const [{ evaluateGlobalFeatureFlag, SUGGESTED_RUNTIME_VERSIONS_LIVE_FEATURE_FLAG_KEY }, { cachedGlobalFlagEvaluation }] =
    await Promise.all([import("./featureFlagService"), import("./featureFlagReadCache")]);
  const answer = await cachedGlobalFlagEvaluation(SUGGESTED_RUNTIME_VERSIONS_LIVE_FEATURE_FLAG_KEY, async () => {
    const evaluation = await evaluateGlobalFeatureFlag(SUGGESTED_RUNTIME_VERSIONS_LIVE_FEATURE_FLAG_KEY);
    return { enabled: evaluation.enabled, variant: evaluation.variant ?? null };
  });
  return answer.enabled;
}

let processSource: SuggestedRuntimeVersionsSource | null = null;

/** The process's one source (one fetch per process, whatever the request rate). */
export function getServedSuggestedRuntimeVersions(): Promise<ServedSuggestedVersions | null> {
  processSource ??= createSuggestedRuntimeVersionsSource();
  return processSource.current();
}

export function __resetSuggestedRuntimeVersionsForTest(): void {
  processSource = null;
}
