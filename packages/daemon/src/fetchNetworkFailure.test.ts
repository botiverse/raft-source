import assert from "node:assert/strict";
import {
  describeFetchNetworkFailure,
  fetchNetworkFailureOf,
  fetchNetworkFailureTraceAttrs,
  isFetchNetworkFailure,
} from "./fetchNetworkFailure";

const MINT_URL = "https://api.raft.build/internal/computer/runners/agent-1/credentials?token=secret-poison";

/** `fetch`'s rejection: a TypeError "fetch failed" carrying the real cause. */
function fetchFailed(cause?: unknown): TypeError {
  return cause === undefined ? new TypeError("fetch failed") : new TypeError("fetch failed", { cause });
}

function causeError(message: string, fields: Record<string, unknown>, name?: string): Error {
  const error = Object.assign(new Error(message), fields);
  if (name) error.name = name;
  return error;
}

test("fetchNetworkFailureOf names the layer and code of each pre-response failure (direct)", () => {
  const cases: Array<{ label: string; cause: unknown; layer: string; code?: string }> = [
    {
      label: "dns ENOTFOUND",
      cause: causeError("getaddrinfo ENOTFOUND api.raft.build", { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "api.raft.build" }),
      layer: "dns",
      code: "ENOTFOUND",
    },
    {
      label: "dns with an unusual resolver code",
      cause: causeError("getaddrinfo EBUSY api.raft.build", { code: "EBUSY", syscall: "getaddrinfo" }),
      layer: "dns",
      code: "EBUSY",
    },
    {
      label: "dns of a host whose name says proxy",
      cause: causeError("getaddrinfo ENOTFOUND proxy.corp.example", { code: "ENOTFOUND", syscall: "getaddrinfo" }),
      layer: "dns",
      code: "ENOTFOUND",
    },
    {
      label: "tcp ECONNREFUSED",
      cause: causeError("connect ECONNREFUSED 203.0.113.7:443", { code: "ECONNREFUSED", syscall: "connect" }),
      layer: "tcp",
      code: "ECONNREFUSED",
    },
    {
      label: "tcp ECONNREFUSED from happy eyeballs",
      cause: Object.assign(new AggregateError([new Error("connect ECONNREFUSED ::1:443")], ""), { code: "ECONNREFUSED" }),
      layer: "tcp",
      code: "ECONNREFUSED",
    },
    {
      label: "tcp ECONNRESET",
      cause: causeError("read ECONNRESET", { code: "ECONNRESET", syscall: "read" }),
      layer: "tcp",
      code: "ECONNRESET",
    },
    {
      label: "tcp undici socket",
      cause: causeError("other side closed", { code: "UND_ERR_SOCKET" }, "SocketError"),
      layer: "tcp",
      code: "UND_ERR_SOCKET",
    },
    {
      label: "timeout while connecting",
      cause: causeError("Connect Timeout Error (attempted address: api.raft.build:443, timeout: 10000ms)", { code: "UND_ERR_CONNECT_TIMEOUT" }, "ConnectTimeoutError"),
      layer: "timeout",
      code: "UND_ERR_CONNECT_TIMEOUT",
    },
    {
      label: "timeout waiting for headers",
      cause: causeError("Headers Timeout Error", { code: "UND_ERR_HEADERS_TIMEOUT" }, "HeadersTimeoutError"),
      layer: "timeout",
      code: "UND_ERR_HEADERS_TIMEOUT",
    },
    {
      label: "timeout ETIMEDOUT",
      cause: causeError("connect ETIMEDOUT 203.0.113.7:443", { code: "ETIMEDOUT", syscall: "connect" }),
      layer: "timeout",
      code: "ETIMEDOUT",
    },
    {
      label: "tls unverifiable chain (a TLS-inspecting middlebox)",
      cause: causeError("unable to verify the first certificate", { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }),
      layer: "tls",
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    },
    {
      label: "tls self-signed in chain",
      cause: causeError("self-signed certificate in certificate chain", { code: "SELF_SIGNED_CERT_IN_CHAIN" }),
      layer: "tls",
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    },
    {
      label: "tls expired",
      cause: causeError("certificate has expired", { code: "CERT_HAS_EXPIRED" }),
      layer: "tls",
      code: "CERT_HAS_EXPIRED",
    },
    {
      label: "tls wrong version",
      cause: causeError("ssl3_get_record:wrong version number", { code: "ERR_SSL_WRONG_VERSION_NUMBER" }),
      layer: "tls",
      code: "ERR_SSL_WRONG_VERSION_NUMBER",
    },
    {
      label: "no cause at all",
      cause: undefined,
      layer: "other",
    },
  ];

  for (const specimen of cases) {
    const failure = fetchNetworkFailureOf(MINT_URL, fetchFailed(specimen.cause), false);
    assert.equal(failure.layer, specimen.layer, specimen.label);
    assert.equal(failure.code, specimen.code, specimen.label);
    assert.equal(failure.host, "api.raft.build", specimen.label);
    assert.equal(failure.viaProxy, false, specimen.label);
  }
});

test("fetchNetworkFailureOf: through a proxy, a refused CONNECT or a failed lookup/connection is the proxy's", () => {
  const refusedConnect = fetchNetworkFailureOf(
    MINT_URL,
    fetchFailed(causeError("Proxy response (407) !== 200 when HTTP Tunneling", { code: "UND_ERR_ABORTED" }, "AbortError")),
    true,
  );
  assert.deepEqual(refusedConnect, { host: "api.raft.build", layer: "proxy", code: "UND_ERR_ABORTED", viaProxy: true });

  const proxyTls = fetchNetworkFailureOf(MINT_URL, fetchFailed(causeError("Secure Proxy Connection failed", { code: "UND_ERR_PRX_TLS" })), true);
  assert.equal(proxyTls.layer, "proxy", "the TLS to the proxy is the proxy's, not the Server's");

  const proxyRefused = fetchNetworkFailureOf(MINT_URL, fetchFailed(causeError("connect ECONNREFUSED 10.0.0.1:3128", { code: "ECONNREFUSED" })), true);
  assert.deepEqual(proxyRefused, { host: "api.raft.build", layer: "proxy", code: "ECONNREFUSED", viaProxy: true });

  const proxyLookup = fetchNetworkFailureOf(
    MINT_URL,
    fetchFailed(causeError("getaddrinfo ENOTFOUND proxy.corp.example", { code: "ENOTFOUND", syscall: "getaddrinfo" })),
    true,
  );
  assert.equal(proxyLookup.layer, "proxy");

  // End-to-end TLS through the tunnel is still the Server's certificate.
  const tunnelTls = fetchNetworkFailureOf(MINT_URL, fetchFailed(causeError("unable to verify the first certificate", { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" })), true);
  assert.equal(tunnelTls.layer, "tls");
});

test("describeFetchNetworkFailure and the trace attrs carry the host only, never the path, query or a credential", () => {
  const failure = fetchNetworkFailureOf(
    "https://user:pass-poison@api.raft.build/internal/computer/runners/agent-1/credentials?token=secret-poison",
    fetchFailed(causeError("connect ECONNREFUSED 203.0.113.7:443", { code: "ECONNREFUSED" })),
    false,
  );
  assert.equal(describeFetchNetworkFailure(failure), "TCP error at api.raft.build, ECONNREFUSED");
  assert.deepEqual(fetchNetworkFailureTraceAttrs(failure), {
    network_layer: "tcp",
    network_host: "api.raft.build",
    network_code: "ECONNREFUSED",
    network_via_proxy: false,
  });
  const serialized = JSON.stringify([failure, describeFetchNetworkFailure(failure), fetchNetworkFailureTraceAttrs(failure)]);
  assert.doesNotMatch(serialized, /secret-poison|pass-poison|internal\/computer|agent-1/);

  assert.equal(
    describeFetchNetworkFailure({ host: "api.raft.build", layer: "timeout", code: "UND_ERR_CONNECT_TIMEOUT", viaProxy: true }),
    "timeout error at api.raft.build, UND_ERR_CONNECT_TIMEOUT, via proxy",
  );
  assert.equal(describeFetchNetworkFailure({ host: "api.raft.build", layer: "other", viaProxy: false }), "network error at api.raft.build");
  assert.deepEqual(fetchNetworkFailureTraceAttrs(undefined), {});
});

test("fetchNetworkFailureOf keeps only a bounded code token", () => {
  const failure = fetchNetworkFailureOf(MINT_URL, fetchFailed(causeError("boom", { code: "weird code\nwith spaces" })), false);
  assert.equal(failure.code, undefined);
  assert.equal(fetchNetworkFailureOf(MINT_URL, fetchFailed(causeError("boom", { code: 42 })), false).code, undefined);
});

test("isFetchNetworkFailure accepts only the carrier's shape", () => {
  assert.equal(isFetchNetworkFailure({ host: "api.raft.build", layer: "dns", code: "ENOTFOUND", viaProxy: false }), true);
  assert.equal(isFetchNetworkFailure({ host: "api.raft.build", layer: "toString", viaProxy: false }), false);
  assert.equal(isFetchNetworkFailure({ host: "api.raft.build", layer: "dns" }), false);
  assert.equal(isFetchNetworkFailure(null), false);
});
