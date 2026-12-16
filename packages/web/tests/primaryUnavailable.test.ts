import assert from "node:assert/strict";
import axios, { AxiosError } from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";

// #proj-deploy:#50: the web's handling of `503 primary_unavailable` (the main
// database is down; server side #proj-deploy:#48, mocked here from the
// contract: status 503, body `code: "primary_unavailable"`, `error` text,
// integer `Retry-After`). Drives the REAL api client through its REAL
// interceptors; only the network (adapter) and the token refresh are stubbed.

const refreshMock = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("../src/utils/refreshCoordinator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/refreshCoordinator")>()),
  refreshTokensWithDedupe: () => refreshMock.refresh(),
}));

import api from "../src/api/client";
import {
  PRIMARY_READ_RETRY,
  isPrimaryUnavailableError,
  primaryReadRetryDelayMs,
  primaryUnavailableMessageId,
} from "../src/api/primaryUnavailable";
import { MIN_SHOWN_MS, SERVICE_PROBE, installServiceProbe, noteServiceAnswered, notePrimaryUnavailable, resetServiceNoticeForTest, useServiceNoticeStore } from "../src/store/serviceNotice";
import { createRefreshCoordinator } from "../src/utils/refreshCoordinator";
import { shouldLogoutAfterRefreshFailure } from "../src/utils/authSessionPolicy";
import { updateAuthRuntimeSnapshot } from "../src/utils/authSessionRuntime";
import { useAuthStore } from "../src/store/authStore";
import { SERVER_SIGN_OUT_RETRY, hasPendingServerSignOut, serverSignOutClient, signOutOnThisDevice, stopServerSignOutRetry } from "../src/store/signOut";
import { setToastManager } from "../src/components/toastBridge";
import { PRIMARY_PROBE_PATH, probePrimary } from "../src/api/primaryProbe";
import { __resetAuthTraceForTest, setAuthTraceFetchForTest, setAuthTraceServerIdGetter } from "../src/utils/webAuthTrace";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider, createIntl } from "react-intl";
import { ServiceNoticeRegion } from "../src/components/errors/ServiceNoticeBanner";
import type { ServiceNoticeKind } from "../src/store/serviceNotice";
import { mergedMessages } from "../src/i18n/messages";
import type { Locale } from "../src/i18n/locale";

const PRIMARY_BODY = { error: "The database is temporarily unavailable", code: "primary_unavailable" };

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown, headers: Record<string, string> = {}) {
  if (status < 400) return { data, status, statusText: "", headers, config };
  throw new AxiosError(`HTTP ${status}`, status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST", config, undefined, {
    config,
    data,
    headers,
    status,
    statusText: "",
  });
}

function primary503(config: InternalAxiosRequestConfig, retryAfter = "2") {
  return answer(config, 503, PRIMARY_BODY, { "retry-after": retryAfter });
}

// A readable access token, as the server signs them: its subject is the person.
function accessToken(sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub, type: "access" })}.sig`;
}

function stubStorage(initial: Record<string, string>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store: Record<string, string> = { ...initial };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return Object.keys(store).length; },
      clear: () => { for (const key of Object.keys(store)) delete store[key]; },
      getItem: (key: string) => (key in store ? store[key]! : null),
      key: (index: number) => Object.keys(store)[index] ?? null,
      removeItem: (key: string) => { delete store[key]; },
      setItem: (key: string, value: string) => { store[key] = value; },
    } satisfies Storage,
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function stubWindow(href = "https://app.example.test/s/server/c/general") {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const win = { location: { href } };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  return {
    href: () => win.location.href,
    restore: () => {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
    },
  };
}

let restoreStorage: () => void = () => {};
let win: ReturnType<typeof stubWindow>;
const originalAdapter = api.defaults.adapter;

function useAdapter(adapter: AxiosAdapter) {
  api.defaults.adapter = adapter;
}

beforeEach(() => {
  restoreStorage = stubStorage({ slock_access_token: "access-1", slock_refresh_token: "refresh-1" });
  win = stubWindow();
  __resetAuthTraceForTest();
  setAuthTraceServerIdGetter(() => undefined);
  setAuthTraceFetchForTest(async () => new Response("{}", { status: 200 }));
  updateAuthRuntimeSnapshot({ initialized: true, restoreState: "authenticated" });
  resetServiceNoticeForTest();
  refreshMock.refresh.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  api.defaults.adapter = originalAdapter;
  win.restore();
  restoreStorage();
  resetServiceNoticeForTest();
  __resetAuthTraceForTest();
});

/** Runs `pending` while fake time moves on far enough for every capped retry. */
async function settleWithFakeTime<T>(pending: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(PRIMARY_READ_RETRY.maxTotalWaitMs + 1_000);
  return outcome;
}

describe("the rule: status AND code", () => {
  test("503 with code primary_unavailable is it", () => {
    assert.equal(isPrimaryUnavailableError({ response: { status: 503, data: PRIMARY_BODY } }), true);
  });

  test("a 503 without the code, the code on another status, or the text alone is not", () => {
    assert.equal(isPrimaryUnavailableError({ response: { status: 503, data: { error: "Service Unavailable" } } }), false);
    assert.equal(isPrimaryUnavailableError({ response: { status: 503, data: { code: "rw_overloaded", retryable: true } } }), false);
    assert.equal(isPrimaryUnavailableError({ response: { status: 503, data: "primary_unavailable" } }), false);
    assert.equal(isPrimaryUnavailableError({ response: { status: 503, data: { error: "primary_unavailable" } } }), false);
    assert.equal(isPrimaryUnavailableError({ response: { status: 500, data: PRIMARY_BODY } }), false);
    assert.equal(isPrimaryUnavailableError(new Error("primary_unavailable")), false);
    assert.equal(isPrimaryUnavailableError(null), false);
  });

  test("its copy: unconfirmed for a write, not-confirmed-revoked for a revoke, nothing for other failures", () => {
    const outage = { response: { status: 503, data: PRIMARY_BODY } };
    assert.equal(primaryUnavailableMessageId(outage, "write"), "app.serviceNotice.writeUnconfirmed");
    assert.equal(primaryUnavailableMessageId(outage, "revoke"), "app.serviceNotice.revokeUnconfirmed");
    assert.equal(primaryUnavailableMessageId(outage, "signOut"), "app.serviceNotice.signOutUnconfirmed");
    assert.equal(primaryUnavailableMessageId({ response: { status: 503, data: {} } }, "revoke"), null);
  });
});

describe("read retry delay", () => {
  const outage = (retryAfter?: string) => ({
    response: { status: 503, data: PRIMARY_BODY, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } },
  });
  const start = { retries: 0, waitedMs: 0 };

  test("waits Retry-After plus jitter", () => {
    assert.equal(primaryReadRetryDelayMs(outage("4"), start, () => 0), 4_000);
    assert.equal(primaryReadRetryDelayMs(outage("4"), start, () => 0.5), 4_000 + PRIMARY_READ_RETRY.maxJitterMs / 2);
  });

  test("falls back without a usable Retry-After and keeps the wait within bounds", () => {
    assert.equal(primaryReadRetryDelayMs(outage(), start, () => 0), PRIMARY_READ_RETRY.defaultDelayMs);
    assert.equal(primaryReadRetryDelayMs(outage("soon"), start, () => 0), PRIMARY_READ_RETRY.defaultDelayMs);
    assert.equal(primaryReadRetryDelayMs(outage("0"), start, () => 0), PRIMARY_READ_RETRY.minDelayMs);
    assert.equal(primaryReadRetryDelayMs(outage("3600"), start, () => 0), PRIMARY_READ_RETRY.maxDelayMs);
  });

  test("stops at the retry cap and at the total-wait cap", () => {
    assert.equal(primaryReadRetryDelayMs(outage("1"), { retries: PRIMARY_READ_RETRY.maxRetries, waitedMs: 0 }, () => 0), null);
    assert.equal(primaryReadRetryDelayMs(outage("5"), { retries: 1, waitedMs: PRIMARY_READ_RETRY.maxTotalWaitMs - 4_000 }, () => 0), null);
  });

  test("other failures get no delay", () => {
    assert.equal(primaryReadRetryDelayMs({ response: { status: 503, data: {} } }, start), null);
  });
});

describe("api client", () => {
  test("a read is retried after Retry-After and then answers", async () => {
    vi.useFakeTimers();
    const sentAt: number[] = [];
    useAdapter(async (config) => {
      sentAt.push(Date.now());
      return sentAt.length === 1 ? primary503(config, "2") : answer(config, 200, { ok: true });
    });
    const { value, error } = await settleWithFakeTime(api.get("/servers"));
    assert.equal(error, undefined);
    assert.deepEqual(value?.data, { ok: true });
    assert.equal(sentAt.length, 2);
    const waited = sentAt[1]! - sentAt[0]!;
    assert.ok(waited >= 2_000 && waited < 2_000 + PRIMARY_READ_RETRY.maxJitterMs, `waited ${waited}ms`);
  });

  test("a read is not resent as another person who signed in during the wait (#triage:#826)", async () => {
    vi.useFakeTimers();
    const personX = accessToken("person-x");
    const personY = accessToken("person-y");
    localStorage.setItem("slock_access_token", personX);
    const sentAs: string[] = [];
    useAdapter(async (config) => {
      sentAs.push(String(config.headers.get("Authorization") ?? ""));
      // Another tab signs in as person-y while this read waits out Retry-After.
      localStorage.setItem("slock_access_token", personY);
      localStorage.setItem("slock_refresh_token", "refresh-y");
      return primary503(config, "1");
    });
    const { error } = await settleWithFakeTime(api.get("/servers"));
    assert.deepEqual(sentAs, [`Bearer ${personX}`]);
    assert.equal(isPrimaryUnavailableError(error), true);
    assert.equal(localStorage.getItem("slock_access_token"), personY, "their session stays");
  });

  test("a read stops at the cap and the caller gets the 503", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return primary503(config, "1");
    });
    const { error } = await settleWithFakeTime(api.get("/servers"));
    assert.equal(sends, 1 + PRIMARY_READ_RETRY.maxRetries);
    assert.equal(isPrimaryUnavailableError(error), true);
  });

  test("a write is never retried", async () => {
    vi.useFakeTimers();
    for (const method of ["post", "put", "patch", "delete"] as const) {
      let sends = 0;
      useAdapter(async (config) => {
        sends += 1;
        return primary503(config, "1");
      });
      const { error } = await settleWithFakeTime(api.request({ method, url: "/v2/messages", data: { content: "hi" } }));
      assert.equal(sends, 1, `${method} must be sent once`);
      assert.equal(isPrimaryUnavailableError(error), true);
    }
  });

  test("a 503 without the code is not retried and raises no notice", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return answer(config, 503, { error: "primary_unavailable" }, { "retry-after": "1" });
    });
    const { error } = await settleWithFakeTime(api.get("/servers"));
    assert.equal(sends, 1);
    assert.equal(isPrimaryUnavailableError(error), false);
    assert.equal(useServiceNoticeStore.getState().kind, null);
  });

  test("an abort while waiting cancels the retry", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return primary503(config, "5");
    });
    const controller = new AbortController();
    const pending = api.get("/servers", { signal: controller.signal }).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const error = await pending;
    assert.equal(axios.isCancel(error), true);
    await vi.advanceTimersByTimeAsync(PRIMARY_READ_RETRY.maxTotalWaitMs);
    assert.equal(sends, 1);
  });

  test("the notice shows on the 503 and clears on the next success, held at least MIN_SHOWN_MS", async () => {
    vi.useFakeTimers();
    let fail = true;
    useAdapter(async (config) => (fail ? primary503(config, "1") : answer(config, 200, {})));
    await api.post("/v2/messages", {}).catch(() => null);
    assert.equal(useServiceNoticeStore.getState().kind, "primary_unavailable");
    fail = false;
    await api.get("/servers");
    assert.equal(useServiceNoticeStore.getState().kind, "primary_unavailable", "not cleared inside the hold");
    await vi.advanceTimersByTimeAsync(MIN_SHOWN_MS);
    assert.equal(useServiceNoticeStore.getState().kind, null);
  });
});

describe("replica_conflict (#proj-deploy:#51): the channel history GET", () => {
  const CONFLICT_BODY = { error: "Replica replay conflict, retry", code: "primary_unavailable", reason: "replica_conflict" };
  const HISTORY = "/messages/channel/channel-1?limit=50&before=1200";

  test("is resent once, whole (same URL and paging params), and answers", async () => {
    vi.useFakeTimers();
    const sent: Array<{ url: string; params: unknown }> = [];
    useAdapter(async (config) => {
      sent.push({ url: api.getUri(config), params: config.params });
      return sent.length === 1 ? answer(config, 503, CONFLICT_BODY, { "retry-after": "1" }) : answer(config, 200, { messages: [{ seq: 1199 }] });
    });
    const { value, error } = await settleWithFakeTime(api.get(HISTORY, { params: { around: undefined, includeThreads: 1 } }));
    assert.equal(error, undefined);
    assert.deepEqual(value?.data, { messages: [{ seq: 1199 }] });
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0], "the resend is the same request");
    assert.match(sent[1]!.url, /\/messages\/channel\/channel-1\?limit=50&before=1200/);
    assert.equal(useServiceNoticeStore.getState().kind, null, "a replica conflict is not the outage notice");
  });

  test("a second conflict stops there: one retry, then the caller gets the 503", async () => {
    vi.useFakeTimers();
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return answer(config, 503, CONFLICT_BODY, { "retry-after": "1" });
    });
    const { error } = await settleWithFakeTime(api.get(HISTORY));
    assert.equal(sends, 2);
    assert.equal(isPrimaryUnavailableError(error), true);
    assert.equal(useServiceNoticeStore.getState().kind, null);
  });

  test("waits the Retry-After of 1 s (plus jitter) before the resend", () => {
    const conflict = { response: { status: 503, data: CONFLICT_BODY, headers: { "retry-after": "1" } } };
    assert.equal(primaryReadRetryDelayMs(conflict, { retries: 0, waitedMs: 0 }, () => 0), 1_000);
    assert.equal(primaryReadRetryDelayMs(conflict, { retries: 1, waitedMs: 1_000 }, () => 0), null);
  });
});

describe("token refresh", () => {
  test("a refresh answered 503 primary_unavailable keeps the session, and the read is tried again", async () => {
    vi.useFakeTimers();
    const refreshOutage = new AxiosError("HTTP 503", "ERR_BAD_RESPONSE", undefined, undefined, {
      config: {} as InternalAxiosRequestConfig, data: PRIMARY_BODY, headers: { "retry-after": "2" }, status: 503, statusText: "",
    });
    refreshMock.refresh
      .mockRejectedValueOnce(refreshOutage)
      .mockImplementationOnce(async () => {
        // As the real coordinator does: the new access token is stored, so the resent request carries it.
        localStorage.setItem("slock_access_token", "access-2");
        return { accessToken: "access-2", refreshToken: "refresh-1" };
      });
    const seen: string[] = [];
    useAdapter(async (config) => {
      const auth = String(config.headers.get("Authorization") ?? "");
      seen.push(auth);
      return auth === "Bearer access-2" ? answer(config, 200, { ok: true }) : answer(config, 401, {});
    });
    const { value, error } = await settleWithFakeTime(api.get("/servers"));
    assert.equal(error, undefined);
    assert.deepEqual(value?.data, { ok: true });
    assert.equal(refreshMock.refresh.mock.calls.length, 2);
    assert.equal(win.href(), "https://app.example.test/s/server/c/general", "not sent to sign-in");
    assert.equal(localStorage.getItem("slock_refresh_token"), "refresh-1", "the session's tokens stay");
    assert.deepEqual(seen, ["Bearer access-1", "Bearer access-1", "Bearer access-2"]);
  });

  test("a write whose refresh met the outage rejects with the 503 and keeps the session", async () => {
    const refreshOutage = new AxiosError("HTTP 503", "ERR_BAD_RESPONSE", undefined, undefined, {
      config: {} as InternalAxiosRequestConfig, data: PRIMARY_BODY, headers: {}, status: 503, statusText: "",
    });
    refreshMock.refresh.mockRejectedValue(refreshOutage);
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return answer(config, 401, {});
    });
    const error = await api.post("/v2/messages", {}).then(() => null, (failure: unknown) => failure);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(isPrimaryUnavailableError(error), true);
    assert.equal(sends, 1);
    assert.equal(win.href(), "https://app.example.test/s/server/c/general");
    assert.equal(localStorage.getItem("slock_access_token"), "access-1");
  });

  test("POSITIVE CONTROL (Warden): a refresh answered 401 still logs out", async () => {
    const refused = new AxiosError("HTTP 401", "ERR_BAD_REQUEST", undefined, undefined, {
      config: {} as InternalAxiosRequestConfig, data: {}, headers: {}, status: 401, statusText: "",
    });
    refreshMock.refresh.mockRejectedValue(refused);
    useAdapter(async (config) => answer(config, 401, {}));
    await api.get("/servers").catch(() => null);
    // clearAuthAndRedirect awaits a terminal trace flush before navigating.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(win.href(), "/");
    assert.equal(localStorage.getItem("slock_access_token"), null);
    assert.equal(localStorage.getItem("slock_refresh_token"), null);
  });

  test("the verdict: 503 keeps the session, 401 ends it", () => {
    assert.equal(shouldLogoutAfterRefreshFailure({ status: 503, hasRefreshToken: true }), false);
    assert.equal(shouldLogoutAfterRefreshFailure({ status: 401, hasRefreshToken: true }), true);
  });

  test("the coordinator does not hammer a refresh answered 503 primary_unavailable", async () => {
    let tries = 0;
    const coordinator = createRefreshCoordinator({
      readRefreshToken: () => "refresh-1",
      writeTokens: () => {},
      requestRefresh: async () => {
        tries += 1;
        throw new AxiosError("HTTP 503", "ERR_BAD_RESPONSE", undefined, undefined, {
          config: {} as InternalAxiosRequestConfig, data: PRIMARY_BODY, headers: { "retry-after": "5" }, status: 503, statusText: "",
        });
      },
    });
    const error = await coordinator.refresh().then(() => null, (failure: unknown) => failure);
    assert.equal(isPrimaryUnavailableError(error), true);
    assert.equal(tries, 1, "Retry-After says when; no 250/750 ms quick retries");
  });
});

describe("Settings › Log out (Tenny): always signs out here", () => {
  const formatMessage = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") }).formatMessage;
  const NOTICE = "Signed out on this device. The server hasn't confirmed yet; we'll retry automatically once service is back.";
  const originalRetryAdapter = serverSignOutClient.defaults.adapter;
  let originalLogout: ReturnType<typeof useAuthStore.getState>["logout"];
  let logout: ReturnType<typeof vi.fn>;
  let toasts: Array<{ title: string; type?: string; timeout?: number }>;

  beforeEach(() => {
    toasts = [];
    setToastManager({ add: (toast) => { toasts.push(toast); return `toast-${toasts.length}`; } });
    originalLogout = useAuthStore.getState().logout;
    logout = vi.fn();
    useAuthStore.setState({ refreshToken: "refresh-1", logout });
  });

  afterEach(() => {
    stopServerSignOutRetry();
    setToastManager(null);
    serverSignOutClient.defaults.adapter = originalRetryAdapter;
    useAuthStore.setState({ logout: originalLogout, refreshToken: null });
  });

  function storageSnapshot(): string {
    return JSON.stringify(Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i), localStorage.getItem(localStorage.key(i)!)]));
  }

  /** The retry's sends (its own client), answered by `reply` in turn (the last repeats). */
  function retrySends(...replies: Array<(config: InternalAxiosRequestConfig) => unknown>) {
    const sent: Array<{ body: unknown; authorization: unknown }> = [];
    serverSignOutClient.defaults.adapter = async (config) => {
      sent.push({ body: JSON.parse(String(config.data)), authorization: config.headers.get("Authorization") ?? null });
      return replies[Math.min(sent.length - 1, replies.length - 1)]!(config) as never;
    };
    return sent;
  }

  test("on 503: signed out here, the notice shows, and the server sign-out is retried until it answers, once after recovery", async () => {
    vi.useFakeTimers();
    useAdapter(async (config) => primary503(config, "5"));
    const sent = retrySends((config) => primary503(config, "5"), (config) => answer(config, 200, { ok: true }));
    const storedBefore = storageSnapshot();

    await signOutOnThisDevice(formatMessage);
    assert.deepEqual(logout.mock.calls, [["explicit_user_logout", { serverAsked: true }]]);
    assert.deepEqual(toasts, [{ title: NOTICE, type: "warning", timeout: 0 }]);
    assert.equal(sent.length, 0, "the retry waits for Retry-After");

    await vi.advanceTimersByTimeAsync(SERVER_SIGN_OUT_RETRY.maxDelayMs * 3);
    assert.equal(sent.length, 2, "still down once, then answered once after recovery");
    for (const send of sent) {
      assert.deepEqual(send.body, { refreshToken: "refresh-1" });
      assert.equal(send.authorization, null, "never this device's (or the next person's) access token");
    }
    assert.equal(hasPendingServerSignOut(), false, "the token is dropped on success");
    await vi.advanceTimersByTimeAsync(SERVER_SIGN_OUT_RETRY.maxTotalMs);
    assert.equal(sent.length, 2, "nothing after it answered");
    const storedAfter = storageSnapshot();
    assert.equal(storedAfter, storedBefore, "the retry writes nothing to storage");
  });

  test("still down: gives up at the cap and drops the token", async () => {
    vi.useFakeTimers();
    useAdapter(async (config) => primary503(config, "5"));
    const sent = retrySends((config) => primary503(config, "5"));
    await signOutOnThisDevice(formatMessage);
    await vi.advanceTimersByTimeAsync(SERVER_SIGN_OUT_RETRY.maxTotalMs + 60_000);
    assert.equal(sent.length, SERVER_SIGN_OUT_RETRY.maxAttempts);
    assert.equal(hasPendingServerSignOut(), false);
  });

  test("a 4xx on the retry (the token is already gone) ends it", async () => {
    vi.useFakeTimers();
    useAdapter(async (config) => primary503(config, "1"));
    const sent = retrySends((config) => answer(config, 401, { error: "invalid" }));
    await signOutOnThisDevice(formatMessage);
    await vi.advanceTimersByTimeAsync(SERVER_SIGN_OUT_RETRY.maxTotalMs);
    assert.equal(sent.length, 1);
    assert.equal(hasPendingServerSignOut(), false);
  });

  test("answered: signs out here, without sending the logout twice, no notice, no retry", async () => {
    let sends = 0;
    useAdapter(async (config) => {
      sends += 1;
      return answer(config, 200, { ok: true });
    });
    await signOutOnThisDevice(formatMessage);
    assert.equal(sends, 1);
    assert.deepEqual(logout.mock.calls, [["explicit_user_logout", { serverAsked: true }]]);
    assert.deepEqual(toasts, []);
    assert.equal(hasPendingServerSignOut(), false);
  });

  test("any other failure signs out here as before, no notice, no retry", async () => {
    useAdapter(async (config) => answer(config, 500, { error: "boom" }));
    await signOutOnThisDevice(formatMessage);
    assert.equal(logout.mock.calls.length, 1);
    assert.deepEqual(toasts, []);
    assert.equal(hasPendingServerSignOut(), false);
  });
});

describe("the notice's probe", () => {
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    uninstall = () => {};
  });

  test("reads give up, the outage ends, and the notice goes with no other request", async () => {
    vi.useFakeTimers();
    let down = true;
    const sent: string[] = [];
    useAdapter(async (config) => {
      sent.push(String(config.url));
      return down ? primary503(config, "5") : answer(config, 200, []);
    });
    uninstall = installServiceProbe(probePrimary);
    const { error } = await settleWithFakeTime(api.get("/channels"));
    assert.equal(isPrimaryUnavailableError(error), true, "the read gave up");
    assert.equal(useServiceNoticeStore.getState().kind, "primary_unavailable");

    down = false;
    await vi.advanceTimersByTimeAsync(SERVICE_PROBE.maxDelayMs + SERVICE_PROBE.maxJitterMs + MIN_SHOWN_MS);
    assert.equal(useServiceNoticeStore.getState().kind, null, "the probe saw the recovery");
    assert.ok(sent.includes(PRIMARY_PROBE_PATH));
    const sends = sent.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    assert.equal(sent.length, sends, "no probe once the notice is gone");
  });

  test("backs off while still down, from Retry-After, capped", async () => {
    vi.useFakeTimers();
    const probedAt: number[] = [];
    useAdapter(async (config) => {
      probedAt.push(Date.now());
      return primary503(config, "5");
    });
    uninstall = installServiceProbe(probePrimary);
    notePrimaryUnavailable(Date.now(), 5_000);
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const waits = probedAt.map((at, i) => at - (i === 0 ? start : probedAt[i - 1]!));
    assert.ok(waits[0]! >= 5_000 && waits[0]! < 5_000 + SERVICE_PROBE.maxJitterMs, `first wait ${waits[0]}`);
    assert.ok(waits[1]! >= 10_000, `doubles: ${waits[1]}`);
    for (const wait of waits) assert.ok(wait < SERVICE_PROBE.maxDelayMs + SERVICE_PROBE.maxJitterMs, `capped: ${wait}`);
    assert.ok(probedAt.length <= 15, `light: ${probedAt.length} probes in 10 minutes`);
  });

  test("any answer but a 503 clears; a 503 without the code does not", async () => {
    useAdapter(async (config) => answer(config, 503, { error: "Service Unavailable" }, { "retry-after": "7" }));
    assert.deepEqual(await probePrimary(), { kind: "unavailable", retryAfterMs: 7_000 });
    useAdapter(async (config) => answer(config, 404, { error: "not found" }));
    assert.deepEqual(await probePrimary(), { kind: "answered" });
  });

  test("paused while the page is hidden; showing it probes at once", async () => {
    vi.useFakeTimers();
    const listeners: Array<(event: Event) => void> = [];
    const doc = {
      visibilityState: "hidden" as DocumentVisibilityState,
      addEventListener: (_type: string, listener: (event: Event) => void) => { listeners.push(listener); },
      removeEventListener: () => {},
    };
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    try {
      let sends = 0;
      useAdapter(async (config) => {
        sends += 1;
        return answer(config, 200, []);
      });
      uninstall = installServiceProbe(probePrimary);
      notePrimaryUnavailable(Date.now(), 5_000);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      assert.equal(sends, 0, "nothing sent while hidden");
      assert.equal(useServiceNoticeStore.getState().kind, "primary_unavailable");

      doc.visibilityState = "visible";
      for (const listener of listeners) listener(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(sends, 1, "one probe at once");
      assert.equal(useServiceNoticeStore.getState().kind, null);
    } finally {
      uninstall();
      uninstall = () => {};
      if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });
});

describe("notice store", () => {
  test("a 503 inside the hold cancels the pending clear", () => {
    vi.useFakeTimers();
    notePrimaryUnavailable();
    noteServiceAnswered();
    vi.advanceTimersByTime(MIN_SHOWN_MS / 2);
    notePrimaryUnavailable();
    vi.advanceTimersByTime(MIN_SHOWN_MS);
    assert.equal(useServiceNoticeStore.getState().kind, "primary_unavailable");
    noteServiceAnswered();
    assert.equal(useServiceNoticeStore.getState().kind, null, "held long enough: clears at once");
  });
});

describe("app notice markup", () => {
  // Rendered to markup (no DOM needed): what a person and a screen reader get.
  // The store's show/hold/clear is pinned above; this is what each state renders.
  const markup = (kind: ServiceNoticeKind | null, locale: Locale = "en") => renderToStaticMarkup(
    createElement(IntlProvider, { locale, defaultLocale: "en", messages: mergedMessages(locale) }, createElement(ServiceNoticeRegion, { kind })),
  );

  test("no notice: only the empty polite live region, so a later notice is announced", () => {
    const html = markup(null);
    assert.match(html, /role="status"/);
    assert.match(html, /aria-live="polite"/);
    assert.doesNotMatch(html, /data-testid="service-notice"/);
  });

  test("on the outage: the warning with its line, no button (not dismissible), no nested live region", () => {
    const html = markup("primary_unavailable");
    assert.match(html, /data-testid="service-notice"/);
    assert.match(html, /Raft is temporarily unavailable and recovering\. What you(&#x27;|')ve typed is kept\./);
    assert.doesNotMatch(html, /<button/);
    assert.equal(html.match(/role="(status|alert)"/g)?.length, 1);
    assert.match(markup("primary_unavailable", "zh-cn"), /Raft 暂时不可用，正在恢复。你的输入会保留。/);
  });
});
