/**
 * Decoupled, non-blocking background refresh by access-token age (#proj-desktop:#54).
 *
 * Why this exists:
 * - Extending `full`-session access tokens beyond 15m removes serial cold-start
 *   refreshes, but an active signed-in client should keep rotating its refresh
 *   token on the existing ~12–15m cadence so refresh-token theft/reuse detection
 *   timing does not regress.
 * - Runs ONLY while signed in, visible, online, and AFTER the first screen has
 *   settled (`afterFirstScreen`) so it never competes with cold boot.
 * - Reuses `useAuthStore.getState().refreshAccessToken("proactive_age")` (which
 *   runs through `refreshCoordinator`'s single-flight + `navigator.locks` +
 *   durable-replay headers), so multi-window Desktop / multi-tab browsers issue
 *   at most one refresh per cadence window.
 * - Never logs the user out on failure: transient errors back off exponentially
 *   (60s -> 5m cap), and a terminal refusal pauses proactive retries for that
 *   refresh token (live revocation is enforced immediately by API/socket auth).
 * - Safe when the server still issues 15m tokens (rotates ~3m before expiry)
 *   and immune to skewed client clocks via a local `minIntervalMs` floor.
 */

export const PROACTIVE_REFRESH_AGE_MS = 12 * 60_000;
export const PROACTIVE_REFRESH_JITTER_MAX_MS = 60_000;
export const PROACTIVE_REFRESH_NEAR_EXPIRY_MS = 60_000;
export const PROACTIVE_REFRESH_RETRY_BASE_MS = 60_000;
export const PROACTIVE_REFRESH_RETRY_MAX_MS = 5 * 60_000;

export interface AccessTokenTimestamps {
  iatMs: number | null;
  expMs: number | null;
}

/**
 * Decode JWT `iat` and `exp` claims into epoch milliseconds without verifying
 * the signature (scheduling hint only).
 */
export function parseAccessTokenTimestamps(token: string): AccessTokenTimestamps {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return { iatMs: null, expMs: null };
    const payloadB64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
    const parsed: unknown = JSON.parse(globalThis.atob(padded));
    if (typeof parsed !== "object" || parsed === null) return { iatMs: null, expMs: null };
    const claims = parsed as { iat?: unknown; exp?: unknown };
    const iatMs = typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat * 1000 : null;
    const expMs = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
    return { iatMs, expMs };
  } catch {
    return { iatMs: null, expMs: null };
  }
}

export interface ComputeNextProactiveRefreshDelayParams {
  token: string | null;
  nowMs: number;
  observedAtMs: number;
  lastAttemptMs: number | null;
  jitterMs: number;
  targetAgeMs?: number;
  minIntervalMs?: number;
  nearExpiryMs?: number;
}

/**
 * Pure delay calculator (ms) until the next background age-based refresh, or
 * `null` when there is no token to rotate.
 *
 * Uses JWT `iat` when present and not in the future relative to `nowMs` (so a
 * cold start carrying an already-old valid 24h token rotates right after first
 * screen); falls back to `observedAtMs` if `iat` is missing or client clock is
 * behind the server. Always respects `lastAttemptMs + minIntervalMs` so a fast
 * client clock cannot cause a refresh storm.
 */
export function computeNextProactiveRefreshDelayMs(
  params: ComputeNextProactiveRefreshDelayParams,
): number | null {
  if (!params.token) return null;
  const targetAgeMs = params.targetAgeMs ?? PROACTIVE_REFRESH_AGE_MS;
  const minIntervalMs = params.minIntervalMs ?? PROACTIVE_REFRESH_AGE_MS;
  const nearExpiryMs = params.nearExpiryMs ?? PROACTIVE_REFRESH_NEAR_EXPIRY_MS;
  const jitterMs = Math.max(0, params.jitterMs);

  const { iatMs, expMs } = parseAccessTokenTimestamps(params.token);
  const dueByAge = iatMs !== null && params.nowMs >= iatMs
    ? iatMs + targetAgeMs + jitterMs
    : params.observedAtMs + targetAgeMs + jitterMs;
  const dueMs = expMs !== null
    ? Math.min(dueByAge, expMs - nearExpiryMs)
    : dueByAge;
  const minNextMs = params.lastAttemptMs !== null ? params.lastAttemptMs + minIntervalMs : 0;
  return Math.max(0, Math.max(dueMs, minNextMs) - params.nowMs);
}

export function proactiveRetryBackoffMs(consecutiveFailures: number): number {
  const step = Math.max(0, Math.floor(consecutiveFailures) - 1);
  return Math.min(PROACTIVE_REFRESH_RETRY_MAX_MS, PROACTIVE_REFRESH_RETRY_BASE_MS * (2 ** step));
}

export interface ProactiveAuthRefreshDeps {
  readTokens: () => { accessToken: string | null; refreshToken: string | null };
  subscribeTokens: (listener: (tokens: { accessToken: string | null; refreshToken: string | null }) => void) => () => void;
  refreshAccessToken: () => Promise<boolean>;
  scheduleAfterFirstScreen: (run: () => void) => void;
  isVisible?: () => boolean;
  isOnline?: () => boolean;
  addVisibilityListener?: (listener: () => void) => () => void;
  addOnlineListener?: (listener: () => void) => () => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  targetAgeMs?: number;
  minIntervalMs?: number;
}

/**
 * Start the non-blocking age-based background refresh loop for a signed-in
 * session. Returns a cleanup function that cancels pending timers and listeners.
 */
export function startProactiveAuthRefresh(input: ProactiveAuthRefreshDeps): () => void {
  const deps = {
    readTokens: input.readTokens,
    subscribeTokens: input.subscribeTokens,
    refreshAccessToken: input.refreshAccessToken,
    scheduleAfterFirstScreen: input.scheduleAfterFirstScreen,
    isVisible: input.isVisible ?? (() => typeof document === "undefined" || document.visibilityState === "visible"),
    isOnline: input.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false),
    addVisibilityListener: input.addVisibilityListener ?? ((listener: () => void) => {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    }),
    addOnlineListener: input.addOnlineListener ?? ((listener: () => void) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("online", listener);
      return () => window.removeEventListener("online", listener);
    }),
    now: input.now ?? (() => Date.now()),
    random: input.random ?? (() => Math.random()),
    setTimer: input.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)),
    clearTimer: input.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id)),
    targetAgeMs: input.targetAgeMs,
    minIntervalMs: input.minIntervalMs,
  };
  let stopped = false;
  let started = false;
  let inFlight = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let observedToken: string | null = deps.readTokens().accessToken;
  let observedAtMs = deps.now();
  let lastAttemptMs: number | null = null;
  let consecutiveFailures = 0;
  let pausedRefreshToken: string | null = null;
  const jitterMs = Math.floor(Math.max(0, Math.min(1, deps.random())) * PROACTIVE_REFRESH_JITTER_MAX_MS);

  const clearScheduled = () => {
    if (timerId !== null) {
      deps.clearTimer(timerId);
      timerId = null;
    }
  };

  const syncObservedToken = (accessToken: string | null, refreshToken: string | null) => {
    if (accessToken !== observedToken) {
      observedToken = accessToken;
      observedAtMs = deps.now();
      consecutiveFailures = 0;
    }
    if (refreshToken !== pausedRefreshToken) {
      pausedRefreshToken = null;
    }
  };

  const schedule = (overrideDelayMs?: number) => {
    clearScheduled();
    if (stopped || !started || inFlight) return;
    if (!deps.isVisible() || !deps.isOnline()) return;

    const { accessToken, refreshToken } = deps.readTokens();
    syncObservedToken(accessToken, refreshToken);
    if (!accessToken || !refreshToken) return;
    if (pausedRefreshToken !== null && refreshToken === pausedRefreshToken) return;

    const delayMs = overrideDelayMs !== undefined
      ? Math.max(0, overrideDelayMs)
      : computeNextProactiveRefreshDelayMs({
          token: accessToken,
          nowMs: deps.now(),
          observedAtMs,
          lastAttemptMs,
          jitterMs,
          targetAgeMs: deps.targetAgeMs,
          minIntervalMs: deps.minIntervalMs,
        });
    if (delayMs === null) return;

    timerId = deps.setTimer(() => {
      timerId = null;
      void runRefresh();
    }, delayMs);
  };

  const runRefresh = async () => {
    if (stopped || !started || inFlight) return;
    if (!deps.isVisible() || !deps.isOnline()) return;

    const { accessToken, refreshToken } = deps.readTokens();
    syncObservedToken(accessToken, refreshToken);
    if (!accessToken || !refreshToken) return;
    if (pausedRefreshToken !== null && refreshToken === pausedRefreshToken) return;

    // Re-check age right before refreshing: another tab may have rotated the
    // token while our timer was queued.
    const remaining = computeNextProactiveRefreshDelayMs({
      token: accessToken,
      nowMs: deps.now(),
      observedAtMs,
      lastAttemptMs,
      jitterMs,
      targetAgeMs: deps.targetAgeMs,
      minIntervalMs: deps.minIntervalMs,
    });
    if (remaining === null) return;
    if (remaining > 0) {
      schedule(remaining);
      return;
    }

    inFlight = true;
    let nextDelayOverride: number | undefined;
    let shouldReschedule = false;
    try {
      const ok = await deps.refreshAccessToken();
      if (stopped) return;
      if (ok) {
        lastAttemptMs = deps.now();
        consecutiveFailures = 0;
        const latest = deps.readTokens();
        syncObservedToken(latest.accessToken, latest.refreshToken);
        shouldReschedule = true;
      } else {
        // Terminal refusal: do not log out from a background timer (live API/socket
        // paths enforce revocation), and pause proactive retries for this refresh
        // token to avoid a 401 storm.
        pausedRefreshToken = refreshToken;
      }
    } catch {
      if (stopped) return;
      consecutiveFailures += 1;
      nextDelayOverride = proactiveRetryBackoffMs(consecutiveFailures);
      shouldReschedule = true;
    } finally {
      inFlight = false;
    }
    if (shouldReschedule && !stopped) {
      schedule(nextDelayOverride);
    }
  };

  const handleWake = () => {
    if (stopped || !started) return;
    if (deps.isVisible() && deps.isOnline()) {
      consecutiveFailures = 0;
      schedule();
    } else {
      clearScheduled();
    }
  };

  const unsubscribeTokens = deps.subscribeTokens(({ accessToken, refreshToken }) => {
    syncObservedToken(accessToken, refreshToken);
    if (started && !inFlight) schedule();
  });
  const removeVisibility = deps.addVisibilityListener(handleWake);
  const removeOnline = deps.addOnlineListener(handleWake);

  deps.scheduleAfterFirstScreen(() => {
    if (stopped) return;
    started = true;
    schedule();
  });

  return () => {
    stopped = true;
    clearScheduled();
    unsubscribeTokens();
    removeVisibility();
    removeOnline();
  };
}
