/**
 * Where a daemon request to the Server failed before any HTTP response: the
 * host, the network layer it stopped at and the runtime's error code.
 *
 * `fetch` rejects every such failure as `TypeError: fetch failed`; the cause
 * (ENOTFOUND, ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT, a certificate error, a
 * refused proxy CONNECT) sits on `err.cause`. This reads it, the way the CLI's
 * `networkFailureOf` (packages/cli/src/proxy.ts, #18893) does for attachment
 * downloads; the daemon cannot import the CLI, so it has its own.
 *
 * Only the hostname is kept: never the path, the query or a credential.
 */

export type FetchNetworkFailureLayer = "dns" | "tcp" | "tls" | "proxy" | "timeout" | "other";

export interface FetchNetworkFailure {
  /** The target's hostname only. */
  host: string;
  layer: FetchNetworkFailureLayer;
  /** The errno / undici / TLS code from the cause chain (upper case, [A-Z0-9_] only), when there is one. */
  code?: string;
  /** The request was sent through an HTTP(S) proxy from the environment. */
  viaProxy: boolean;
}

const ERROR_CHAIN_MAX_DEPTH = 8;
const SAFE_CODE = /^[A-Z0-9_]{2,64}$/;

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "EAI_NODATA"]);
const TLS_CODES = new Set(["EPROTO", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "HOSTNAME_MISMATCH"]);
const TCP_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current = error;
  while (chain.length < ERROR_CHAIN_MAX_DEPTH) {
    chain.push(current);
    if (typeof current !== "object" || current === null || seen.has(current) || !("cause" in current)) break;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function chainCode(chain: unknown[]): string | undefined {
  for (const item of chain) {
    if (typeof item !== "object" || item === null) continue;
    const code = (item as { code?: unknown }).code;
    if (typeof code !== "string" || code.length === 0) continue;
    const upper = code.toUpperCase();
    // A code lands in an error sentence and a trace attribute: a bounded token or nothing.
    return SAFE_CODE.test(upper) ? upper : undefined;
  }
  return undefined;
}

function chainText(chain: unknown[]): string {
  return chain
    .map((item) => item instanceof Error ? `${item.name} ${item.message}` : typeof item === "string" ? item : "")
    .join(" ")
    .slice(0, 2_048)
    .toLowerCase();
}

function isNameLookup(chain: unknown[]): boolean {
  return chain.some((item) =>
    typeof item === "object" && item !== null && (item as { syscall?: unknown }).syscall === "getaddrinfo");
}

function isTimeoutName(chain: unknown[]): boolean {
  return chain.some((item) => item instanceof Error && item.name === "TimeoutError");
}

function layerOf(code: string, text: string, chain: unknown[]): FetchNetworkFailureLayer {
  // undici's own proxy errors first: UND_ERR_PRX_TLS is the TLS to the proxy, not to the Server.
  if (code.startsWith("UND_ERR_PRX") || code.includes("PROXY")) return "proxy";
  // Before the proxy text check: a lookup message names the host, and a
  // host such as `proxy.corp.example` must not read as a proxy failure.
  if (DNS_CODES.has(code) || isNameLookup(chain)) return "dns";
  if (code === "ETIMEDOUT" || code.includes("TIMEOUT") || isTimeoutName(chain) || /\b(?:timed? ?out|timeout)\b/.test(text)) {
    return "timeout";
  }
  if (
    TLS_CODES.has(code)
    || code.includes("CERT")
    || code.includes("TLS")
    || code.includes("SSL")
    || /\b(?:tls|ssl|certificate)\b/.test(text)
  ) return "tls";
  // undici's refused CONNECT: "Proxy response (407) !== 200 when HTTP Tunneling".
  if (/\bproxy\b/.test(text)) return "proxy";
  if (TCP_CODES.has(code) || code.startsWith("UND_ERR_CONNECT") || /\b(?:socket|connect|connection)\b/.test(text)) return "tcp";
  return "other";
}

function hostnameOf(url: string | URL): string {
  try {
    return new URL(url).hostname || "unknown-host";
  } catch {
    return "unknown-host";
  }
}

/** Classify a pre-response failure of a request to `url`. `viaProxy`: the request went through an env proxy. */
export function fetchNetworkFailureOf(url: string | URL, error: unknown, viaProxy: boolean): FetchNetworkFailure {
  const chain = errorChain(error);
  const code = chainCode(chain);
  let layer = layerOf(code ?? "", chainText(chain), chain);
  // Through a proxy the daemon resolves and connects to the proxy only: a
  // lookup or connection failure is the proxy's, whatever host it names.
  if (viaProxy && (layer === "dns" || layer === "tcp")) layer = "proxy";
  return { host: hostnameOf(url), layer, ...(code ? { code } : {}), viaProxy };
}

const LAYER_LABEL: Record<FetchNetworkFailureLayer, string> = {
  dns: "DNS",
  tcp: "TCP",
  tls: "TLS",
  proxy: "proxy",
  timeout: "timeout",
  other: "network",
};

/** One clause for an error sentence: "TCP error at api.raft.build, ECONNREFUSED". */
export function describeFetchNetworkFailure(failure: FetchNetworkFailure): string {
  const parts = [`${LAYER_LABEL[failure.layer]} error at ${failure.host}`];
  if (failure.code) parts.push(failure.code);
  if (failure.viaProxy && failure.layer !== "proxy") parts.push("via proxy");
  return parts.join(", ");
}

/** The attr names fetchNetworkFailureTraceAttrs writes, for an event's trace attr contract. */
export const FETCH_NETWORK_FAILURE_TRACE_ATTRS = ["network_layer", "network_host", "network_code", "network_via_proxy"] as const;

/** The trace attrs for a pre-response failure (host only, never the URL). */
export function fetchNetworkFailureTraceAttrs(failure: FetchNetworkFailure | undefined): Record<string, string | boolean> {
  if (!failure) return {};
  return {
    network_layer: failure.layer,
    network_host: failure.host,
    ...(failure.code ? { network_code: failure.code } : {}),
    network_via_proxy: failure.viaProxy,
  };
}

/** A value that looks like a FetchNetworkFailure (a carrier another module built). */
export function isFetchNetworkFailure(value: unknown): value is FetchNetworkFailure {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<FetchNetworkFailure>;
  return typeof candidate.host === "string"
    && typeof candidate.layer === "string"
    && Object.hasOwn(LAYER_LABEL, candidate.layer)
    && typeof candidate.viaProxy === "boolean"
    && (candidate.code === undefined || typeof candidate.code === "string");
}
