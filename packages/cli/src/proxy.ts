// Proxy support for CLI HTTP client.
// Ported from packages/daemon/src/proxy.ts — only the fetch dispatcher
// parts; WebSocket proxy is not needed in the CLI.

import type { LookupFunction } from "node:net";
import type { Dispatcher } from "undici";
import { shouldBypassProxy } from "@botiverse/raft-shared/src/noProxy";
import { replaceAgentLineBreaks } from "@botiverse/raft-shared/src/agentCliSurface";

// undici is loaded on first use, not at startup: a managed agent's `raft` call
// talks to the loopback agent proxy through Node's built-in fetch and never
// needs it, and loading it costs every call ~11 MiB and ~0.15 s of CPU.
let undiciModule: Promise<typeof import("undici")> | undefined;
function loadUndici(): Promise<typeof import("undici")> {
  return (undiciModule ??= import("undici"));
}

// Trust the OS certificate store (a TLS-re-signing proxy's CA installed
// system-wide) before the first direct HTTPS request, not at startup: a
// managed agent's ordinary `raft` call only talks plain http to the loopback
// agent proxy, and reading the store costs tens of ms. Requests that reach a
// TLS server from the CLI itself (an attachment's object-storage redirect,
// self-hosted/legacy modes, `raft agent login`, integrations) pass through
// buildFetchDispatcher or undiciFetch first.
let systemCaTrust: Promise<void> | undefined;
export function ensureSystemCaTrustFor(target: string | URL | Request): Promise<void> {
  if (!isHttpsTarget(target)) return Promise.resolve();
  return (systemCaTrust ??= import("@botiverse/raft-shared/src/systemTrust").then(
    ({ installSystemCaTrust }) => { installSystemCaTrust(); },
    () => undefined,
  ));
}

function isHttpsTarget(target: string | URL | Request): boolean {
  try {
    const href = typeof target === "string" ? target : target instanceof URL ? target.href : target.url;
    return new URL(href).protocol === "https:";
  } catch {
    return false;
  }
}

/** undici's `fetch`, loading undici on the first call. */
export const undiciFetch: typeof import("undici").fetch = async (...args) => {
  await ensureSystemCaTrustFor(args[0] as string | URL | Request);
  return (await loadUndici()).fetch(...args);
};

const fetchDispatcherCache = new Map<string, Dispatcher>();

export type FetchTransportCauseClass = "dns" | "connect" | "tls" | "timeout" | "proxy" | "unknown";

export interface FetchTransportDiagnostics {
  url: string;
  causeClass: FetchTransportCauseClass;
  causeCode?: string;
  proxyUsed: boolean;
}

type ProxyAwareRequestInit = RequestInit & { dispatcher?: Dispatcher; duplex?: "half" };

// Keep fetch and its dispatcher on the same undici version. Node 26's built-in
// fetch (undici 8) drops response headers when paired with an undici 7 ProxyAgent,
// leaving gzip compressed and hiding the service callback's Set-Cookie headers.
const packageFetch: typeof fetch = (input, init) => undiciFetch(
  input as Parameters<typeof undiciFetch>[0],
  init as Parameters<typeof undiciFetch>[1],
) as unknown as Promise<Response>;
let canonicalFetchImpl = packageFetch;

/** Test-only transport seam; does not replace the process-global fetch. */
export function setCanonicalFetchImplForTests(impl: typeof fetch): typeof fetch {
  const previous = canonicalFetchImpl;
  canonicalFetchImpl = impl;
  return previous;
}

// A native Request belongs to Node's fetch implementation, so undici cannot
// consume it directly. Apply overrides with the native constructor, then pass
// the URL and standard request fields across the implementation boundary.
function packageFetchArgs(input: string | URL | Request, init: ProxyAwareRequestInit): [string | URL, ProxyAwareRequestInit] {
  if (typeof input === "string" || input instanceof URL) return [input, init];
  const { dispatcher, ...requestInit } = init;
  const request = new Request(input, requestInit);
  return [request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    redirect: request.redirect,
    credentials: request.credentials,
    cache: request.cache,
    mode: request.mode,
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    integrity: request.integrity,
    keepalive: request.keepalive,
    ...(request.body ? { duplex: "half" as const } : {}),
    dispatcher,
  }];
}

export class CanonicalFetchTransportError extends Error {
  readonly diagnostics: FetchTransportDiagnostics;

  constructor(input: {
    url: string;
    cause: unknown;
    proxyUsed: boolean;
  }) {
    const diagnostics = classifyFetchTransportFailure(input);
    const causeSuffix = diagnostics.causeCode ? `/${diagnostics.causeCode}` : "";
    super(`fetch failed for ${diagnostics.url}: ${diagnostics.causeClass}${causeSuffix}`);
    this.name = "CanonicalFetchTransportError";
    this.cause = input.cause;
    this.diagnostics = diagnostics;
  }
}

function getProxyUrlForTarget(targetUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  const protocol = new URL(targetUrl).protocol;

  switch (protocol) {
    case "https:":
      return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
    case "http:":
      return env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
    default:
      return env.ALL_PROXY || env.all_proxy;
  }
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string" || input instanceof URL) return input.toString();
  return input.url;
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current = error;
  while (chain.length < 8) {
    chain.push(current);
    if (typeof current !== "object" || !current || seen.has(current) || !("cause" in current)) break;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function nestedErrorCode(error: unknown): string {
  for (const item of errorChain(error)) {
    if (typeof item !== "object" || !item || !("code" in item)) continue;
    const code = (item as { code?: unknown }).code;
    // An exception's `.code` is printed in error sentences: kept to one line here.
    if (typeof code === "string") return replaceAgentLineBreaks(code.toUpperCase().slice(0, 80), " ");
  }
  return "";
}

function nestedErrorMessage(error: unknown): string {
  return errorChain(error)
    .map((item) => item instanceof Error ? `${item.name} ${item.message}` : String(item ?? ""))
    .join(" ")
    .slice(0, 2_048)
    .toLowerCase();
}

/** Any failed name lookup is DNS, whatever code the resolver chose (some return EBUSY or EAI_FAIL, not ENOTFOUND). */
function isNameLookupFailure(error: unknown): boolean {
  return errorChain(error).some((item) =>
    typeof item === "object" && item !== null && (item as { syscall?: unknown }).syscall === "getaddrinfo");
}

function classifyFetchTransportFailure(input: {
  url: string;
  cause: unknown;
  proxyUsed: boolean;
}): FetchTransportDiagnostics {
  const code = nestedErrorCode(input.cause);
  const message = nestedErrorMessage(input.cause);
  let causeClass: FetchTransportCauseClass = "unknown";

  if (
    code === "ETIMEDOUT"
    || code.includes("TIMEOUT")
    || /\b(?:abort|timed? out|timeout)\b/.test(message)
  ) {
    causeClass = "timeout";
  } else if (
    code.includes("TLS")
    || code.includes("CERT")
    || code === "DEPTH_ZERO_SELF_SIGNED_CERT"
    || code === "SELF_SIGNED_CERT_IN_CHAIN"
    || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
    || /\b(?:tls|certificate|ssl)\b/.test(message)
  ) {
    causeClass = "tls";
  } else if (
    code === "ENOTFOUND"
    || code === "EAI_AGAIN"
    || isNameLookupFailure(input.cause)
    || /\bdns\b/.test(message)
  ) {
    // Before the proxy check: a lookup message names the host, and a host such
    // as `proxy-only.invalid` must not read as a proxy failure.
    causeClass = "dns";
  } else if (code.includes("PROXY") || /\bproxy\b/.test(message)) {
    causeClass = "proxy";
  } else if (
    code === "ECONNREFUSED"
    || code === "ECONNRESET"
    || code === "EHOSTUNREACH"
    || code === "ENETUNREACH"
    || code === "EPIPE"
    || code.startsWith("UND_ERR_CONNECT")
    || /\b(?:connect|connection|socket)\b/.test(message)
  ) {
    causeClass = input.proxyUsed ? "proxy" : "connect";
  }

  return {
    url: credentialFreeDiagnosticUrl(input.url),
    causeClass,
    causeCode: code || undefined,
    proxyUsed: input.proxyUsed,
  };
}

export function credentialFreeDiagnosticUrl(value: string | URL): string {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  url.hash = "";
  // Query values can carry one-time handoff codes. Keep the actual endpoint
  // and query keys while withholding values from agent-visible diagnostics.
  for (const key of Array.from(url.searchParams.keys())) {
    url.searchParams.set(key, "[redacted]");
  }
  return url.toString();
}

export async function buildFetchDispatcher(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Dispatcher | undefined> {
  await ensureSystemCaTrustFor(targetUrl);
  const proxyUrl = getProxyUrlForTarget(targetUrl, env);
  if (!proxyUrl) return undefined;
  if (shouldBypassProxy(targetUrl, env)) return undefined;

  const cached = fetchDispatcherCache.get(proxyUrl);
  if (cached) return cached;

  const { ProxyAgent } = await loadUndici();
  const dispatcher = new ProxyAgent({
    uri: proxyUrl,
    // undici 8 forwards plain-http requests to the proxy without CONNECT
    // unless asked; keep 7.x's tunnel-everything behavior (as the daemon does).
    proxyTunnel: true,
  });
  fetchDispatcherCache.set(proxyUrl, dispatcher);
  return dispatcher;
}

/**
 * Send a request through a package-undici `dispatcher` on the package undici's
 * fetch. That dispatcher must not ride Node's built-in fetch (another undici
 * major): the pair fails before connecting (UND_ERR_INVALID_ARG "invalid
 * onRequestStart method") or drops response headers. The request is built as a
 * native Request first, so FormData and stream bodies cross the implementation
 * boundary as a byte stream with their content type.
 */
export function fetchWithDispatcher(
  url: string | URL,
  init: ProxyAwareRequestInit & { dispatcher: Dispatcher },
): Promise<Response> {
  const { dispatcher, ...requestInit } = init;
  const [packageUrl, packageInit] = packageFetchArgs(new Request(url, requestInit as RequestInit), { dispatcher });
  return canonicalFetchImpl(packageUrl, packageInit);
}

/**
 * Node's built-in fetch, except that a target the proxy environment routes
 * through a proxy goes there via fetchWithDispatcher. For requests that must
 * honor HTTPS_PROXY but otherwise keep the built-in fetch.
 */
export async function proxyAwareFetch(
  url: string | URL,
  init: ProxyAwareRequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const dispatcher = await buildFetchDispatcher(url.toString(), env);
  return dispatcher ? fetchWithDispatcher(url, { ...init, dispatcher }) : fetch(url, init);
}

/** Host and nested error code of a failed fetch, without the URL's path or query. */
export function describeFetchFailure(url: string | URL, cause: unknown, proxyUsed: boolean): string {
  const diagnostics = classifyFetchTransportFailure({ url: url.toString(), cause, proxyUsed });
  const code = diagnostics.causeCode ? `/${diagnostics.causeCode}` : "";
  return `${new URL(url).hostname} ${proxyUsed ? "via proxy" : "direct"}: ${diagnostics.causeClass}${code}`;
}

/** The network layer a failed request stopped at, in the words a person reading the error is told. */
export type NetworkFailureLayer = "dns" | "tcp" | "tls" | "proxy_connect" | "read_timeout" | "unknown";

/** Where a request failed before any response: the host only (no path, no query), the layer, the runtime's code. */
export interface NetworkFailure {
  host: string;
  layer: NetworkFailureLayer;
  code?: string;
}

const CONNECT_TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);

export function networkFailureOf(url: string | URL, cause: unknown, proxyUsed: boolean): NetworkFailure {
  const diagnostics = classifyFetchTransportFailure({ url: url.toString(), cause, proxyUsed });
  const code = diagnostics.causeCode;
  let layer: NetworkFailureLayer;
  switch (diagnostics.causeClass) {
    case "dns":
    case "tls":
      layer = diagnostics.causeClass;
      break;
    case "connect":
      layer = "tcp";
      break;
    case "proxy":
      layer = "proxy_connect";
      break;
    case "timeout":
      // A timeout while connecting is the connection's (or the proxy's); any other is waiting for the answer.
      layer = code && CONNECT_TIMEOUT_CODES.has(code) ? (proxyUsed ? "proxy_connect" : "tcp") : "read_timeout";
      break;
    default:
      layer = "unknown";
  }
  return { host: new URL(url).hostname, layer, ...(code ? { code } : {}) };
}

/** One clause for an error sentence: "could not connect to media.example.com (tcp, ECONNREFUSED)". */
export function describeNetworkFailure(failure: NetworkFailure): string {
  const { host, layer } = failure;
  const where = failure.code ? `${layer}, ${failure.code}` : layer;
  switch (layer) {
    case "dns":
      return `could not resolve ${host} (${where})`;
    case "tcp":
      return `could not connect to ${host} (${where})`;
    case "tls":
      return `TLS handshake with ${host} failed (${where})`;
    case "proxy_connect":
      return `the proxy could not connect to ${host} (${where})`;
    case "read_timeout":
      return `timed out waiting for ${host} (${where})`;
    default:
      return `request to ${host} failed (${where})`;
  }
}

/**
 * An attachment's object download (the storage host the Server redirected to)
 * failed before any response. The message keeps the diagnostic form; the
 * structured `networkFailure` is what the command's error sentence names.
 */
export class AttachmentObjectDownloadError extends Error {
  readonly networkFailure: NetworkFailure;

  constructor(message: string, networkFailure: NetworkFailure, options: { cause: unknown }) {
    super(message, options);
    this.name = "AttachmentObjectDownloadError";
    this.networkFailure = networkFailure;
  }
}

/**
 * A direct (never proxied) dispatcher whose connections take their address
 * from `lookup` alone, so a request reaches only the address its caller
 * checked. Close it (`destroy()`) once the response is read.
 */
export async function buildPinnedFetchDispatcher(
  targetUrl: string,
  lookup: LookupFunction,
): Promise<Dispatcher> {
  await ensureSystemCaTrustFor(targetUrl);
  const { Agent } = await loadUndici();
  return new Agent({ connect: { lookup } });
}

/** fetchWithCanonicalProxy for a caller that chose the dispatcher: the same transport and the same transport errors. */
export async function fetchWithChosenDispatcher(
  input: string | URL,
  init: RequestInit,
  route: { dispatcher: Dispatcher; proxyUsed: boolean },
): Promise<Response> {
  const targetUrl = requestUrl(input);
  try {
    const [url, packageInit] = packageFetchArgs(input, { ...init, dispatcher: route.dispatcher });
    return await canonicalFetchImpl(url, packageInit);
  } catch (cause) {
    throw new CanonicalFetchTransportError({ url: targetUrl, cause, proxyUsed: route.proxyUsed });
  }
}

export async function fetchWithCanonicalProxy(
  input: string | URL | Request,
  init: RequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const targetUrl = requestUrl(input);
  const proxyConfigured = Boolean(getProxyUrlForTarget(targetUrl, env)) && !shouldBypassProxy(targetUrl, env);
  let dispatcher: Dispatcher | undefined;
  try {
    dispatcher = await buildFetchDispatcher(targetUrl, env);
  } catch (cause) {
    throw new CanonicalFetchTransportError({ url: targetUrl, cause, proxyUsed: proxyConfigured });
  }

  const proxyAwareInit: ProxyAwareRequestInit = { ...init };
  if (dispatcher) proxyAwareInit.dispatcher = dispatcher;
  try {
    const [url, packageInit] = packageFetchArgs(input, proxyAwareInit);
    return await canonicalFetchImpl(url, packageInit);
  } catch (cause) {
    throw new CanonicalFetchTransportError({ url: targetUrl, cause, proxyUsed: Boolean(dispatcher) });
  }
}
