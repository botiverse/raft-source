import { describe, expect, it } from "vitest";
import {
  normalizeSoftNavVitals,
  normalizeVitalsAttribution,
  redactResourceUrl,
  redactUrlPath,
  summarizeLcpAttribution,
  vitalsCollectorHook,
  vitalsInitScript,
  webVitalsSource,
} from "./vitals";

describe("vitals", () => {
  it("loads the web-vitals v6 attribution IIFE build by default and supports the basic build", () => {
    const attributionSrc = webVitalsSource();
    const basicSrc = webVitalsSource({ attribution: false });
    expect(attributionSrc.length).toBeGreaterThan(basicSrc.length);
    expect(attributionSrc).toContain("webVitals");
    expect(attributionSrc).toContain("reportSoftNavs");

    const script = vitalsInitScript(vitalsCollectorHook({ includeInp: true, reportSoftNavs: true }));
    expect(script).toContain("reportSoftNavs: true");
    expect(script).toContain("webVitals.onINP");
    expect(() => new Function(script)).not.toThrow();
  });

  it("isolates soft-navigation emissions from hard-navigation vitals in the collector hook", () => {
    const listeners = new Map<string, (m: unknown) => void>();
    const fakeWindow: Record<string, unknown> = {};
    const fakeWebVitals = {
      onLCP: (cb: (m: unknown) => void) => listeners.set("lcp", cb),
      onCLS: (cb: (m: unknown) => void) => listeners.set("cls", cb),
      onFCP: (cb: (m: unknown) => void) => listeners.set("fcp", cb),
      onTTFB: (cb: (m: unknown) => void) => listeners.set("ttfb", cb),
      onINP: (cb: (m: unknown) => void) => listeners.set("inp", cb),
    };

    const runHook = new Function("window", "webVitals", vitalsCollectorHook({ includeInp: true, reportSoftNavs: true }));
    runHook(fakeWindow, fakeWebVitals);

    // Hard load LCP arrives first
    listeners.get("lcp")!({
      value: 920.4,
      navigationType: "navigate",
      navigationId: 1,
      attribution: {
        target: "[data-testid=message-scroller]>div",
        url: "https://cdn.raft.build/img/a.png?token=secret",
        timeToFirstByte: 110.2,
        resourceLoadDelay: 40.1,
        resourceLoadDuration: 80.7,
        elementRenderDelay: 689.4,
      },
    });
    // Later SPA soft navigation must NOT overwrite hard-load LCP
    listeners.get("lcp")!({
      value: 245.8,
      navigationType: "soft-navigation",
      navigationId: 2,
      navigationStartTime: 5100.3,
      navigationURL: "https://app.raft.build/s/raft/channel/11111111-2222-3333-4444-555555555555?tab=files",
      attribution: {
        target: "main>article",
        elementRenderDelay: 120.4,
      },
    });

    expect(fakeWindow.__perfVitals).toEqual({ lcp: 920.4 });
    const attr = normalizeVitalsAttribution(fakeWindow.__perfVitalsAttribution);
    expect(attr).toEqual({
      lcp: {
        target: "[data-testid=message-scroller]>div",
        url: "cdn.raft.build/img/a.png",
        ttfbMs: 110,
        resourceLoadDelayMs: 40,
        resourceLoadDurationMs: 81,
        elementRenderDelayMs: 689,
      },
    });

    const softNavs = normalizeSoftNavVitals(fakeWindow.__perfSoftNavs);
    expect(softNavs).toEqual([
      {
        navigationId: 2,
        path: "/s/raft/channel/:id",
        startMs: 5100,
        lcpMs: 246,
        fcpMs: null,
        cls: null,
        inpMs: null,
        lcpTarget: "main>article",
        lcpElementRenderDelayMs: 120,
        clsTarget: null,
        inpTarget: null,
      },
    ]);
  });

  it("redacts query strings, hashes, and UUIDs from resource URLs and route paths", () => {
    expect(redactUrlPath("https://app.raft.build/s/team/channel/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee?token=abc#msg")).toBe(
      "/s/team/channel/:id",
    );
    expect(redactResourceUrl("https://cdn.raft.build/attachments/11111111-2222-3333-4444-555555555555/avatar.webp?sig=xyz")).toBe(
      "cdn.raft.build/attachments/:id/avatar.webp",
    );
  });

  it("normalizes INP, CLS, FCP, and TTFB attribution and aggregates LCP sub-parts across runs", () => {
    const full = normalizeVitalsAttribution({
      cls: { largestShiftTarget: "div.feed", largestShiftValue: 0.04236, largestShiftTime: 812.7, loadState: "dom-interactive" },
      fcp: { timeToFirstByte: 95.4, firstByteToFCP: 210.6, loadState: "dom-content-loaded" },
      ttfb: { waitingDuration: 12.1, cacheDuration: 3.4, dnsDuration: 8.9, connectionDuration: 22.2, requestDuration: 48.8 },
      inp: {
        interactionTarget: "button#send",
        interactionType: "pointer",
        interactionTime: 4200.5,
        inputDelay: 18.2,
        processingDuration: 64.9,
        presentationDelay: 16.4,
        loadState: "complete",
        longestScript: {
          sourceURL: "https://app.raft.build/assets/app-shell-1234.js?v=2",
          sourceFunctionName: "onClick",
          duration: 58.3,
        },
      },
    });
    expect(full).toEqual({
      cls: { largestShiftTarget: "div.feed", largestShiftValue: 0.0424, largestShiftTimeMs: 813, loadState: "dom-interactive" },
      fcp: { ttfbMs: 95, firstByteToFcpMs: 211, loadState: "dom-content-loaded" },
      ttfb: { waitingMs: 12, cacheMs: 3, dnsMs: 9, connectionMs: 22, requestMs: 49 },
      inp: {
        interactionTarget: "button#send",
        interactionType: "pointer",
        interactionTimeMs: 4201,
        inputDelayMs: 18,
        processingDurationMs: 65,
        presentationDelayMs: 16,
        loadState: "complete",
        longestScript: "app-shell-1234.js onClick",
        longestScriptMs: 58,
      },
    });

    const agg = summarizeLcpAttribution([
      { lcp: { target: "div#msg", url: null, ttfbMs: 100, resourceLoadDelayMs: 0, resourceLoadDurationMs: 0, elementRenderDelayMs: 500 } },
      { lcp: { target: "div#msg", url: null, ttfbMs: 120, resourceLoadDelayMs: 0, resourceLoadDurationMs: 0, elementRenderDelayMs: 600 } },
      { lcp: { target: "header>h1", url: null, ttfbMs: 110, resourceLoadDelayMs: 0, resourceLoadDurationMs: 0, elementRenderDelayMs: 550 } },
    ]);
    expect(agg).toEqual({
      loads: 3,
      target: "div#msg",
      url: null,
      ttfbMs: 110,
      resourceLoadDelayMs: 0,
      resourceLoadDurationMs: 0,
      elementRenderDelayMs: 550,
    });
  });

  it("filters soft navigations by start-time window", () => {
    const raw = {
      "2": { navigationId: 2, navigationURL: "https://app.raft.build/a", navigationStartTime: 2000, vitals: { lcp: 180 } },
      "3": { navigationId: 3, navigationURL: "https://app.raft.build/b", navigationStartTime: 8000, vitals: { lcp: 240 } },
    };
    const filtered = normalizeSoftNavVitals(raw, { sinceStartMs: 7000, untilStartMs: 9000 });
    expect(filtered.map((s) => [s.navigationId, s.path, s.lcpMs])).toEqual([[3, "/b", 240]]);
  });
});
