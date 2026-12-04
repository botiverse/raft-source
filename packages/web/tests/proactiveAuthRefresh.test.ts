import { describe, expect, it, vi } from "vitest";
import {
  PROACTIVE_REFRESH_AGE_MS,
  PROACTIVE_REFRESH_RETRY_BASE_MS,
  PROACTIVE_REFRESH_RETRY_MAX_MS,
  computeNextProactiveRefreshDelayMs,
  parseAccessTokenTimestamps,
  proactiveRetryBackoffMs,
  startProactiveAuthRefresh,
} from "../src/utils/proactiveAuthRefresh";

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

describe("proactiveAuthRefresh planner", () => {
  it("parses iat and exp claims from JWT payloads and handles malformed tokens", () => {
    const token = makeJwt({ sub: "u1", iat: 1_700_000_000, exp: 1_700_086_400 });
    expect(parseAccessTokenTimestamps(token)).toEqual({
      iatMs: 1_700_000_000_000,
      expMs: 1_700_086_400_000,
    });
    expect(parseAccessTokenTimestamps("not-a-jwt")).toEqual({ iatMs: null, expMs: null });
  });

  it("rotates a 24h token by age (~12m + jitter), decoupled from its 24h exp", () => {
    const t0 = 1_700_000_000_000;
    const token = makeJwt({ sub: "u1", iat: t0 / 1000, exp: t0 / 1000 + 86_400 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs: t0,
      observedAtMs: t0,
      lastAttemptMs: null,
      jitterMs: 15_000,
    });
    expect(delay).toBe(PROACTIVE_REFRESH_AGE_MS + 15_000);
  });

  it("remains safe on a 15m token (rotates ~3m before expiry)", () => {
    const t0 = 1_700_000_000_000;
    const token = makeJwt({ sub: "u1", iat: t0 / 1000, exp: t0 / 1000 + 900 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs: t0,
      observedAtMs: t0,
      lastAttemptMs: null,
      jitterMs: 30_000,
    });
    expect(delay).toBe(PROACTIVE_REFRESH_AGE_MS + 30_000);
  });

  it("rotates immediately after first screen on cold start with an already-old valid 24h token", () => {
    const iatSec = 1_700_000_000;
    const nowMs = (iatSec + 8 * 3600) * 1000;
    const token = makeJwt({ sub: "u1", iat: iatSec, exp: iatSec + 86_400 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs,
      observedAtMs: nowMs,
      lastAttemptMs: null,
      jitterMs: 20_000,
    });
    expect(delay).toBe(0);
  });

  it("prevents a refresh storm when the client clock is hours ahead of server iat", () => {
    const serverIatSec = 1_700_000_000;
    const fastClientNowMs = (serverIatSec + 3 * 3600) * 1000;
    const token = makeJwt({ sub: "u1", iat: serverIatSec, exp: serverIatSec + 86_400 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs: fastClientNowMs,
      observedAtMs: fastClientNowMs,
      lastAttemptMs: fastClientNowMs,
      jitterMs: 10_000,
    });
    expect(delay).toBe(PROACTIVE_REFRESH_AGE_MS);
  });

  it("falls back to observedAtMs when the client clock is behind server iat", () => {
    const serverIatSec = 1_700_010_000;
    const slowClientNowMs = (serverIatSec - 3600) * 1000;
    const token = makeJwt({ sub: "u1", iat: serverIatSec, exp: serverIatSec + 86_400 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs: slowClientNowMs,
      observedAtMs: slowClientNowMs,
      lastAttemptMs: null,
      jitterMs: 5_000,
    });
    expect(delay).toBe(PROACTIVE_REFRESH_AGE_MS + 5_000);
  });

  it("refreshes before near-expiry when a token was clamped below 12m", () => {
    const t0 = 1_700_000_000_000;
    const token = makeJwt({ sub: "u1", iat: t0 / 1000, exp: t0 / 1000 + 300 });
    const delay = computeNextProactiveRefreshDelayMs({
      token,
      nowMs: t0,
      observedAtMs: t0,
      lastAttemptMs: null,
      jitterMs: 0,
    });
    expect(delay).toBe(240_000);
  });

  it("computes bounded exponential backoff for transient failures", () => {
    expect(proactiveRetryBackoffMs(1)).toBe(PROACTIVE_REFRESH_RETRY_BASE_MS);
    expect(proactiveRetryBackoffMs(2)).toBe(PROACTIVE_REFRESH_RETRY_BASE_MS * 2);
    expect(proactiveRetryBackoffMs(3)).toBe(PROACTIVE_REFRESH_RETRY_BASE_MS * 4);
    expect(proactiveRetryBackoffMs(4)).toBe(PROACTIVE_REFRESH_RETRY_MAX_MS);
    expect(proactiveRetryBackoffMs(10)).toBe(PROACTIVE_REFRESH_RETRY_MAX_MS);
  });
});

describe("startProactiveAuthRefresh lifecycle", () => {
  function createHarness(initialNowMs: number, initialTokens: { accessToken: string | null; refreshToken: string | null }) {
    let nowMs = initialNowMs;
    let visible = true;
    let online = true;
    let tokens = { ...initialTokens };
    let afterFirstScreenCb: (() => void) | null = null;
    let tokenListener: ((t: typeof tokens) => void) | null = null;
    let visListener: (() => void) | null = null;
    let onlineListener: (() => void) | null = null;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const refreshAccessToken = vi.fn(async () => true);

    const stop = startProactiveAuthRefresh({
      readTokens: () => ({ ...tokens }),
      subscribeTokens: (fn) => { tokenListener = fn; return () => { tokenListener = null; }; },
      refreshAccessToken,
      isVisible: () => visible,
      isOnline: () => online,
      addVisibilityListener: (fn) => { visListener = fn; return () => { visListener = null; }; },
      addOnlineListener: (fn) => { onlineListener = fn; return () => { onlineListener = null; }; },
      scheduleAfterFirstScreen: (fn) => { afterFirstScreenCb = fn; },
      now: () => nowMs,
      random: () => 0,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fireAt: nowMs + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => { timers.delete(id as unknown as number); },
    });

    const advanceTo = async (targetMs: number) => {
      nowMs = targetMs;
      const due = [...timers.entries()].filter(([, t]) => t.fireAt <= nowMs).sort((a, b) => a[1].fireAt - b[1].fireAt);
      for (const [id, entry] of due) {
        timers.delete(id);
        entry.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    return {
      refreshAccessToken,
      timers,
      openFirstScreen: () => afterFirstScreenCb?.(),
      setTokens: (next: typeof tokens) => {
        tokens = { ...next };
        tokenListener?.({ ...tokens });
      },
      setVisible: (v: boolean) => { visible = v; visListener?.(); },
      setOnline: (o: boolean) => { online = o; onlineListener?.(); },
      advanceTo,
      getNow: () => nowMs,
      stop,
    };
  }

  it("waits until after first screen, rotates an old valid 24h token once, and reschedules from the new iat", async () => {
    const iatSec = 1_700_000_000;
    const bootMs = (iatSec + 4 * 3600) * 1000;
    const oldToken = makeJwt({ sub: "u1", iat: iatSec, exp: iatSec + 86_400 });
    const h = createHarness(bootMs, { accessToken: oldToken, refreshToken: "rt-1" });

    h.refreshAccessToken.mockImplementation(async () => {
      const freshIat = h.getNow() / 1000;
      h.setTokens({
        accessToken: makeJwt({ sub: "u1", iat: freshIat, exp: freshIat + 86_400 }),
        refreshToken: "rt-2",
      });
      return true;
    });

    // Nothing scheduled before first screen settles.
    expect(h.timers.size).toBe(0);
    h.openFirstScreen();
    expect(h.timers.size).toBe(1);

    await h.advanceTo(bootMs);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(1);

    // Next rotation scheduled 12m from the fresh token's iat.
    await h.advanceTo(bootMs + PROACTIVE_REFRESH_AGE_MS - 1_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(1);
    await h.advanceTo(bootMs + PROACTIVE_REFRESH_AGE_MS);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(2);
    h.stop();
  });

  it("skips duplicate refresh when another tab rotates the token before the timer fires", async () => {
    const t0 = 1_700_000_000_000;
    const tok1 = makeJwt({ sub: "u1", iat: t0 / 1000, exp: t0 / 1000 + 86_400 });
    const h = createHarness(t0, { accessToken: tok1, refreshToken: "rt-1" });
    h.openFirstScreen();

    // At +10m, another tab rotates and broadcasts a fresh token.
    await h.advanceTo(t0 + 10 * 60_000);
    const tok2 = makeJwt({ sub: "u1", iat: (t0 + 10 * 60_000) / 1000, exp: (t0 + 10 * 60_000) / 1000 + 86_400 });
    h.setTokens({ accessToken: tok2, refreshToken: "rt-2" });

    // Original +12m deadline passes with 0 network calls.
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(0);

    // Fires 12m after the sibling's rotation (+22m).
    await h.advanceTo(t0 + 22 * 60_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it("pauses while hidden/offline, backs off on transient failure, and pauses on terminal refusal without storming", async () => {
    const t0 = 1_700_000_000_000;
    const tok1 = makeJwt({ sub: "u1", iat: t0 / 1000, exp: t0 / 1000 + 86_400 });
    const h = createHarness(t0, { accessToken: tok1, refreshToken: "rt-1" });
    h.openFirstScreen();

    // Hidden past due time -> no refresh while hidden.
    h.setVisible(false);
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS + 60_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(0);

    // Transient network error on wake -> backs off 60s, no throw.
    h.refreshAccessToken.mockRejectedValueOnce(new Error("offline"));
    h.setVisible(true);
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS + 60_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(1);

    // Does not retry immediately; retries after 60s backoff -> terminal refusal (`false`) pauses this refresh token.
    h.refreshAccessToken.mockResolvedValueOnce(false);
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS + 90_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(1);
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS + 120_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(2);

    // Paused for rt-1 -> no further retries even after waking again.
    expect(h.timers.size).toBe(0);
    h.setVisible(false);
    h.setVisible(true);
    await h.advanceTo(t0 + PROACTIVE_REFRESH_AGE_MS + 600_000);
    expect(h.refreshAccessToken).toHaveBeenCalledTimes(2);
    h.stop();
  });
});
