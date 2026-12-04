import type { CDPSession } from "playwright";
import { describe, expect, it } from "vitest";
import {
  CDP_CLEANUP_TIMEOUT_MS,
  CDP_DEFAULT_TIMEOUT_MS,
  CDP_HEAVY_TIMEOUT_MS,
  defaultCdpTimeoutMs,
  withCdpTimeouts,
} from "./cdp";

interface RecordedSend {
  method: string;
  params: unknown;
  options: { timeout?: number; signal?: AbortSignal } | undefined;
}

function makeFakeCdp() {
  const calls: RecordedSend[] = [];
  const listeners = new Map<string, number>();
  let detached = false;
  const self = {
    send(method: string, params?: unknown, options?: { timeout?: number; signal?: AbortSignal }) {
      calls.push({ method, params, options });
      return Promise.resolve({ ok: true, method });
    },
    on(event: string) {
      if (this !== self) throw new Error("lost this binding on .on()");
      listeners.set(event, (listeners.get(event) ?? 0) + 1);
      return this;
    },
    detach() {
      if (this !== self) throw new Error("lost this binding on .detach()");
      detached = true;
      return Promise.resolve();
    },
  };
  return {
    cdp: self as unknown as CDPSession,
    calls,
    listeners,
    isDetached: () => detached,
  };
}

describe("cdp timeouts", () => {
  it("picks tiered timeouts for cleanup, control, and heavy protocol commands", () => {
    expect(defaultCdpTimeoutMs("Network.disable")).toBe(CDP_CLEANUP_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Profiler.disable")).toBe(CDP_CLEANUP_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Network.enable")).toBe(CDP_DEFAULT_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Emulation.setCPUThrottlingRate")).toBe(CDP_DEFAULT_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Tracing.start")).toBe(CDP_HEAVY_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Tracing.end")).toBe(CDP_HEAVY_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Profiler.stop")).toBe(CDP_HEAVY_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Fetch.getResponseBody")).toBe(CDP_HEAVY_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("HeapProfiler.collectGarbage")).toBe(CDP_HEAVY_TIMEOUT_MS);
    expect(defaultCdpTimeoutMs("Performance.getMetrics")).toBe(CDP_HEAVY_TIMEOUT_MS);
  });

  it("injects default per-method timeout options without disturbing params or return values", async () => {
    const fake = makeFakeCdp();
    const wrapped = withCdpTimeouts(fake.cdp);

    const res = await wrapped.send("Network.enable");
    await wrapped.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await wrapped.send("Tracing.end");
    await wrapped.send("Network.disable");

    expect(res).toEqual({ ok: true, method: "Network.enable" });
    expect(fake.calls).toEqual([
      { method: "Network.enable", params: undefined, options: { timeout: CDP_DEFAULT_TIMEOUT_MS } },
      { method: "Emulation.setCPUThrottlingRate", params: { rate: 4 }, options: { timeout: CDP_DEFAULT_TIMEOUT_MS } },
      { method: "Tracing.end", params: undefined, options: { timeout: CDP_HEAVY_TIMEOUT_MS } },
      { method: "Network.disable", params: undefined, options: { timeout: CDP_CLEANUP_TIMEOUT_MS } },
    ]);
  });

  it("lets per-call and session overrides win over default timeouts and forwards signals", async () => {
    const fake = makeFakeCdp();
    const sessionController = new AbortController();
    const callController = new AbortController();
    const wrapped = withCdpTimeouts(fake.cdp, { timeoutMs: 8_000, signal: sessionController.signal });

    await wrapped.send("Network.enable");
    await wrapped.send("Network.enable", undefined, { timeout: 2_500 });
    await wrapped.send("Profiler.stop", undefined, { timeout: 45_000, signal: callController.signal });

    expect(fake.calls[0]?.options).toEqual({ timeout: 8_000, signal: sessionController.signal });
    expect(fake.calls[1]?.options).toEqual({ timeout: 2_500, signal: sessionController.signal });
    expect(fake.calls[2]?.options?.timeout).toBe(45_000);
    expect(fake.calls[2]?.options?.signal).toBeInstanceOf(AbortSignal);
    expect(fake.calls[2]?.options?.signal?.aborted).toBe(false);
    callController.abort();
    expect(fake.calls[2]?.options?.signal?.aborted).toBe(true);
  });

  it("preserves `this` binding for non-send methods like on() and detach()", async () => {
    const fake = makeFakeCdp();
    const wrapped = withCdpTimeouts(fake.cdp);

    wrapped.on("Network.responseReceived", () => {});
    await wrapped.detach();

    expect(fake.listeners.get("Network.responseReceived")).toBe(1);
    expect(fake.isDetached()).toBe(true);
  });
});
