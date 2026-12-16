import assert from "node:assert/strict";
import { AxiosError } from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";

// #proj-deploy:#100: a read write answered `429 read_mutation_busy` (the server
// wrote nothing: the in-flight cap, or admission timed out on a lock) is sent
// again after Retry-After by the REAL api client, so no caller shows an error
// (the Activity row's Mark as Read / Unread toggle toasted on it). Only the
// network (adapter) and the token refresh are stubbed.

const refreshMock = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("../src/utils/refreshCoordinator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/refreshCoordinator")>()),
  refreshTokensWithDedupe: () => refreshMock.refresh(),
}));

import { CanceledError } from "axios";
import api from "../src/api/client";
import { hasWritesInFlight } from "../src/utils/inFlightWrites";
import { READ_MUTATION_BUSY_RETRY, isReadMutationBusyError, readMutationBusyRetryDelayMs } from "../src/api/readMutationBusy";
import { updateAuthRuntimeSnapshot } from "../src/utils/authSessionRuntime";
import { __resetAuthTraceForTest, setAuthTraceFetchForTest, setAuthTraceServerIdGetter } from "../src/utils/webAuthTrace";

const BUSY_BODY = {
  error: "Too many read or Done changes are still in progress for you; send this one again in a moment.",
  code: "read_mutation_busy",
  errorCode: "read_mutation_busy",
  retryAfterSeconds: 1,
};

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown, headers: Record<string, string> = {}) {
  if (status < 400) return { data, status, statusText: "", headers, config };
  throw new AxiosError(`HTTP ${status}`, "ERR_BAD_REQUEST", config, undefined, { config, data, headers, status, statusText: "" });
}

function busy429(config: InternalAxiosRequestConfig) {
  return answer(config, 429, BUSY_BODY, { "retry-after": "1" });
}

function stubGlobal(name: "localStorage" | "window", value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  };
}

function memoryStorage(initial: Record<string, string>): Storage {
  const store: Record<string, string> = { ...initial };
  return {
    get length() { return Object.keys(store).length; },
    clear: () => { for (const key of Object.keys(store)) delete store[key]; },
    getItem: (key: string) => (key in store ? store[key]! : null),
    key: (index: number) => Object.keys(store)[index] ?? null,
    removeItem: (key: string) => { delete store[key]; },
    setItem: (key: string, value: string) => { store[key] = value; },
  };
}

const originalAdapter = api.defaults.adapter;
const restores: Array<() => void> = [];

function useAdapter(adapter: AxiosAdapter) {
  api.defaults.adapter = adapter;
}

async function settleWithFakeTime<T>(pending: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(READ_MUTATION_BUSY_RETRY.maxTotalWaitMs + 1_000);
  return outcome;
}

beforeEach(() => {
  restores.push(stubGlobal("localStorage", memoryStorage({ slock_access_token: "access-1", slock_refresh_token: "refresh-1" })));
  restores.push(stubGlobal("window", { location: { href: "https://app.example.test/s/server/c/general" } }));
  __resetAuthTraceForTest();
  setAuthTraceServerIdGetter(() => undefined);
  setAuthTraceFetchForTest(async () => new Response("{}", { status: 200 }));
  updateAuthRuntimeSnapshot({ initialized: true, restoreState: "authenticated" });
  refreshMock.refresh.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  api.defaults.adapter = originalAdapter;
  while (restores.length) restores.pop()!();
  __resetAuthTraceForTest();
});

describe("the rule: status AND code", () => {
  test("429 with code read_mutation_busy is it; another 429 or code is not", () => {
    const error = (status: number, data: unknown) => ({ response: { status, data } });
    assert.equal(isReadMutationBusyError(error(429, BUSY_BODY)), true);
    assert.equal(isReadMutationBusyError(error(429, { code: "rate_limited" })), false);
    assert.equal(isReadMutationBusyError(error(503, BUSY_BODY)), false);
    assert.equal(isReadMutationBusyError(new Error("read_mutation_busy")), false);
  });

  test("waits Retry-After plus jitter and stops at the caps", () => {
    const error = { response: { status: 429, data: BUSY_BODY, headers: { "retry-after": "1" } } };
    assert.equal(readMutationBusyRetryDelayMs(error, { retries: 0, waitedMs: 0 }, () => 0), 1_000);
    assert.equal(readMutationBusyRetryDelayMs(error, { retries: READ_MUTATION_BUSY_RETRY.maxRetries, waitedMs: 0 }, () => 0), null);
    assert.equal(readMutationBusyRetryDelayMs(error, { retries: 0, waitedMs: READ_MUTATION_BUSY_RETRY.maxTotalWaitMs }, () => 0), null);
  });
});

describe("api client", () => {
  test("a read write refused busy is sent again after Retry-After and then answers", async () => {
    vi.useFakeTimers();
    const sentAt: number[] = [];
    useAdapter(async (config) => {
      sentAt.push(Date.now());
      return sentAt.length === 1 ? busy429(config) : answer(config, 200, { ok: true, seq: 7 });
    });
    const { value, error } = await settleWithFakeTime(api.post("/channels/c1/read-all"));
    assert.equal(error, undefined);
    assert.deepEqual(value?.data, { ok: true, seq: 7 });
    assert.equal(sentAt.length, 2);
    const waited = sentAt[1]! - sentAt[0]!;
    assert.ok(waited >= 1_000 && waited < 1_000 + READ_MUTATION_BUSY_RETRY.maxJitterMs, `waited ${waited}ms`);
  });

  test("it stays a write in flight while it waits, so the tab does not reload it away", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return sends === 1 ? busy429(config) : answer(config, 200, { ok: true });
    });
    const pending = api.post("/channels/c1/read-all");
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sends, 1);
    assert.equal(hasWritesInFlight(), true, "counted during the Retry-After wait");
    const { error } = await settleWithFakeTime(pending);
    assert.equal(error, undefined);
    assert.equal(hasWritesInFlight(), false);
  });

  test("aborted during the wait: not sent again, the caller sees a cancel, nothing left in flight", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return busy429(config);
    });
    const controller = new AbortController();
    const pending = api.post("/channels/c1/unread", undefined, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const { error } = await settleWithFakeTime(pending);
    assert.equal(sends, 1);
    assert.ok(error instanceof CanceledError);
    assert.equal(hasWritesInFlight(), false);
  });

  test("it stops at the cap and the caller gets the 429", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return busy429(config);
    });
    const { error } = await settleWithFakeTime(api.post("/channels/c1/unread"));
    assert.equal(sends, 1 + READ_MUTATION_BUSY_RETRY.maxRetries);
    assert.equal(isReadMutationBusyError(error), true);
  });

  test("another 429 is not sent again", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return answer(config, 429, { code: "rate_limited" }, { "retry-after": "1" });
    });
    const { error } = await settleWithFakeTime(api.post("/channels/c1/read-all"));
    assert.equal(sends, 1);
    assert.ok(error);
  });
});
