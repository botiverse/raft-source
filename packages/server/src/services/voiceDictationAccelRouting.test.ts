import { describe, expect, it } from "vitest";
import {
  buildDictationRouteClientPolicy,
  computeDictationAccelSessionBucket,
  deriveDictationAccelHttpUrl,
  DICTATION_ROUTE_TIMING_POLICIES,
  normalizeViewerCountry,
  parseDictationAccelPolicy,
  parseDictationAccelUrl,
  selectDictationStreamRoute,
} from "./voiceDictationAccelRouting";
import { computeVoiceDictationQuotaWarning } from "./voiceDictationService";

describe("parseDictationAccelUrl", () => {
  it("accepts any parseable ws:// or wss:// URL verbatim without hostname, port, path, credential, or query restrictions (#wg-live:#66)", () => {
    for (const [raw, expected] of [
      ["wss://live-accel.raft.build/v1/stream", "wss://live-accel.raft.build/v1/stream"],
      ["  wss://live-accel.raft.build/v1/stream  ", "wss://live-accel.raft.build/v1/stream"],
      ["ws://localhost:8787/v1/stream", "ws://localhost:8787/v1/stream"],
      ["ws://10.0.0.5:9000/custom/ws?region=cn", "ws://10.0.0.5:9000/custom/ws?region=cn"],
      ["wss://user:pass@custom.example.org:8443/stream", "wss://user:pass@custom.example.org:8443/stream"],
      ["wss://[2001:db8::1]:8443/v1/stream", "wss://[2001:db8::1]:8443/v1/stream"],
      ["wss://custom.example.org", "wss://custom.example.org"],
    ] as const) {
      expect(parseDictationAccelUrl(raw), raw).toBe(expected);
    }
  });

  it("returns null for unparseable strings, non-ws(s) schemes, empty host, whitespace/control chars, or # fragments", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "not-a-url",
      "https://live-accel.raft.build/v1/stream",
      "http://localhost:8787/v1/stream",
      "wss://",
      "wss:///v1/stream",
      "ws://:8787/v1/stream",
      "wss://live-accel.raft.build/v1/stream#frag",
      "wss://live-accel.raft.build/v1/stream#",
      "wss://live-accel.raft.build/v1/\nstream",
      "wss://live-accel.raft.build/v1/ stream",
    ]) {
      expect(parseDictationAccelUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe("parseDictationAccelPolicy", () => {
  const url = "wss://live-accel.raft.build/v1/stream";

  it("parses bare ws/wss URLs as all countries at 100%", () => {
    expect(parseDictationAccelPolicy(url)).toEqual({ scope: "all", percentage: 100, url });
    expect(parseDictationAccelPolicy(`  ${url}  `)).toEqual({ scope: "all", percentage: 100, url });
    expect(parseDictationAccelPolicy("ws://selfhosted.local:8787/custom")).toEqual({
      scope: "all",
      percentage: 100,
      url: "ws://selfhosted.local:8787/custom",
    });
  });

  it("parses scoped single/multiple countries and all scopes with optional percentages + URL", () => {
    expect(parseDictationAccelPolicy(`cn ${url}`)).toEqual({ scope: "countries", countries: ["CN"], percentage: 100, url });
    expect(parseDictationAccelPolicy(`CN:50 ${url}`)).toEqual({ scope: "countries", countries: ["CN"], percentage: 50, url });
    expect(parseDictationAccelPolicy(` cn,hk,cn:25   ${url} `)).toEqual({
      scope: "countries",
      countries: ["CN", "HK"],
      percentage: 25,
      url,
    });
    expect(parseDictationAccelPolicy(`all ${url}`)).toEqual({ scope: "all", percentage: 100, url });
    expect(parseDictationAccelPolicy(`ALL:50 ${url}`)).toEqual({ scope: "all", percentage: 50, url });
    expect(parseDictationAccelPolicy(`all:0 ${url}`)).toEqual({ scope: "all", percentage: 0, url });
  });

  it("fails closed (null) on empty, URL-less legacy variants, malformed scopes, unparseable URLs, or extra tokens", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "   ",
      "cn",
      "cn:100",
      "all",
      "all:100",
      "50",
      `cn:101 ${url}`,
      `cn:-1 ${url}`,
      `cn:abc ${url}`,
      `china:50 ${url}`,
      `cn,:50 ${url}`,
      `,cn:50 ${url}`,
      `all,cn:50 ${url}`,
      `cn:50:10 ${url}`,
      "https://live-accel.raft.build/v1/stream",
      "cn:100 https://live-accel.raft.build/v1/stream",
      "cn:100 not-a-url",
      `cn:100 ${url} extra`,
    ]) {
      expect(parseDictationAccelPolicy(bad), String(bad)).toBeNull();
    }
  });
});

describe("normalizeViewerCountry", () => {
  it("normalizes valid ISO-3166 alpha-2 codes and rejects invalid values", () => {
    expect(normalizeViewerCountry("cn")).toBe("CN");
    expect(normalizeViewerCountry(" US ")).toBe("US");
    expect(normalizeViewerCountry(null)).toBeNull();
    expect(normalizeViewerCountry(undefined)).toBeNull();
    expect(normalizeViewerCountry("")).toBeNull();
    expect(normalizeViewerCountry("CHN")).toBeNull();
    expect(normalizeViewerCountry("1A")).toBeNull();
  });
});

describe("selectDictationStreamRoute", () => {
  const accelUrl = "wss://live-accel.raft.build/v1/stream";
  const directUrl = "wss://live.holt.botiverse.build/v1/stream";

  it("fails closed to direct baseline when flag is missing, disabled, kill-switched, or variant lacks a parseable ws/wss URL", () => {
    for (const accelFlag of [
      { enabled: false, reason: "default", variant: accelUrl },
      { enabled: true, reason: "missing_flag", variant: accelUrl },
      { enabled: true, reason: "kill_switch", variant: accelUrl },
      { enabled: true, reason: "server_rule" },
      { enabled: true, reason: "server_rule", variant: "cn:100" },
      { enabled: true, reason: "user_rule", variant: "bogus" },
      { enabled: true, reason: "user_rule", variant: "https://live-accel.raft.build/v1/stream" },
      { enabled: true, reason: "user_rule", variant: `all:0 ${accelUrl}` },
    ]) {
      expect(selectDictationStreamRoute({
        accelFlag,
        viewerCountry: "CN",
        baselineUrl: directUrl,
        sessionKey: "jti-1",
      })).toEqual({ url: directUrl, streamUrlSource: "direct", viewerCountry: "CN" });
    }
  });

  it("routes bare URL variants globally and scoped variants by matching country, populating fallbackUrl with direct baseline", () => {
    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: accelUrl },
      viewerCountry: "US",
      baselineUrl: directUrl,
      sessionKey: "jti-bare-us",
    })).toEqual({
      url: accelUrl,
      fallbackUrl: directUrl,
      streamUrlSource: "accel",
      viewerCountry: "US",
    });

    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: `cn:100 ${accelUrl}` },
      viewerCountry: "cn",
      baselineUrl: directUrl,
      sessionKey: "jti-cn-1",
    })).toEqual({
      url: accelUrl,
      fallbackUrl: directUrl,
      streamUrlSource: "accel",
      viewerCountry: "CN",
    });

    // Self-hosted / custom ws:// URL with custom port & path is passed through verbatim.
    const customWs = "ws://my-relay.internal:9000/custom/stream?v=2";
    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: customWs },
      viewerCountry: null,
      baselineUrl: directUrl,
      sessionKey: "jti-custom",
    })).toEqual({
      url: customWs,
      fallbackUrl: directUrl,
      streamUrlSource: "accel",
      viewerCountry: null,
    });
  });

  it("keeps non-matching or unknown countries on direct baseline unless policy scope is all", () => {
    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: `cn:100 ${accelUrl}` },
      viewerCountry: "US",
      baselineUrl: directUrl,
      sessionKey: "jti-us",
    })).toEqual({ url: directUrl, streamUrlSource: "direct", viewerCountry: "US" });

    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: `cn:100 ${accelUrl}` },
      viewerCountry: null,
      baselineUrl: directUrl,
      sessionKey: "jti-null",
    })).toEqual({ url: directUrl, streamUrlSource: "direct", viewerCountry: null });

    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "user_rule", variant: `all:100 ${accelUrl}` },
      viewerCountry: null,
      baselineUrl: directUrl,
      sessionKey: "jti-allowlist",
    })).toEqual({
      url: accelUrl,
      fallbackUrl: directUrl,
      streamUrlSource: "accel",
      viewerCountry: null,
    });
  });

  it("omits fallbackUrl when variant accel URL is identical to baselineUrl", () => {
    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "user_rule", variant: `all:100 ${accelUrl}` },
      viewerCountry: "CN",
      baselineUrl: accelUrl,
      sessionKey: "jti-same",
    })).toEqual({ url: accelUrl, streamUrlSource: "accel", viewerCountry: "CN" });
  });

  it("splits sessions near 50/50 deterministically by sessionKey", () => {
    let accelCount = 0;
    const total = 1000;
    for (let i = 0; i < total; i += 1) {
      const key = `session-${i}`;
      const bucket = computeDictationAccelSessionBucket(key);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100);
      const route = selectDictationStreamRoute({
        accelFlag: { enabled: true, reason: "server_rule", variant: `cn:50 ${accelUrl}` },
        viewerCountry: "CN",
        baselineUrl: directUrl,
        sessionKey: key,
      });
      if (route.streamUrlSource === "accel") {
        accelCount += 1;
        expect(route.url).toBe(accelUrl);
        expect(route.fallbackUrl).toBe(directUrl);
      } else {
        expect(route.url).toBe(directUrl);
        expect(route.fallbackUrl).toBeUndefined();
      }
    }
    expect(accelCount).toBeGreaterThan(430);
    expect(accelCount).toBeLessThan(570);
  });

  it("builds per-route clientPolicy honoring fallbackAfterMs + connectTimeoutMs <= preReadyBufferMs and v1/v2 drain timeouts (#raft-feature-flag:#35)", () => {
    const accelWithFallback = buildDictationRouteClientPolicy(
      { streamUrlSource: "accel", fallbackUrl: directUrl },
      { version: 2, quotaWarning: "low" },
    );
    expect(accelWithFallback).toEqual({
      connectTimeoutMs: 10_000,
      fallbackAfterMs: 4_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 300,
      preReadyBufferMs: 15_000,
      quotaWarning: "low",
      audioCodecs: ["pcm16"],
      httpFallback: false,
      reusablePermit: false,
    });
    expect((accelWithFallback.fallbackAfterMs ?? 0) + (accelWithFallback.connectTimeoutMs ?? 0))
      .toBeLessThanOrEqual(accelWithFallback.preReadyBufferMs ?? 0);

    // Without fallbackUrl (e.g. accel === direct), omits fallbackAfterMs and keeps 10 s buffer.
    const accelNoFallback = buildDictationRouteClientPolicy(
      { streamUrlSource: "accel" },
      { version: 2, quotaWarning: "none", opusEnabled: true, httpFallbackEnabled: true, reusablePermitEnabled: true },
    );
    expect(accelNoFallback.fallbackAfterMs).toBeUndefined();
    expect(accelNoFallback.preReadyBufferMs).toBe(10_000);
    expect(accelNoFallback.audioCodecs).toEqual(["opus", "pcm16"]);
    expect(accelNoFallback.httpFallback).toBe(true);
    expect(accelNoFallback.reusablePermit).toBe(true);

    // Direct v1 uses 6.5 s refine finish timeout, omits fallbackAfterMs, and always emits httpFallback: false & reusablePermit: false.
    const directV1 = buildDictationRouteClientPolicy(
      { streamUrlSource: "direct" },
      { version: 1, quotaWarning: "critical", httpFallbackEnabled: true, reusablePermitEnabled: true },
    );
    expect(directV1).toEqual({
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 6_500,
      stopPostRollMs: 300,
      preReadyBufferMs: 10_000,
      quotaWarning: "critical",
      audioCodecs: ["pcm16"],
      httpFallback: false,
      reusablePermit: false,
    });

    // Every declared route policy satisfies integer bounds.
    for (const policy of Object.values(DICTATION_ROUTE_TIMING_POLICIES)) {
      expect(Number.isInteger(policy.connectTimeoutMs)).toBe(true);
      expect(Number.isInteger(policy.stopDrainTimeoutMs)).toBe(true);
      expect(Number.isInteger(policy.stopPostRollMs)).toBe(true);
      expect(Number.isInteger(policy.preReadyBufferMs)).toBe(true);
      if (policy.fallbackAfterMs !== undefined) {
        expect(policy.fallbackAfterMs).toBeLessThanOrEqual(policy.connectTimeoutMs);
        expect(policy.fallbackAfterMs + policy.connectTimeoutMs).toBeLessThanOrEqual(
          policy.fallbackPreReadyBufferMs ?? policy.preReadyBufferMs,
        );
      }
    }
  });

  it("computes server-authoritative quotaWarning for v2 seconds, v1 permits, and fail-open degraded quotas (#raft-feature-flag:#35)", () => {
    // Degraded fail-open ALWAYS returns "none" even when remaining <= 180 s or <= 120 s.
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 180, limit: 7200, degraded: true })).toBe("none");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 60, limit: 7200, degraded: true })).toBe("none");

    // Exhausted (remaining === 0) returns "none" (handled by exhausted UI / 429).
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 0, limit: 7200 })).toBe("none");

    // v2 seconds thresholds: [150, 600] @ 10%, critical <= 120.
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 601, limit: 7200 })).toBe("none");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 600, limit: 7200 })).toBe("low");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 121, limit: 7200 })).toBe("low");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 120, limit: 7200 })).toBe("critical");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 150, limit: 1000 })).toBe("low");
    expect(computeVoiceDictationQuotaWarning({ unit: "seconds", remaining: 151, limit: 1000 })).toBe("none");

    // v1 permits thresholds: [5, 20] @ 10%, critical <= 4.
    expect(computeVoiceDictationQuotaWarning({ unit: "permits", remaining: 21, limit: 240 })).toBe("none");
    expect(computeVoiceDictationQuotaWarning({ unit: "permits", remaining: 20, limit: 240 })).toBe("low");
    expect(computeVoiceDictationQuotaWarning({ unit: "permits", remaining: 5, limit: 240 })).toBe("low");
    expect(computeVoiceDictationQuotaWarning({ unit: "permits", remaining: 4, limit: 240 })).toBe("critical");
  });
});

describe("deriveDictationAccelHttpUrl & HTTP fallback route selection (#wg-live:#42)", () => {
  const directHttpUrl = "https://live.holt.botiverse.build/v1/dictate";
  const accelWsUrl = "wss://live-accel.holt.botiverse.build/v1/stream";
  const expectedAccelHttpUrl = "https://live-accel.holt.botiverse.build/v1/dictate";

  it("derives https://.../v1/dictate strictly via URL parsing (never string replacement)", () => {
    expect(deriveDictationAccelHttpUrl(accelWsUrl)).toBe(expectedAccelHttpUrl);
    expect(deriveDictationAccelHttpUrl(`  ${accelWsUrl}  `)).toBe(expectedAccelHttpUrl);
    expect(deriveDictationAccelHttpUrl("wss://live-accel.holt.botiverse.build:443/v1/stream")).toBe(expectedAccelHttpUrl);
    expect(deriveDictationAccelHttpUrl("wss://live-accel.holt.botiverse.build:8443/edge/v1/stream")).toBe(
      "https://live-accel.holt.botiverse.build:8443/edge/v1/dictate",
    );
    expect(deriveDictationAccelHttpUrl("wss://[2001:db8::1]/v1/stream")).toBe("https://[2001:db8::1]/v1/dictate");
    expect(deriveDictationAccelHttpUrl("wss://[::1]:8443/v1/stream")).toBe("https://[::1]:8443/v1/dictate");
  });

  it("fails closed (null) on unparseable URLs, non-wss schemes, extra URL components, or non-/v1/stream paths", () => {
    for (const invalid of [
      null,
      undefined,
      "",
      "   ",
      "not a url",
      "ws://live-accel.holt.botiverse.build/v1/stream",
      "ws://localhost:8787/v1/stream",
      "https://live-accel.holt.botiverse.build/v1/stream",
      "https://live-accel.holt.botiverse.build/v1/dictate",
      "wss://live-accel.holt.botiverse.build/",
      "wss://live-accel.holt.botiverse.build//v1/stream",
      "wss://live-accel.holt.botiverse.build/edge//v1/stream",
      "wss://live-accel.holt.botiverse.build/foo-v1/stream",
      "wss://live-accel.holt.botiverse.build/V1/STREAM",
      "wss://live-accel.holt.botiverse.build/v1/stream/",
      "wss://live-accel.holt.botiverse.build/v1/streaming",
      "wss://live-accel.holt.botiverse.build/v2/stream",
      "wss://live-accel.holt.botiverse.build/v1/stream/extra",
      "wss://v1/stream", // hostname is "v1", pathname is "/stream" — naive string replacement would corrupt this
      "wss://live-accel.holt.botiverse.build/v1\\stream",
      "wss://live-accel.holt.botiverse.build/v1/\nstream",
      "wss://live-accel.holt.botiverse.build/v1/\tstream",
      "wss://live-accel.holt.botiverse.build/v1/stream?foo=bar",
      "wss://live-accel.holt.botiverse.build/v1/stream?",
      "wss://live-accel.holt.botiverse.build/v1/stream#frag",
      "wss://live-accel.holt.botiverse.build/v1/stream#",
      "wss://user:pass@live-accel.holt.botiverse.build/v1/stream",
    ]) {
      expect(deriveDictationAccelHttpUrl(invalid), String(invalid)).toBeNull();
    }
  });

  it("routes mode: 'http' via derived accel URL with baseline fallbackUrl and fails closed on bad accel path", () => {
    // Valid accel WS URL -> derived https://.../v1/dictate + fallbackUrl = direct baseline.
    expect(selectDictationStreamRoute({
      accelFlag: { enabled: true, reason: "server_rule", variant: `cn:100 ${accelWsUrl}` },
      viewerCountry: "CN",
      baselineUrl: directHttpUrl,
      sessionKey: "jti-http-1",
      mode: "http",
    })).toEqual({
      url: expectedAccelHttpUrl,
      fallbackUrl: directHttpUrl,
      streamUrlSource: "accel",
      viewerCountry: "CN",
    });

    // Accel URL not ending in /v1/stream -> fails closed to direct baseline (no accel, no fallbackUrl).
    expect(selectDictationStreamRoute({
      accelFlag: {
        enabled: true,
        reason: "server_rule",
        variant: "cn:100 wss://live-accel.holt.botiverse.build/custom/endpoint",
      },
      viewerCountry: "CN",
      baselineUrl: directHttpUrl,
      sessionKey: "jti-http-2",
      mode: "http",
    })).toEqual({
      url: directHttpUrl,
      streamUrlSource: "direct",
      viewerCountry: "CN",
    });

    // Derived accel URL equal to baseline -> omits fallbackUrl.
    expect(selectDictationStreamRoute({
      accelFlag: {
        enabled: true,
        reason: "server_rule",
        variant: "cn:100 wss://live.holt.botiverse.build/v1/stream",
      },
      viewerCountry: "CN",
      baselineUrl: directHttpUrl,
      sessionKey: "jti-http-3",
      mode: "http",
    })).toEqual({
      url: directHttpUrl,
      streamUrlSource: "accel",
      viewerCountry: "CN",
    });
  });
});
