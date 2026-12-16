// The desktop's cached first paint, step 0: shadow mode (#proj-desktop:#72; docs/frontend/local-tables.md,
// "The boot conversation's latest page"; boot timing fields in docs/frontend/boot-requests.md, "Measuring").
//
// Writes the boot conversation's latest page encrypted, reads and decrypts it at the next boot, and only reports
// what it would have done (`cached_paint`, `cached_paint_ms`, `cached_age_bucket`, `cached_diff`, and how long each step
// of the read took: `cached_start_ms`, `cached_key_ms`, `cached_read_ms`, `cached_decrypt_ms`, `cached_build_ms`,
// `cached_rows`). A read still running at boot timing's report (`shadow_late`) is reported once more when it settles
// (`slock.web.cached_paint_late`: how late, and which step was slow). Nothing read
// from the device is shown, and nothing of it reaches any store: the decrypted rows are reduced to their
// (id, seq, revision, deletedAt) shapes for `cached_diff` and dropped.
//
// Rules (each one tested in tests/cachedFirstPaint*.test.ts):
// - Raft Desktop only, behind `desktop_cached_first_paint` (the bridge's `enabled`); a browser has no bridge.
// - Written only from a page the server just answered (`pageLanded`, called by messageStore's latest-page loader
//   before it writes the store), never from rows read here: there is no path from `boot` to `replacePage`.
// - Written 300 ms after the page lands, and on `pagehide`; only once /auth/me confirmed that same person and the
//   server list confirmed the server. One page per (environment, server, person): the newest replaces the last.
// - No key, no cache: the key is main's (safeStorage); without OS encryption there is none (`skipped_no_key`).
// - `forget` (sign-out, 401, refresh refused, another person): deletes the person's rows and destroys their key,
//   after any write already queued, and a write the page had not started yet is dropped (userGeneration).
// - Not used when /auth/me last succeeded more than 7 days ago (`miss_stale`); pages older than 30 days are
//   deleted, and so is everything of anyone but the stored session's person.

import type { DesktopCachedFirstPaintBridge } from "@botiverse/raft-shared";
import { decryptRecord, encryptRecord, importCachedFirstPaintKey, recordAdditionalData } from "./crypto";
import type { CachedFirstPaintStore, CachedMessageRecord } from "./store";
import {
  CACHED_FIRST_PAINT_CONSUMER_ID,
  cachedAgeBucket,
  cachedDiff,
  compareRows,
  displayRowOf,
  indexColumnsOf,
  latestPageWindow,
  rowShapeOf,
  segmentFromMessageWindow,
} from "./rows";
import type { CachedAgeBucket, CachedDiff, CachedRowShape, CachedScopeKind } from "./rows";

export const CACHED_FIRST_PAINT_WRITE_DELAY_MS = 300;
/** Not used when /auth/me last succeeded longer ago than this. */
export const CACHED_FIRST_PAINT_MAX_AUTH_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Deleted when saved longer ago than this (the local tables' limit). */
export const CACHED_FIRST_PAINT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A write waiting for /auth/me or the server list tries again this many times, then is dropped. */
const WRITE_ATTEMPTS = 40;

/**
 * `cached_paint`. Step 0 never shows anything, so never `shown`:
 * - `shadow_ready`: the rows were decrypted before the boot's first content: step 1 would have shown them;
 * - `shadow_late`: the boot's content came before the rows were ready (nothing would have been gained);
 * - `miss_none`: nothing kept for this person and server (or no stored session, no server known yet);
 * - `miss_key`: what is kept is another conversation than the one this boot opens;
 * - `miss_stale`: /auth/me last succeeded more than 7 days ago;
 * - `miss_decrypt`: a row did not decrypt (lost key, damaged record);
 * - `skipped_link`: a `thread=` / `msg=` link or a remembered scroll position (not the latest page);
 * - `skipped_expired_token`: the stored token had expired (the boot refreshes first);
 * - `skipped_flag`: `desktop_cached_first_paint` off, or a shell without it;
 * - `skipped_no_key`: no OS encryption for the key (safeStorage unavailable, Linux `basic_text`);
 * - `discarded_auth`: the session ended during the boot (401, sign-out, another person): dropped.
 */
export type CachedPaint =
  | "shadow_ready"
  | "shadow_late"
  | "miss_none"
  | "miss_key"
  | "miss_stale"
  | "miss_decrypt"
  | "skipped_link"
  | "skipped_expired_token"
  | "skipped_flag"
  | "skipped_no_key"
  | "discarded_auth";

/**
 * How long each step of the boot read took (null: not finished by then, or a row failed to decrypt or match). The steps
 * run one after another (decrypt and build row by row, each summed):
 * - `cached_start_ms`: the read started, ms since navigation start (after the device's tables named the server);
 * - `cached_key_ms`: the person's key from main over the bridge (safeStorage) and its import;
 * - `cached_read_ms`: the kept page and the person's /auth/me record from IndexedDB;
 * - `cached_decrypt_ms`: every row decrypted (AES-GCM) and parsed;
 * - `cached_build_ms`: the rows' shapes built and checked against their records;
 * - `cached_rows`: how many rows were decrypted.
 */
export interface CachedReadPhases {
  cached_start_ms: number | null;
  cached_key_ms: number | null;
  cached_read_ms: number | null;
  cached_decrypt_ms: number | null;
  cached_build_ms: number | null;
  cached_rows: number | null;
}

export interface CachedPaintAttrs extends CachedReadPhases {
  cached_paint: CachedPaint | null;
  cached_paint_ms: number | null;
  cached_age_bucket: CachedAgeBucket | null;
  cached_diff: CachedDiff | null;
}

const NO_READ_PHASES: CachedReadPhases = { cached_start_ms: null, cached_key_ms: null, cached_read_ms: null, cached_decrypt_ms: null, cached_build_ms: null, cached_rows: null };

export const NO_CACHED_PAINT_ATTRS: CachedPaintAttrs = { cached_paint: null, cached_paint_ms: null, cached_age_bucket: null, cached_diff: null, ...NO_READ_PHASES };

/**
 * `slock.web.cached_paint_late`: a boot read still running when boot timing reported (`shadow_late`), once it settled.
 * `cached_paint` is what it settled to (`shadow_ready`: the rows were decrypted, too late; or a miss, as in boot
 * timing), `cached_paint_ms` when (ms since navigation start, whatever the outcome), `boot_reported_ms` when boot
 * timing reported: `cached_paint_ms - boot_reported_ms` is how late it was.
 */
export interface CachedPaintLateAttrs extends CachedReadPhases {
  cached_paint: CachedPaint;
  cached_paint_ms: number;
  boot_reported_ms: number;
  cached_age_bucket: CachedAgeBucket | null;
}

/** What the boot opens, known once the device's tables are read. */
export interface CachedBootTarget {
  /** The stored session's person; null without one. */
  principalId: string | null;
  tokenExpired: boolean;
  serverId: string | null;
  /** The conversation whose latest page the boot opens; null when it is not known before the server answers. */
  conversationId: string | null;
}

export type CachedBootLanding = "conversation" | "link" | "other";

export interface LandedPage {
  serverId: string;
  /** The person the page was read for. */
  principalId: string;
  /** Null when the conversation's kind is not known (or a thread): compared at boot, never written. */
  scopeKind: CachedScopeKind | null;
  scopeId: string;
  /** The rows exactly as the server answered them. */
  rows: readonly unknown[];
  hasMore: boolean;
  historyLimited: boolean;
}

export interface CachedFirstPaintDeps {
  store: CachedFirstPaintStore;
  /** Raft Desktop's bridge; null in a browser or a shell without it. */
  bridge(): DesktopCachedFirstPaintBridge | null;
  environmentId(): string;
  /** Epoch ms. */
  now(): number;
  /** Ms since navigation start, as boot timing counts. */
  sinceNavigation(): number;
  userGeneration(principalId: string): number;
  /** The person /auth/me confirmed (the auth store's user), or null. */
  confirmedPerson(): string | null;
  /** Whether the server list confirmed this server. */
  serverConfirmed(serverId: string): boolean;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
  /** Sends `slock.web.cached_paint_late` (boot timing's emitter); absent, nothing is sent. */
  reportLate?(attrs: CachedPaintLateAttrs): void;
}

interface BootState {
  paint: CachedPaint | "pending";
  paintMs: number | null;
  ageBucket: CachedAgeBucket | null;
  diff: CachedDiff | null;
  principalId: string | null;
  serverId: string | null;
  scopeId: string | null;
  shapes: CachedRowShape[] | null;
  /** The boot's first fresh page (of the cached conversation, once that is known), and whose it is. */
  fresh: { principalId: string; serverId: string; scopeId: string; shapes: CachedRowShape[] } | null;
  phases: CachedReadPhases;
  /** Set when boot timing reported while the read was still running (ms since navigation start). */
  lateReportedMs: number | null;
}

interface PendingWrite {
  page: LandedPage;
  generation: number;
  attempts: number;
}

export interface CachedFirstPaint {
  boot(landing: CachedBootLanding, target: () => Promise<CachedBootTarget>): Promise<void>;
  pageLanded(page: LandedPage): void;
  authChecked(principalId: string): Promise<void>;
  forget(principalId: string): Promise<void>;
  flush(): Promise<void>;
  /** Boot timing's fields, at its report; `windowKind` is the first window's (latest / message / remembered). */
  bootAttrs(windowKind: "latest" | "message" | "remembered" | null): CachedPaintAttrs;
}

function shapesOf(rows: readonly unknown[]): CachedRowShape[] {
  return rows.map(rowShapeOf).filter((row): row is CachedRowShape => row !== null).sort(compareRows);
}

export function createCachedFirstPaint(deps: CachedFirstPaintDeps): CachedFirstPaint {
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let bootState: BootState | null = null;
  let reported = false;
  let pending: PendingWrite | null = null;
  let timer: unknown = null;
  let queue: Promise<unknown> = Promise.resolve();
  const keys = new Map<string, Promise<CryptoKey | null>>();
  const lastAuthWrite = new Map<string, number>();

  /** Storage work, one at a time in order: a forget queued after a write runs after it. */
  const run = (work: () => Promise<unknown>): Promise<void> => {
    const next = queue.then(work).catch(() => {});
    queue = next;
    return next.then(() => {});
  };

  const keyName = (environmentId: string, principalId: string) => `${environmentId}\n${principalId}`;

  /** The person's key as a non-extractable CryptoKey; null without one. `no_key` when the OS has no encryption for it. */
  async function cryptoKey(bridge: DesktopCachedFirstPaintBridge, environmentId: string, principalId: string, create: boolean): Promise<CryptoKey | null | "no_key"> {
    const name = keyName(environmentId, principalId);
    const held = keys.get(name);
    if (held) {
      const key = await held;
      if (key) return key;
    }
    const answer = await bridge.key(environmentId, principalId, create);
    if (answer.status === "no_key") return "no_key";
    if (answer.status !== "ok") return null;
    const imported = importCachedFirstPaintKey(answer.key);
    keys.set(name, imported.catch(() => null));
    return imported;
  }

  function messageAdditionalData(row: Pick<CachedMessageRecord, "environmentId" | "serverId" | "principalId" | "consumerId" | "scopeKind" | "scopeId" | "id" | "seq">): Uint8Array<ArrayBuffer> {
    return recordAdditionalData([row.environmentId, row.serverId, row.principalId, row.consumerId, row.scopeKind, row.scopeId, row.id, String(row.seq)]);
  }

  function settleBoot(paint: CachedPaint): void {
    if (!bootState || bootState.paint !== "pending") return;
    bootState.paint = paint;
    reportLate(deps.sinceNavigation());
  }

  /** A read boot timing reported as `shadow_late` has settled: says when, and what each step took. Once. */
  function reportLate(settledMs: number): void {
    if (!bootState || bootState.lateReportedMs === null || bootState.paint === "pending") return;
    const attrs: CachedPaintLateAttrs = {
      cached_paint: bootState.paint,
      cached_paint_ms: settledMs,
      boot_reported_ms: bootState.lateReportedMs,
      cached_age_bucket: bootState.ageBucket,
      ...bootState.phases,
    };
    bootState.lateReportedMs = null;
    try {
      deps.reportLate?.(attrs);
    } catch {
      // Telemetry must never affect the boot.
    }
  }

  function diffIfBoth(): void {
    if (!bootState || bootState.diff !== null || !bootState.shapes || !bootState.fresh) return;
    const { fresh } = bootState;
    if (fresh.principalId !== bootState.principalId || fresh.serverId !== bootState.serverId || fresh.scopeId !== bootState.scopeId) return;
    bootState.diff = cachedDiff(bootState.shapes, fresh.shapes);
  }

  async function cleanUp(bridge: DesktopCachedFirstPaintBridge, keep: string | null): Promise<void> {
    await run(async () => {
      for (const { environmentId: env, principalId } of await deps.store.listPrincipals()) {
        if (principalId === keep) continue;
        await deps.store.deletePrincipal(principalId);
        keys.delete(keyName(env, principalId));
        await bridge.destroyKey(env, principalId).catch(() => {});
      }
      await deps.store.deleteSavedBefore(deps.now() - CACHED_FIRST_PAINT_MAX_AGE_MS);
    });
  }

  async function readBoot(bridge: DesktopCachedFirstPaintBridge, target: CachedBootTarget): Promise<void> {
    const environmentId = deps.environmentId();
    const { principalId, serverId, conversationId } = target;
    if (!principalId) return settleBoot("miss_none");
    if (target.tokenExpired) return settleBoot("skipped_expired_token");
    // Each step's duration, for boot timing (and the late report): measured only, nothing changes on it.
    const phases = bootState?.phases ?? { ...NO_READ_PHASES };
    const mark = () => deps.sinceNavigation();
    let at = mark();
    phases.cached_start_ms = at;
    const generation = deps.userGeneration(principalId);
    const key = await cryptoKey(bridge, environmentId, principalId, false);
    phases.cached_key_ms = mark() - at;
    if (key === "no_key") return settleBoot("skipped_no_key");
    if (!key || !serverId) return settleBoot("miss_none");
    at = mark();
    const page = await deps.store.readPage(environmentId, serverId, principalId);
    if (!page) {
      phases.cached_read_ms = mark() - at;
      return settleBoot("miss_none");
    }
    const checkedAt = await deps.store.authCheckedAt(environmentId, principalId);
    phases.cached_read_ms = mark() - at;
    if (checkedAt === null || deps.now() - checkedAt > CACHED_FIRST_PAINT_MAX_AUTH_AGE_MS) return settleBoot("miss_stale");
    if (!conversationId || page.segment.scopeId !== conversationId) return settleBoot("miss_key");
    const shapes: CachedRowShape[] = [];
    try {
      const rows = [...page.messages].sort(compareRows);
      let decryptMs = 0;
      let buildMs = 0;
      for (const record of rows) {
        at = mark();
        const display = await decryptRecord(key, messageAdditionalData(record), record);
        const decrypted = mark();
        decryptMs += decrypted - at;
        const shape = rowShapeOf(display);
        if (!shape || shape.id !== record.id || shape.seq !== record.seq) throw new Error("row does not match its record");
        shapes.push(shape);
        buildMs += mark() - decrypted;
      }
      phases.cached_decrypt_ms = decryptMs;
      phases.cached_build_ms = buildMs;
      phases.cached_rows = shapes.length;
    } catch {
      return settleBoot("miss_decrypt");
    }
    if (deps.userGeneration(principalId) !== generation) return settleBoot("discarded_auth");
    if (!bootState || bootState.paint !== "pending") return;
    bootState.paint = "shadow_ready";
    bootState.paintMs = deps.sinceNavigation();
    bootState.ageBucket = cachedAgeBucket(deps.now() - page.segment.savedAt);
    bootState.shapes = shapes;
    bootState.scopeId = page.segment.scopeId;
    diffIfBoth();
    reportLate(bootState.paintMs);
  }

  function scheduleWrite(): void {
    if (timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      void write();
    }, CACHED_FIRST_PAINT_WRITE_DELAY_MS);
  }

  /** Writes the page waiting, when its person and server are confirmed. */
  function write(): Promise<void> {
    const waiting = pending;
    if (!waiting) return Promise.resolve();
    const bridge = deps.bridge();
    const { page } = waiting;
    if (!bridge?.enabled || deps.userGeneration(page.principalId) !== waiting.generation) {
      pending = null;
      return Promise.resolve();
    }
    const confirmed = deps.confirmedPerson();
    if (confirmed !== null && confirmed !== page.principalId) {
      pending = null;
      return Promise.resolve();
    }
    if (confirmed === null || !deps.serverConfirmed(page.serverId)) {
      waiting.attempts += 1;
      if (waiting.attempts >= WRITE_ATTEMPTS) pending = null;
      else scheduleWrite();
      return Promise.resolve();
    }
    pending = null;
    const environmentId = deps.environmentId();
    return run(async () => {
      const key = await cryptoKey(bridge, environmentId, page.principalId, true);
      if (!key || key === "no_key") return;
      const rows = page.rows
        .map((row) => ({ row, columns: indexColumnsOf(row) }))
        .filter((entry): entry is { row: unknown; columns: NonNullable<ReturnType<typeof indexColumnsOf>> } => entry.columns !== null)
        .sort((a, b) => compareRows(a.columns, b.columns));
      if (!page.scopeKind) return;
      const scope = { environmentId, serverId: page.serverId, principalId: page.principalId, consumerId: CACHED_FIRST_PAINT_CONSUMER_ID, scopeKind: page.scopeKind, scopeId: page.scopeId };
      const savedAt = deps.now();
      const segment = segmentFromMessageWindow(latestPageWindow(rows.map((entry) => entry.columns.seq), page.hasMore, page.historyLimited), savedAt);
      if (!segment) return;
      const messages: CachedMessageRecord[] = [];
      for (const { row, columns } of rows) {
        const base = { ...scope, ...columns };
        const payload = await encryptRecord(key, messageAdditionalData(base), displayRowOf(row));
        messages.push({ ...base, iv: payload.iv, data: payload.data });
      }
      // A forget since the page landed: nothing of it is written.
      if (deps.userGeneration(page.principalId) !== waiting.generation) return;
      await deps.store.replacePage({ segment: { ...scope, ...segment, savedAt }, messages });
    });
  }

  return {
    async boot(landing, target) {
      if (bootState) return;
      const bridge = deps.bridge();
      bootState = { paint: "pending", paintMs: null, ageBucket: null, diff: null, principalId: null, serverId: null, scopeId: null, shapes: null, fresh: null, phases: { ...NO_READ_PHASES }, lateReportedMs: null };
      if (landing === "other") {
        // Not measured; the clean-up still runs.
        bootState = null;
        if (!bridge?.enabled) return;
        try {
          await cleanUp(bridge, (await target()).principalId);
        } catch {
          // Best effort; the next boot tries again.
        }
        return;
      }
      if (!bridge || !bridge.enabled) {
        settleBoot("skipped_flag");
        if (bridge) {
          // Off still clears what an earlier launch kept for someone who is no longer signed in.
          try {
            const resolved = await target();
            if (await deps.store.exists()) await cleanUp(bridge, resolved.principalId);
          } catch {
            // Cleaning is best effort; the next boot tries again.
          }
        }
        return;
      }
      if (landing === "link") settleBoot("skipped_link");
      let resolved: CachedBootTarget;
      try {
        resolved = await target();
      } catch {
        return settleBoot("miss_none");
      }
      bootState.principalId = resolved.principalId;
      bootState.serverId = resolved.serverId;
      try {
        if (bootState.paint === "pending") await readBoot(bridge, resolved);
      } catch {
        settleBoot("miss_none");
      }
      await cleanUp(bridge, resolved.principalId).catch(() => {});
    },

    pageLanded(page) {
      const bridge = deps.bridge();
      if (!bridge?.enabled) return;
      // The boot's comparison: the first fresh page of the conversation the cache holds.
      if (bootState && !reported && bootState.fresh === null && (bootState.scopeId === null || bootState.scopeId === page.scopeId)) {
        bootState.fresh = { principalId: page.principalId, serverId: page.serverId, scopeId: page.scopeId, shapes: shapesOf(page.rows) };
        diffIfBoth();
      }
      if (!page.scopeKind) return;
      pending = { page: { ...page, rows: [...page.rows] }, generation: deps.userGeneration(page.principalId), attempts: 0 };
      scheduleWrite();
    },

    async authChecked(principalId) {
      const bridge = deps.bridge();
      if (!bridge?.enabled) return;
      const environmentId = deps.environmentId();
      const at = deps.now();
      const name = keyName(environmentId, principalId);
      // Kept to the minute: a profile update sets the user again.
      if ((lastAuthWrite.get(name) ?? Number.NEGATIVE_INFINITY) > at - 60_000) return;
      lastAuthWrite.set(name, at);
      const generation = deps.userGeneration(principalId);
      await run(async () => {
        if (deps.userGeneration(principalId) !== generation) return;
        await deps.store.setAuthCheckedAt({ environmentId, principalId, authCheckedAt: at });
      });
      if (pending?.page.principalId === principalId) {
        if (timer !== null) clearTimer(timer);
        timer = null;
        await write();
      }
    },

    async forget(principalId) {
      if (bootState && !reported && bootState.principalId === principalId && bootState.paint !== "skipped_flag") {
        if (bootState.paint === "pending" || bootState.paint === "shadow_ready" || bootState.paint === "shadow_late") bootState.paint = "discarded_auth";
        bootState.shapes = null;
      }
      if (pending?.page.principalId === principalId) pending = null;
      const environmentId = deps.environmentId();
      keys.delete(keyName(environmentId, principalId));
      lastAuthWrite.delete(keyName(environmentId, principalId));
      const bridge = deps.bridge();
      await run(async () => {
        try {
          await deps.store.deletePrincipal(principalId);
        } finally {
          // The key goes even when the rows could not be deleted: what is left can no longer be read.
          await bridge?.destroyKey(environmentId, principalId);
        }
      });
    },

    async flush() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      await write();
      await queue.catch(() => {});
    },

    bootAttrs(windowKind) {
      reported = true;
      if (!bootState) return NO_CACHED_PAINT_ATTRS;
      let paint: CachedPaint = bootState.paint === "pending" ? "shadow_late" : bootState.paint;
      if ((windowKind === "message" || windowKind === "remembered") && paint !== "skipped_flag") paint = "skipped_link";
      // Still reading: reported again when it settles (reportLate).
      if (paint === "shadow_late") bootState.lateReportedMs = deps.sinceNavigation();
      const ready = paint === "shadow_ready" || paint === "discarded_auth";
      return {
        cached_paint: paint,
        cached_paint_ms: ready ? bootState.paintMs : null,
        cached_age_bucket: ready ? bootState.ageBucket : null,
        cached_diff: paint === "shadow_ready" ? bootState.diff : null,
        ...bootState.phases,
      };
    },
  };
}
