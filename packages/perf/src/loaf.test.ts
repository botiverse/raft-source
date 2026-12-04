import { describe, expect, it } from "vitest";
import {
  type RawLoafEntry,
  formatLoafScriptLabel,
  loafObserverInitScript,
  mergeLoafSummaries,
  sanitizeLoafLocation,
  summarizeLoaf,
} from "./loaf";

describe("loaf", () => {
  it("sanitizes URLs and embedded query strings so tokens never reach reports", () => {
    expect(sanitizeLoafLocation("https://app.raft.build/assets/app-shell-Ab12Cd34.js?token=secret#frag")).toBe("app-shell-Ab12Cd34.js");
    expect(sanitizeLoafLocation("blob:https://app.raft.build/assets/worker.js?sig=123")).toBe("worker.js");
    expect(sanitizeLoafLocation("https://app.raft.build/")).toBe("app.raft.build");
    expect(sanitizeLoafLocation("SCRIPT[src=https://cdn.example/vendor-1.js?key=abc]")).toBe("SCRIPT[src=vendor-1.js]");
    expect(sanitizeLoafLocation("")).toBe("");
  });

  it("formats compact file + function/invoker labels without duplicating identical names", () => {
    expect(
      formatLoafScriptLabel({
        sourceURL: "https://app.raft.build/assets/app-shell-Ab12.js?v=1",
        sourceFunctionName: "renderTimeline",
        invoker: "Window.requestAnimationFrame",
      }),
    ).toBe("app-shell-Ab12.js renderTimeline");

    expect(
      formatLoafScriptLabel({
        sourceURL: "https://app.raft.build/assets/entry.js",
        sourceFunctionName: "",
        invoker: "https://app.raft.build/assets/entry.js",
      }),
    ).toBe("entry.js");

    expect(
      formatLoafScriptLabel({
        sourceURL: "",
        sourceFunctionName: "",
        invoker: "",
        invokerType: "user-callback",
      }),
    ).toBe("user-callback");
  });

  it("summarizes LoAFs inside the measurement window, clipping straddling frames and ranking top scripts", () => {
    const entries: RawLoafEntry[] = [
      {
        startTime: 100,
        duration: 180,
        blockingDuration: 130,
        styleAndLayoutStart: 250,
        scripts: [
          {
            sourceURL: "https://app.raft.build/assets/vendor-react-1234.js",
            sourceFunctionName: "workLoopSync",
            sourceCharPosition: 4021,
            invoker: "Promise.then",
            invokerType: "resolve-promise",
            executionStart: 110,
            duration: 120,
            forcedStyleAndLayoutDuration: 32,
          },
          {
            sourceURL: "https://app.raft.build/assets/app-shell-5678.js",
            sourceFunctionName: "hydrateStore",
            sourceCharPosition: 912,
            invoker: "https://app.raft.build/assets/app-shell-5678.js",
            invokerType: "module-script",
            executionStart: 230,
            duration: 20,
            forcedStyleAndLayoutDuration: 0,
          },
        ],
      },
      {
        // Straddles endMs = 400: 60 ms inside [340, 400]
        startTime: 340,
        duration: 100,
        blockingDuration: 50,
        styleAndLayoutStart: 390,
        scripts: [
          {
            sourceURL: "https://app.raft.build/assets/vendor-react-1234.js",
            sourceFunctionName: "workLoopSync",
            sourceCharPosition: 4021,
            invoker: "Promise.then",
            invokerType: "resolve-promise",
            executionStart: 350,
            duration: 40,
            forcedStyleAndLayoutDuration: 10,
          },
        ],
      },
      {
        // Strictly after endMs = 400: excluded
        startTime: 450,
        duration: 200,
        blockingDuration: 150,
        scripts: [
          {
            sourceURL: "https://app.raft.build/assets/late.js",
            sourceFunctionName: "afterReady",
            duration: 180,
          },
        ],
      },
    ];

    const summary = summarizeLoaf(entries, { startMs: 0, endMs: 400 });
    expect(summary).toEqual({
      count: 2,
      totalMs: 240,
      blockingMs: 180,
      maxMs: 180,
      scriptMs: 180,
      styleAndLayoutMs: 40,
      forcedStyleAndLayoutMs: 42,
      topScripts: [
        {
          script: "vendor-react-1234.js workLoopSync",
          invokerType: "resolve-promise",
          totalMs: 160,
          maxMs: 120,
          count: 2,
          forcedStyleAndLayoutMs: 42,
          sourceCharPosition: 4021,
        },
        {
          script: "app-shell-5678.js hydrateStore",
          invokerType: "module-script",
          totalMs: 20,
          maxMs: 20,
          count: 1,
          forcedStyleAndLayoutMs: 0,
          sourceCharPosition: 912,
        },
      ],
    });
  });

  it("merges per-run LoAF summaries into medians and recurring top scripts", () => {
    const a = summarizeLoaf([
      {
        startTime: 50,
        duration: 120,
        blockingDuration: 70,
        scripts: [{ sourceURL: "https://x/a.js", sourceFunctionName: "fnA", invokerType: "module-script", duration: 90, forcedStyleAndLayoutDuration: 12 }],
      },
    ]);
    const b = summarizeLoaf([
      {
        startTime: 60,
        duration: 200,
        blockingDuration: 150,
        scripts: [
          { sourceURL: "https://x/a.js", sourceFunctionName: "fnA", invokerType: "module-script", duration: 140, forcedStyleAndLayoutDuration: 24 },
          { sourceURL: "https://x/b.js", sourceFunctionName: "fnB", invokerType: "event-listener", duration: 40, forcedStyleAndLayoutDuration: 0 },
        ],
      },
    ]);
    const c = summarizeLoaf([
      {
        startTime: 70,
        duration: 150,
        blockingDuration: 100,
        scripts: [{ sourceURL: "https://x/a.js", sourceFunctionName: "fnA", invokerType: "module-script", duration: 110, forcedStyleAndLayoutDuration: 18 }],
      },
    ]);

    expect(mergeLoafSummaries([null, undefined])).toBeNull();
    expect(mergeLoafSummaries([a, b, c])).toEqual({
      loads: 3,
      count: 1,
      totalMs: 150,
      blockingMs: 100,
      maxMs: 150,
      scriptMs: 110,
      styleAndLayoutMs: 0,
      forcedStyleAndLayoutMs: 18,
      topScripts: [
        { script: "a.js fnA", invokerType: "module-script", loads: 3, medianTotalMs: 110, maxMs: 140, medianForcedLayoutMs: 18 },
        { script: "b.js fnB", invokerType: "event-listener", loads: 1, medianTotalMs: 40, maxMs: 40, medianForcedLayoutMs: 0 },
      ],
    });
  });

  it("produces a syntactically valid browser init script", () => {
    const src = loafObserverInitScript(250);
    expect(src).toContain("long-animation-frame");
    expect(src).toContain("__perfLoafEntries");
    expect(src).toContain("250");
    expect(() => new Function(src)).not.toThrow();
  });
});
