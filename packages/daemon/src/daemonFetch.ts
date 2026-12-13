import { fetch as undiciFetch, Headers as UndiciHeaders, type Dispatcher } from "undici";
import { providerRequestFetch, type ProviderRequestObserver } from "./providerRequestFetch";
import {
  buildDirectFetchDispatcher,
  buildFetchDispatcher,
  buildIsolatedFetchDispatcher,
  evictFetchDispatcher,
  evictIsolatedFetchDispatcher,
  validateProviderProxyEnv,
} from "./proxy";

export type DaemonFetchInput = RequestInfo | URL;
export type DaemonRequestInit = RequestInit & { duplex?: "half" };
export type ProxyAwareRequestInit = DaemonRequestInit & { dispatcher?: Dispatcher };
export type DaemonFetchOptions = {
  isolationKey?: string;
  /**
   * Optional wait-for-headers override for an isolated lane. Connection and
   * tunnel establishment retain the daemon's ordinary short timeout.
   */
  headersTimeoutMs?: number;
  /** Optional body-idle timeout override for an isolated lane. */
  bodyTimeoutMs?: number;
};

type DaemonFetchFn = (
  input: Parameters<typeof undiciFetch>[0],
  init?: Parameters<typeof undiciFetch>[1],
) => ReturnType<typeof undiciFetch>;

// The transport daemonFetch falls back to when no per-test mock is installed.
// Production never changes it; the daemon test setup replaces it with a guard
// so a request no test mocked fails that test instead of leaving the process.
let daemonFetchBaseline: DaemonFetchFn = undiciFetch;
let daemonFetchImpl: DaemonFetchFn = daemonFetchBaseline;

/** Test-only: intercept daemon outbound fetch without using globalThis.fetch. */
export function setDaemonFetchImplForTests(fn: DaemonFetchFn | undefined): void {
  daemonFetchImpl = fn ?? daemonFetchBaseline;
}

/**
 * Test-only: replace the transport used when no per-test mock is installed.
 * `setDaemonFetchImplForTests(undefined)` and the restore returned by
 * `installDaemonFetchMockForTests` return to this baseline, so a guard set here
 * survives every test's own mock/restore cycle.
 */
export function setDaemonFetchBaselineForTests(fn: DaemonFetchFn | undefined): void {
  const previousBaseline = daemonFetchBaseline;
  daemonFetchBaseline = fn ?? undiciFetch;
  if (daemonFetchImpl === previousBaseline) daemonFetchImpl = daemonFetchBaseline;
}

/** Test-only: mock both globalThis.fetch and daemonFetch's injectable impl. */
export function installDaemonFetchMockForTests(fn: typeof fetch): () => void {
  const previousGlobal = globalThis.fetch;
  const previousImpl = daemonFetchImpl;
  globalThis.fetch = fn;
  daemonFetchImpl = fn as never;
  return () => {
    globalThis.fetch = previousGlobal;
    daemonFetchImpl = previousImpl;
  };
}

const PROVIDER_PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "SLOCK_DAEMON_FETCH_PRE_RESPONSE_TIMEOUT_MS",
] as const;

export type ProviderHttpClient = {
  fetch: typeof globalThis.fetch;
  forProvider?(provider: string): typeof globalThis.fetch;
  dispose(): void;
};

function daemonFetchTargetUrl(input: DaemonFetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function isRequest(input: DaemonFetchInput): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function toNativeHeaders(headers: unknown): Headers | null {
  if (!headers || typeof headers !== "object") return null;
  if (typeof globalThis.Headers !== "function" || headers instanceof globalThis.Headers) return null;
  const candidate = headers as {
    get?: unknown;
    entries?: () => Iterable<unknown>;
    getSetCookie?: () => unknown;
  };
  const isHeadersLike = headers instanceof UndiciHeaders
    || (!Array.isArray(headers) && !(headers instanceof Map) && typeof candidate.get === "function" && typeof candidate.entries === "function");
  if (!isHeadersLike || typeof candidate.entries !== "function") return null;
  const native = new globalThis.Headers();
  const rawSetCookies = typeof candidate.getSetCookie === "function" ? candidate.getSetCookie() : [];
  const setCookies = Array.isArray(rawSetCookies)
    ? rawSetCookies.filter((cookie): cookie is string => typeof cookie === "string")
    : [];
  for (const entry of candidate.entries()) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") continue;
    const [key, value] = entry;
    if (key.toLowerCase() === "set-cookie" && setCookies.length > 0) continue;
    try {
      native.append(key, value);
    } catch {
      // Skip malformed wire headers that undici accepted on the socket but Fetch Headers rejects.
    }
  }
  for (const cookie of setCookies) {
    try {
      native.append("set-cookie", cookie);
    } catch {
      // Skip malformed Set-Cookie header.
    }
  }
  return native;
}

/**
 * npm `undici`'s `fetch` returns an `undici.Response` whose `.headers` is an
 * `undici.Headers`, not `globalThis.Headers`. Downstream SDKs (`@earendil-works/pi-ai`
 * `retryProviderRequest`) check `error.headers instanceof Headers`; a cross-realm
 * `undici.Headers` fails that check, silently disabling both `onErrorResponse`
 * (`http_responses_seen=0`) and 408/409/429/5xx provider retries. Swap only
 * `headers` (and re-apply on `clone()`) so body streaming, `url`, `redirected`,
 * and null-body status handling stay intact on the underlying response.
 */
function normalizeUndiciResponse<T>(response: T): T {
  if (!response || typeof response !== "object") return response;
  try {
    const target = response as { headers?: unknown; clone?: () => unknown };
    const nativeHeaders = toNativeHeaders(target.headers);
    if (!nativeHeaders) return response;
    Object.defineProperty(target, "headers", {
      value: nativeHeaders,
      enumerable: true,
      configurable: true,
    });
    if (typeof target.clone === "function") {
      const originalClone = target.clone.bind(target);
      Object.defineProperty(target, "clone", {
        value: () => normalizeUndiciResponse(originalClone()),
        enumerable: false,
        configurable: true,
      });
    }
  } catch {
    // Non-extensible / non-configurable or non-standard mock Response in tests: leave untouched.
  }
  return response;
}

/** undici 7 cannot parse a Node 26 native Request ("Failed to parse URL from [object Request]"). */
function undiciFetchArgs(
  input: DaemonFetchInput,
  init: ProxyAwareRequestInit,
): [string, ProxyAwareRequestInit] {
  if (!isRequest(input)) {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : String(input);
    return [url, init];
  }
  const { dispatcher, ...requestInit } = init;
  const spec = new Request(input, requestInit as RequestInit);
  const body = spec.body;
  const merged: ProxyAwareRequestInit = {
    method: spec.method,
    headers: spec.headers,
    body: body ?? undefined,
    signal: spec.signal,
    redirect: spec.redirect,
    integrity: spec.integrity,
    keepalive: spec.keepalive,
    referrer: spec.referrer,
    dispatcher,
    duplex: requestInit.duplex,
  };
  if (body && typeof ReadableStream !== "undefined" && body instanceof ReadableStream && !merged.duplex) {
    merged.duplex = "half";
  }
  return [spec.url, merged];
}

function snapshotProviderProxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const snapshot: NodeJS.ProcessEnv = {};
  for (const key of PROVIDER_PROXY_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) snapshot[key] = value;
  }
  return snapshot;
}

// Centralize daemon outbound HTTP so every server/worker path honors the same
// HTTPS_PROXY / HTTP_PROXY / NO_PROXY rules as the WebSocket connection.
export function withDaemonFetchProxy(
  input: DaemonFetchInput,
  init: DaemonRequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
): ProxyAwareRequestInit {
  const dispatcher = buildFetchDispatcher(daemonFetchTargetUrl(input), env) ?? buildDirectFetchDispatcher();
  return { ...init, dispatcher };
}

export async function daemonFetch(
  input: DaemonFetchInput,
  init?: DaemonRequestInit,
  env: NodeJS.ProcessEnv = process.env,
  options: DaemonFetchOptions = {},
): Promise<Response> {
  const targetUrl = daemonFetchTargetUrl(input);
  const fetchInit = options.isolationKey
    ? {
        ...init,
        dispatcher: buildIsolatedFetchDispatcher(
          targetUrl,
          options.isolationKey,
          env,
          options.headersTimeoutMs,
          options.bodyTimeoutMs,
        ),
      }
    : withDaemonFetchProxy(input, init, env);
  let rawResponse: Awaited<ReturnType<DaemonFetchFn>>;
  try {
    // A resolved Response (ANY status, including 4xx/5xx) means the dispatcher
    // worked at the transport layer — keep it cached.
    // Node 26 ships undici 8 on globalThis.fetch. Mixing that fetch with this
    // package's undici 7 dispatcher drops Content-Encoding and leaves gzip
    // bytes (Maria empty/INVALID_JSON). Always call the same undici as the
    // dispatcher.
    const [url, undiciInit] = undiciFetchArgs(input, fetchInit);
    rawResponse = await daemonFetchImpl(
      url,
      undiciInit as Parameters<typeof undiciFetch>[1],
    );
  } catch (err) {
    // `fetch` rejected → transport / pre-response failure (no Response produced):
    // connect/tunnel/TLS reset, headers timeout, socket close. Evict the cached
    // dispatcher so the next request rebuilds a fresh pool instead of reusing
    // a possibly-poisoned one. This branch is ONLY reachable when no Response
    // was obtained; isolated lanes evict only their own pool. A caller's own
    // abort says nothing about the pool, so it keeps it.
    if (init?.signal?.aborted) throw err;
    if (options.isolationKey) {
      evictIsolatedFetchDispatcher(
        targetUrl,
        options.isolationKey,
        env,
        options.headersTimeoutMs,
        options.bodyTimeoutMs,
      );
    } else {
      evictFetchDispatcher(targetUrl, env);
    }
    throw err;
  }
  return normalizeUndiciResponse(rawResponse) as unknown as Response;
}

/**
 * How long a model request may wait for the provider's response headers.
 * Not the daemon's 30s pre-response default (proxy.ts), which bounds the
 * daemon's own calls to the Server: a slow model with a large context can
 * take longer than that to start answering, and the provider adapters carry
 * their own, longer request timeouts (Mistral's is 60s). 10 minutes matches
 * the provider SDKs' default request timeout, so this only catches a request
 * nothing else would end. Connecting and the proxy tunnel keep the 30s bound.
 */
export const PROVIDER_HEADERS_TIMEOUT_MS = 10 * 60_000;

/**
 * Build a fetch implementation owned by one provider session. Its proxy route
 * is snapshotted at session creation, it never mutates undici's process-global
 * dispatcher, and dispose releases every target pool opened by this session.
 */
export function createProviderHttpClient(
  env: NodeJS.ProcessEnv,
  isolationKey: string,
  requestOptions?: { provider: string; observe?: ProviderRequestObserver },
): ProviderHttpClient {
  const proxyEnv = snapshotProviderProxyEnv(env);
  validateProviderProxyEnv(proxyEnv);
  const targetUrls = new Set<string>();
  let disposed = false;

  const makeProviderFetch = (provider = requestOptions?.provider ?? "custom") => (async (input: DaemonFetchInput, init?: RequestInit) => {
    if (disposed) throw new Error("Pi provider HTTP client is disposed");
    const targetUrl = daemonFetchTargetUrl(input);
    targetUrls.add(targetUrl);
    const transport = (requestInput: DaemonFetchInput, requestInit?: RequestInit) => daemonFetch(requestInput, requestInit as DaemonRequestInit | undefined, proxyEnv, {
      isolationKey,
      // Provider responses can be long-lived streams. Pi owns request and idle
      // cancellation; undici must not impose its default body-idle deadline.
      bodyTimeoutMs: 0,
      headersTimeoutMs: PROVIDER_HEADERS_TIMEOUT_MS,
    });
    return requestOptions
      ? providerRequestFetch(transport, input, init, { ...requestOptions, provider })
      : transport(input, init);
  }) as typeof globalThis.fetch;

  return {
    fetch: makeProviderFetch(),
    forProvider: makeProviderFetch,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const targetUrl of targetUrls) {
        evictIsolatedFetchDispatcher(targetUrl, isolationKey, proxyEnv, PROVIDER_HEADERS_TIMEOUT_MS, 0);
      }
      targetUrls.clear();
    },
  };
}
