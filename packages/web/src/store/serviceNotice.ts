import { create } from "zustand";
import { isPageHidden, onPageVisibilityChange } from "../utils/visiblePoll";

// The app-wide service notice (components/errors/ServiceNoticeBanner.tsx):
// what the server's answers say about the service as a whole, not about one
// request. Fed by the API client (api/client.ts), read by the banner.
//
// `primary_unavailable` (#proj-deploy:#50): the main database is down. Shown on
// the first such 503; cleared on the first answer that is not one (any
// successful response), but never before it has been up `MIN_SHOWN_MS`, so
// answers that alternate (a read served elsewhere between two 503s) do not
// make it flicker. A new 503 inside that hold cancels the pending clear.
//
// While it shows, a light probe (`installServiceProbe`, api/primaryProbe.ts)
// asks the server again now and then: reads give up after 3 tries / 20 s, and
// the web has no fixed-period request that always reaches the main database,
// so without it a page nobody touches would keep the notice after recovery.
// Any answer that is not a 503 clears it.
//
// The kind is a union so the next notice (#proj-deploy:#38 step 2, read-only
// while degraded) is one more member and one more message, same banner.

export type ServiceNoticeKind = "primary_unavailable";

export const MIN_SHOWN_MS = 5_000;

type ServiceNoticeState = { kind: ServiceNoticeKind | null };

export const useServiceNoticeStore = create<ServiceNoticeState>(() => ({ kind: null }));

let shownAt = 0;
let clearTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingClear(): void {
  if (clearTimer === null) return;
  clearTimeout(clearTimer);
  clearTimer = null;
}

/** api/client.ts: an answer was `503 primary_unavailable`; `retryAfterMs` is its `Retry-After`. */
export function notePrimaryUnavailable(now = Date.now(), retryAfterMs: number | null = null): void {
  cancelPendingClear();
  if (useServiceNoticeStore.getState().kind !== "primary_unavailable") {
    shownAt = now;
    useServiceNoticeStore.setState({ kind: "primary_unavailable" });
  }
  scheduleProbe(retryAfterMs);
}

/** api/client.ts: a request succeeded, so the server is answering again. */
export function noteServiceAnswered(now = Date.now()): void {
  if (useServiceNoticeStore.getState().kind === null || clearTimer !== null) return;
  stopProbe();
  const remaining = shownAt + MIN_SHOWN_MS - now;
  if (remaining <= 0) {
    useServiceNoticeStore.setState({ kind: null });
    return;
  }
  clearTimer = setTimeout(() => {
    clearTimer = null;
    useServiceNoticeStore.setState({ kind: null });
  }, remaining);
}

// ── The probe ──────────────────────────────────────────────────────────────

/**
 * What one probe learned: the server `answered` (anything but a 503), it is
 * still `unavailable` (a 503, with its `Retry-After`), or there was `no_answer`
 * (the network, or nothing to ask with).
 */
export type ServiceProbeResult =
  | { kind: "answered" }
  | { kind: "unavailable"; retryAfterMs: number | null }
  | { kind: "no_answer" };

export const SERVICE_PROBE = {
  /** Without a usable `Retry-After`. */
  defaultDelayMs: 5_000,
  minDelayMs: 1_000,
  /** Each wait doubles the one before (or is the server's `Retry-After`, if longer), up to this, before jitter. */
  maxDelayMs: 60_000,
  /** Up to this much random time is added to each wait, so open tabs do not probe in step. */
  maxJitterMs: 1_000,
} as const;

let probe: (() => Promise<ServiceProbeResult>) | null = null;
let probeTimer: ReturnType<typeof setTimeout> | null = null;
let probeInFlight = false;
let lastProbeDelayMs = 0;

function probeWanted(): boolean {
  return probe !== null && useServiceNoticeStore.getState().kind !== null && clearTimer === null;
}

function scheduleProbe(retryAfterMs: number | null): void {
  if (!probeWanted() || probeTimer !== null || probeInFlight) return;
  const hinted = Math.max(SERVICE_PROBE.minDelayMs, retryAfterMs ?? SERVICE_PROBE.defaultDelayMs);
  const base = Math.min(SERVICE_PROBE.maxDelayMs, Math.max(hinted, lastProbeDelayMs * 2));
  lastProbeDelayMs = base;
  probeTimer = setTimeout(() => {
    probeTimer = null;
    void runProbe();
  }, base + Math.floor(Math.random() * SERVICE_PROBE.maxJitterMs));
}

function stopProbe(): void {
  if (probeTimer !== null) clearTimeout(probeTimer);
  probeTimer = null;
  lastProbeDelayMs = 0;
}

async function runProbe(): Promise<void> {
  // Hidden: nothing is sent, and showing the page again probes at once (installServiceProbe).
  if (!probeWanted() || probeInFlight || isPageHidden()) return;
  const ask = probe!;
  probeInFlight = true;
  let result: ServiceProbeResult;
  try {
    result = await ask();
  } catch {
    result = { kind: "no_answer" };
  } finally {
    probeInFlight = false;
  }
  if (result.kind === "answered") {
    noteServiceAnswered();
    return;
  }
  scheduleProbe(result.kind === "unavailable" ? result.retryAfterMs : null);
}

/**
 * boot/fullAppEntry.tsx: the probe the notice uses while it shows. Paused
 * while the page is hidden; showing it again probes at once. Returns the
 * uninstall.
 */
export function installServiceProbe(next: () => Promise<ServiceProbeResult>): () => void {
  probe = next;
  const stopListening = typeof document === "undefined"
    ? () => {}
    : onPageVisibilityChange(() => {
      if (isPageHidden() || !probeWanted() || probeInFlight) return;
      if (probeTimer !== null) clearTimeout(probeTimer);
      probeTimer = null;
      void runProbe();
    });
  // A notice already up (a 503 before the install) gets its probe too.
  scheduleProbe(null);
  return () => {
    stopListening();
    if (probe === next) probe = null;
    stopProbe();
  };
}

export function resetServiceNoticeForTest(): void {
  cancelPendingClear();
  stopProbe();
  probeInFlight = false;
  shownAt = 0;
  useServiceNoticeStore.setState({ kind: null });
}
