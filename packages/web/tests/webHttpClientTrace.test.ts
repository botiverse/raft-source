import assert from "node:assert/strict";
import { parseTraceparent } from "@botiverse/raft-shared";
import axios, { AxiosError, CanceledError } from "axios";
import type { InternalAxiosRequestConfig } from "axios";
import api from "../src/api/client";
import type { CompletedTraceSpan } from "@botiverse/raft-shared";
import {
  __setWebHttpClientTraceSinkForTest,
  attachWebHttpClientTrace,
  continueWebHttpClientTrace,
  finishWebHttpClientTrace,
  markWebHttpBootVia,
  forwardHttpDiagnosticAttrs,
  startWebHttpClientSpan,
  webHttpNetworkErrorCode,
} from "../src/utils/webHttpClientTrace";
import {
  __resetAuthTraceForTest,
  buildWebTraceRecord,
  flushAuthTraces,
  setAuthTraceFetchForTest,
  setAuthTracePrincipalIdGetter,
  setAuthTraceServerIdGetter,
} from "../src/utils/webAuthTrace";

function setTraceTestIdentity(): void {
  setAuthTraceServerIdGetter(() => "server-abc");
  setAuthTracePrincipalIdGetter(() => "user-a");
}

type StubStore = Record<string, string>;

function stubLocalStorage(initial: StubStore): { restore: () => void } {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store: StubStore = { ...initial };
  const stub: Storage = {
    get length() {
      return Object.keys(store).length;
    },
    clear: () => {
      for (const key of Object.keys(store)) delete store[key];
    },
    getItem: (key: string) => store[key] ?? null,
    key: (index: number) => Object.keys(store)[index] ?? null,
    removeItem: (key: string) => {
      delete store[key];
    },
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: stub });
  return {
    restore: () => {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function axiosError(config: InternalAxiosRequestConfig, status?: number): AxiosError {
  return new AxiosError(
    status === undefined ? "network failed" : `HTTP ${status}`,
    status === undefined ? "ERR_NETWORK" : "ERR_BAD_RESPONSE",
    config,
    undefined,
    status === undefined
      ? undefined
      : {
          data: {},
          status,
          statusText: String(status),
          headers: {},
          config,
        },
  );
}

function webHttpRecords(requests: Array<{ body: unknown }>): Array<Record<string, any>> {
  return requests.flatMap(({ body }) => {
    const records = (body as { records?: Array<Record<string, any>> } | null)?.records ?? [];
    return records.filter((record) => record.name === "web.http.client");
  });
}

test("web HTTP client span propagates its own context and uploads the completed span", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ url: string; body: unknown }> = [];

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    const span = startWebHttpClientSpan("post");
    const context = parseTraceparent(span.traceparent);
    assert.ok(context, "outbound traceparent must be a valid W3C context");
    span.end({ statusCode: 503 });
    span.end({ statusCode: 200 }); // duplicate completion must be ignored
    await flushAuthTraces();

    assert.equal(requests.length, 2);
    const body = requests[1]!.body as { records: Array<Record<string, any>> };
    assert.equal(body.records.length, 1);
    const [record] = body.records;
    assert.equal(record.name, "web.http.client");
    assert.equal(record.trace_id, context.traceId);
    assert.equal(record.span_id, context.spanId);
    assert.equal(record.kind, "client");
    assert.equal(record.status, "error");
    assert.equal(record.attrs.method, "POST");
    assert.equal(record.attrs.outcome, "error");
    assert.equal(record.attrs.status_bucket, "5xx");
    assert.equal(record.attrs.status_code, 503);
    assert.equal("url" in record.attrs, false);
    assert.equal("path" in record.attrs, false);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("Forward HTTP diagnostics are bounded, route-specific, and keep unknown responses distinguishable", () => {
  assert.deepEqual(forwardHttpDiagnosticAttrs({
    requestUrl: "/messages/forward",
    statusCode: 409,
    responseData: { code: "authority_changed", requestId: "must-not-escape" },
  }), {
    route_family: "message_forward",
    response_state: "received",
    stable_code: "authority_changed",
    forward_outcome: "error",
    forward_status_bucket: "4xx",
  });
  assert.deepEqual(forwardHttpDiagnosticAttrs({
    requestUrl: "/messages/forward",
    responseData: { code: "attacker-controlled-code" },
  }), {
    route_family: "message_forward",
    response_state: "not_received_unknown",
    stable_code: "network_error",
    forward_outcome: "unknown",
    forward_status_bucket: "network_error",
  });
  assert.deepEqual(forwardHttpDiagnosticAttrs({
    requestUrl: "/messages/forward/enabled",
    statusCode: 200,
  }), {});
  assert.deepEqual(forwardHttpDiagnosticAttrs({
    requestUrl: "/messages/forward",
    statusCode: 200,
    responseHeaders: { "x-raft-forward-outcome": "idempotent_replay" },
  }), {
    route_family: "message_forward",
    response_state: "received",
    stable_code: "idempotent_replay",
    forward_outcome: "idempotent_replay",
    forward_status_bucket: "2xx",
  });
});

test("Forward client span shares the propagated W3C trace and contains no raw route or identifiers", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];
  let injectedTraceparent: string | undefined;

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });
    await api.post("/messages/forward", { requestId: "raw-request-id" }, {
      adapter: async (config) => {
        injectedTraceparent = String(config.headers.traceparent);
        throw new AxiosError("conflict", "ERR_BAD_RESPONSE", config, undefined, {
          data: { code: "idempotency_conflict", requestId: "raw-request-id" },
          status: 409,
          statusText: "Conflict",
          headers: {},
          config,
        });
      },
    }).catch(() => undefined);
    await api.post("/messages/forward", { requestId: "raw-network-request-id" }, {
      adapter: async (config) => {
        throw new AxiosError("connection closed", "ERR_NETWORK", config);
      },
    }).catch(() => undefined);
    await flushAuthTraces();

    const [record, networkRecord] = webHttpRecords(requests);
    const context = parseTraceparent(injectedTraceparent);
    assert.ok(context);
    assert.equal(record.trace_id, context.traceId);
    assert.equal(record.attrs.route_family, "message_forward");
    assert.equal(record.attrs.stable_code, "idempotency_conflict");
    assert.equal(record.attrs.response_state, "received");
    assert.equal("route" in record.attrs, false);
    assert.equal("request_id" in record.attrs, false);
    assert.equal(JSON.stringify(record).includes("raw-request-id"), false);
    assert.equal(networkRecord.attrs.route_family, "message_forward");
    assert.equal(networkRecord.attrs.stable_code, "network_error");
    assert.equal(networkRecord.attrs.response_state, "not_received_unknown");
    assert.equal(networkRecord.attrs.forward_outcome, "unknown");
    assert.equal(JSON.stringify(networkRecord).includes("raw-network-request-id"), false);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("web HTTP client span classifies cancellation without raw request detail", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    const span = startWebHttpClientSpan("get");
    span.end({ cancelled: true });
    await flushAuthTraces();

    const body = requests[1]!.body as { records: Array<Record<string, any>> };
    const [record] = body.records;
    assert.equal(record.status, "cancelled");
    assert.equal(record.attrs.outcome, "cancelled");
    assert.equal(record.attrs.status_bucket, "network_error");
    assert.equal("status_code" in record.attrs, false);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("web HTTP client span pins every status boundary and default method", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];
  const cases: Array<[number | undefined, string, string]> = [
    [undefined, "network_error", "error"],
    [199, "other", "ok"],
    [200, "2xx", "ok"],
    [299, "2xx", "ok"],
    [300, "3xx", "ok"],
    [399, "3xx", "ok"],
    [400, "4xx", "error"],
    [499, "4xx", "error"],
    [500, "5xx", "error"],
    [599, "5xx", "error"],
    [600, "other", "error"],
  ];

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    for (const [statusCode] of cases) {
      startWebHttpClientSpan(undefined).end({ statusCode });
    }
    await flushAuthTraces();

    const records = webHttpRecords(requests);
    assert.equal(records.length, cases.length);
    for (const [index, [statusCode, bucket, status]] of cases.entries()) {
      const record = records[index]!;
      assert.equal(record.name, "web.http.client");
      assert.equal(record.surface, "web");
      assert.equal(record.kind, "client");
      assert.equal(record.status, status);
      assert.equal(record.attrs.method, "GET");
      assert.equal(record.attrs.status_bucket, bucket);
      assert.equal(record.attrs.outcome, status === "ok" ? "success" : "error");
      if (statusCode === undefined) assert.equal("status_code" in record.attrs, false);
      else assert.equal(record.attrs.status_code, statusCode);
    }
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("web trace record preserves an explicit parent, kind, status, and timestamps", () => {
  const record = buildWebTraceRecord("web.http.client", { method: "GET" }, {
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    parentSpanId: "3".repeat(16),
    kind: "client",
    status: "ok",
    startTime: "2026-07-11T00:00:00.000Z",
    endTime: "2026-07-11T00:00:01.000Z",
  });

  assert.equal(record.parent_span_id, "3".repeat(16));
  assert.equal(record.kind, "client");
  assert.equal(record.status, "ok");
  assert.equal(record.start_time, "2026-07-11T00:00:00.000Z");
  assert.equal(record.end_time, "2026-07-11T00:00:01.000Z");

  const defaults = buildWebTraceRecord("web.http.client", {}, {
    startTime: "2026-07-11T00:00:00.000Z",
    endTime: "2026-07-11T00:00:01.000Z",
  });
  assert.equal("parent_span_id" in defaults, false);
  assert.match(defaults.trace_id, /^[0-9a-f]{32}$/);
  assert.match(defaults.span_id, /^[0-9a-f]{16}$/);
  assert.equal(defaults.kind, "internal");
  assert.equal(defaults.status, "unset");
  assert.equal(defaults.surface, "web");
});

test("attached HTTP trace is one live span per attempt and detaches after completion", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    const config = { method: "post", headers: {} as Record<string, unknown> };
    attachWebHttpClientTrace(config);
    const firstTraceparent = config.headers.traceparent;
    attachWebHttpClientTrace(config);
    assert.equal(config.headers.traceparent, firstTraceparent, "duplicate attach must keep the live attempt span");

    finishWebHttpClientTrace(config, { statusCode: 503 });
    finishWebHttpClientTrace(config, { statusCode: 200 });

    attachWebHttpClientTrace(config);
    const secondTraceparent = config.headers.traceparent;
    assert.notEqual(secondTraceparent, firstTraceparent, "a completed config reused for retry must get a new attempt span");
    finishWebHttpClientTrace(config, { statusCode: 200 });
    await flushAuthTraces();

    const records = webHttpRecords(requests);
    assert.equal(records.length, 2, "each attempt must complete exactly once");
    assert.deepEqual(records.map((record) => record.attrs.status_code), [503, 200]);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("shared web API client injects the real client-span traceparent and closes it on response", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];
  let injectedTraceparent: string | undefined;

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    await api.get("/agents", {
      adapter: async (config) => {
        injectedTraceparent = config.headers.traceparent as string | undefined;
        return {
          data: {},
          status: 200,
          statusText: "OK",
          headers: {},
          config,
        };
      },
    });
    await flushAuthTraces();

    const context = parseTraceparent(injectedTraceparent);
    assert.ok(context, "axios request must carry the real client span context");
    const body = requests[1]!.body as { records: Array<Record<string, any>> };
    const [record] = body.records;
    assert.equal(record.trace_id, context.traceId);
    assert.equal(record.span_id, context.spanId);
    assert.equal(record.status, "ok");
    assert.equal(record.attrs.status_bucket, "2xx");
    assert.equal(record.attrs.status_code, 200);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("shared web API client closes a network-error attempt and preserves the original rejection", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];
  let thrown: AxiosError | undefined;

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    await assert.rejects(
      api.get("/agents", {
        adapter: async (config) => {
          thrown = axiosError(config);
          throw thrown;
        },
      }),
      (error) => error === thrown,
    );
    await flushAuthTraces();

    const [record] = webHttpRecords(requests);
    assert.equal(record.status, "error");
    assert.equal(record.attrs.outcome, "error");
    assert.equal(record.attrs.status_bucket, "network_error");
    assert.equal("status_code" in record.attrs, false);
    assert.equal(record.attrs.error_code, "ERR_NETWORK");
    assert.equal(record.attrs["http.route"], "/api/agents");
    assert.equal(JSON.stringify(record).includes("network failed"), false, "the error message never reaches the span");
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("shared web API client closes a cancelled attempt without converting the cancellation", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];
  let thrown: CanceledError | undefined;

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    await assert.rejects(
      api.get("/agents", {
        adapter: async (config) => {
          thrown = new CanceledError("cancelled", config);
          throw thrown;
        },
      }),
      (error) => error === thrown && axios.isCancel(error),
    );
    await flushAuthTraces();

    const [record] = webHttpRecords(requests);
    assert.equal(record.status, "cancelled");
    assert.equal(record.attrs.outcome, "cancelled");
    assert.equal(record.attrs.status_bucket, "network_error");
    assert.equal(record.attrs.error_code, "ERR_CANCELED");
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("a request with no HTTP response maps its failure to a closed error_code; the message is never read", () => {
  const config = { headers: {} } as InternalAxiosRequestConfig;
  const cases: Array<[unknown, string]> = [
    [new AxiosError("Network Error", "ERR_NETWORK", config), "ERR_NETWORK"],
    [new AxiosError("timeout of 10000ms exceeded", "ECONNABORTED", config), "ECONNABORTED"],
    [new AxiosError("timeout", "ETIMEDOUT", config), "ETIMEDOUT"],
    [new CanceledError("cancelled", config), "ERR_CANCELED"],
    [new AxiosError("Maximum redirects", "ERR_FR_TOO_MANY_REDIRECTS", config), "ERR_FR_TOO_MANY_REDIRECTS"],
    [new AxiosError("Invalid URL", "ERR_INVALID_URL", config), "ERR_INVALID_URL"],
    // Codes outside the closed set, and anything that carries its own text as a code.
    [new AxiosError("bad option", "ERR_BAD_OPTION", config), "other"],
    [Object.assign(new Error("x"), { code: "ECONNRESET /api/channels/c-123" }), "other"],
    // What fetch throws (the keepalive Action Card path).
    [new TypeError("Failed to fetch"), "ERR_NETWORK"],
    [new DOMException("The operation was aborted.", "AbortError"), "ERR_CANCELED"],
    [new DOMException("signal timed out", "TimeoutError"), "ETIMEDOUT"],
    [new Error("boom"), "other"],
    ["ERR_NETWORK", "other"],
    [null, "other"],
  ];
  for (const [failure, code] of cases) assert.equal(webHttpNetworkErrorCode(failure), code, String(failure));
});

test("error_code is only on a request that got no response, and only when the failure is known", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const requests: Array<{ body: unknown }> = [];

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });

    const config = { headers: {} } as InternalAxiosRequestConfig;
    startWebHttpClientSpan("post", "/actions/m-1/execute").end({ failure: new TypeError("Failed to fetch") });
    startWebHttpClientSpan("get", "/agents").end({ statusCode: 503, failure: axiosError(config, 503) });
    startWebHttpClientSpan("get", "/agents").end({});
    await flushAuthTraces();

    const [noResponse, withResponse, unknownFailure] = webHttpRecords(requests);
    assert.equal(noResponse!.attrs.error_code, "ERR_NETWORK");
    assert.equal(noResponse!.attrs["http.route"], "/api/actions/:id/execute");
    assert.equal("error_code" in withResponse!.attrs, false);
    assert.equal(withResponse!.attrs.status_code, 503);
    assert.equal("error_code" in unknownFailure!.attrs, false);
  } finally {
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("401 refresh retry creates two distinct attempt spans and completes each once", async () => {
  __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
  setTraceTestIdentity();
  const storage = stubLocalStorage({
    slock_access_token: "old-access",
    slock_refresh_token: "old-refresh",
  });
  const requests: Array<{ body: unknown }> = [];
  const traceparents: string[] = [];
  const refreshTraceparents: string[] = [];
  const originalAdapter = axios.defaults.adapter;
  let attempts = 0;
  let refreshCalls = 0;

  try {
    setAuthTraceFetchForTest(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.endsWith("/scope-attestation")
        ? jsonResponse({ attestation: "att" })
        : jsonResponse({ ok: true });
    });
    axios.defaults.adapter = async (config) => {
      refreshCalls += 1;
      assert.equal(config.url, "/api/auth/refresh");
      refreshTraceparents.push(String(config.headers.traceparent));
      return {
        data: { accessToken: "new-access", refreshToken: "new-refresh" },
        status: 200,
        statusText: "OK",
        headers: {},
        config,
      };
    };

    const response = await api.get("/agents", {
      adapter: async (config) => {
        attempts += 1;
        traceparents.push(String(config.headers.traceparent));
        if (attempts === 1) throw axiosError(config, 401);
        assert.equal(config.headers.Authorization, "Bearer new-access");
        return {
          data: { ok: true },
          status: 200,
          statusText: "OK",
          headers: {},
          config,
        };
      },
    });
    await flushAuthTraces();

    assert.deepEqual(response.data, { ok: true });
    assert.equal(attempts, 2);
    assert.equal(refreshCalls, 1);
    assert.equal(traceparents.length, 2);
    assert.equal(refreshTraceparents.length, 1);
    assert.notEqual(traceparents[0], traceparents[1]);
    assert.ok(parseTraceparent(traceparents[0]));
    assert.ok(parseTraceparent(traceparents[1]));
    assert.ok(parseTraceparent(refreshTraceparents[0]));
    const records = webHttpRecords(requests);
    assert.equal(records.length, 3, "401, POST /auth/refresh, and retry must each end exactly one client span");
    assert.deepEqual(records.map((record) => record.attrs["http.route"]), ["/api/agents", "/api/auth/refresh", "/api/agents"]);
    assert.deepEqual(records.map((record) => record.attrs.status_code), [401, 200, 200]);
    assert.deepEqual(records.map((record) => record.status), ["error", "ok", "ok"]);
    assert.deepEqual(records.map((record) => record.attrs.outcome), ["error", "success", "success"]);
    assert.deepEqual(records.map((record) => record.attrs.status_bucket), ["4xx", "2xx", "2xx"]);
    assert.deepEqual(
      records.map((record) => record.trace_id),
      [traceparents[0], refreshTraceparents[0], traceparents[1]].map((value) => parseTraceparent(value)!.traceId),
    );
  } finally {
    axios.defaults.adapter = originalAdapter;
    storage.restore();
    setAuthTraceFetchForTest(null);
    setAuthTraceServerIdGetter(() => undefined);
    __resetAuthTraceForTest();
  }
});

test("shared web API client preserves errors that have no Axios request config", async () => {
  const storage = stubLocalStorage({ slock_access_token: "token" });
  const original = Object.assign(new Error("adapter exploded before config was attached"), {
    config: null,
    response: { status: 401 },
  });

  try {
    await assert.rejects(
      api.get("/agents", {
        adapter: async () => {
          throw original;
        },
      }),
      (error) => error === original,
    );
  } finally {
    storage.restore();
  }
});

test("shared web API client still sends when tracing context generation fails", async () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const storage = stubLocalStorage({ slock_access_token: "token" });
  let adapterCalled = false;
  let injectedTraceparent: unknown;

  try {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
    const response = await api.get("/agents", {
      adapter: async (config) => {
        adapterCalled = true;
        injectedTraceparent = config.headers.traceparent;
        return {
          data: { ok: true },
          status: 200,
          statusText: "OK",
          headers: {},
          config,
        };
      },
    });

    assert.equal(adapterCalled, true);
    assert.deepEqual(response.data, { ok: true });
    assert.equal(injectedTraceparent, undefined);
  } finally {
    storage.restore();
    if (originalCrypto) Object.defineProperty(globalThis, "crypto", originalCrypto);
    else Reflect.deleteProperty(globalThis, "crypto");
  }
});

test("the polled reads' HTTP spans carry tab.visibility from the page's state at send time; other requests do not", () => {
  const spans: CompletedTraceSpan[] = [];
  __setWebHttpClientTraceSinkForTest({ record: (span) => void spans.push(span) });
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(globalThis, "document", { configurable: true, value: { get visibilityState() { return visibility; } } });
  const send = (url: string) => {
    const config = { method: "get", url, headers: {} as Record<string, unknown> };
    attachWebHttpClientTrace(config);
    // The page hides while the request is out: the span keeps the state at send.
    const atSend = visibility;
    visibility = "visible";
    finishWebHttpClientTrace(config, { statusCode: 200 });
    visibility = atSend;
  };
  try {
    send("/integrations/permission-updates");
    send("/messages/sync?since_seq=5&limit=200&channel_id=c-1");
    visibility = "hidden";
    send("/channels/joint-invites");
    send("/servers/server-1/seat-join-blocks");
    send("/channels");
    assert.deepEqual(spans.map((span) => span.attrs?.["tab.visibility"]), ["visible", "visible", "hidden", "hidden", undefined]);
    assert.equal(spans.every((span) => span.name === "web.http.client"), true);
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
    __setWebHttpClientTraceSinkForTest(null);
  }
});

test("a boot read Raft Desktop's main sent on says so, with main's numbers from its header, and no Resource Timing segments", () => {
  const spans: CompletedTraceSpan[] = [];
  __setWebHttpClientTraceSinkForTest({ record: (span) => void spans.push(span) });
  const traceparent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
  const adopt = (via: "desktop_main" | "direct" | undefined, header: string | undefined) => {
    const config = { method: "get", url: "/auth/me", headers: {} as Record<string, unknown> };
    attachWebHttpClientTrace(config);
    continueWebHttpClientTrace(config, traceparent, Date.now() - 50, via);
    finishWebHttpClientTrace(config, { statusCode: 200, responseHeaders: header === undefined ? {} : { "x-raft-boot-proxy": header } });
  };
  try {
    adopt("desktop_main", "upstream_ms=231;warm=settled");
    adopt("desktop_main", "upstream_ms=abc;warm=settled");
    adopt(undefined, "upstream_ms=231;warm=settled");
    // Proxy on, sent by the boot script itself: marked, never reads main's header.
    adopt("direct", "upstream_ms=231;warm=settled");
    // Proxy on, main's answer not taken: the network request's own span says so.
    const fallback = { method: "get", url: "/auth/me", headers: {} as Record<string, unknown> };
    attachWebHttpClientTrace(fallback);
    markWebHttpBootVia(fallback, "direct_fallback");
    finishWebHttpClientTrace(fallback, { statusCode: 200, responseHeaders: { "x-raft-boot-proxy": "upstream_ms=231;warm=settled" } });
    const attrs = spans.map((span) => span.attrs ?? {});
    assert.equal(attrs[0]!.boot_via, "desktop_main");
    assert.equal(attrs[0]!.proxy_upstream_ms, 231);
    assert.equal(attrs[0]!.proxy_warm, "settled");
    assert.equal(attrs[0]!.connect_ms, undefined, "no segments: app:// has no Resource Timing entry");
    // A malformed header adds nothing; a direct read neither marks nor reads it.
    assert.equal(attrs[1]!.boot_via, "desktop_main");
    assert.equal(attrs[1]!.proxy_upstream_ms, undefined);
    assert.equal(attrs[2]!.boot_via, undefined);
    assert.equal(attrs[2]!.proxy_upstream_ms, undefined);
    assert.equal(attrs[3]!.boot_via, "direct");
    assert.equal(attrs[3]!.proxy_upstream_ms, undefined);
    assert.equal(attrs[4]!.boot_via, "direct_fallback");
    assert.equal(attrs[4]!.proxy_upstream_ms, undefined);
  } finally {
    __setWebHttpClientTraceSinkForTest(null);
  }
});
