import dns from "node:dns";
import { BlockList, isIP } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth, discoverOAuthServerInfo, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthError, ServerError, TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { Agent, fetch as undiciFetch } from "undici";
import {
  clearClockTimeout,
  MANAGED_MCP_MAX_CATALOG_BYTES,
  MANAGED_MCP_MAX_RESULT_BYTES,
  MANAGED_MCP_MAX_TOOLS_PER_SERVER,
  setClockTimeout,
  type ManagedMcpCallResult,
  type ManagedMcpJsonSchema,
  type ManagedMcpResultContent,
  type ManagedMcpToolCatalogEntry,
} from "@botiverse/raft-shared";
import { mcpStoredServerInfo, type McpStoredServerInfo } from "./managedMcpServerSuggestion";
import { ManagedMcpOAuthProvider } from "./managedMcpOAuthProvider";

const MCP_TIMEOUT_MS = 20_000;
const MCP_MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;
const blockedAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["5f00::", 16],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv6");

export class ManagedMcpGatewayError extends Error {
  constructor(
    message: string,
    readonly code:
      | "managed_mcp_endpoint_invalid"
      | "managed_mcp_endpoint_blocked"
      | "managed_mcp_unreachable"
      | "managed_mcp_oauth_required"
      | "managed_mcp_oauth_client_registration_unsupported"
      | "managed_mcp_oauth_registration_rejected"
      | "managed_mcp_oauth_discovery_failed"
      | "managed_mcp_oauth_setup_failed"
      | "managed_mcp_endpoint_auth_rejected"
      | "managed_mcp_catalog_invalid"
      | "managed_mcp_result_too_large"
      | "managed_mcp_result_invalid",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ManagedMcpGatewayError";
  }

  /**
   * The outcome of the OAuth token refresh tried during this request, if one was. The SDK swallows
   * a refresh that failed with a 5xx or a non-OAuth error and goes on, so the error it finally
   * raises does not say. Only an HTTP status or a network error code, never a URL or body.
   * `status` is the token endpoint's HTTP answer, not refresh success: a 200 whose tokens the SDK
   * then could not parse or save is swallowed the same way.
   */
  oauthRefresh?: ManagedMcpOAuthRefreshOutcome;

  /** Where starting a sign-in failed (`managedMcpOAuthStartError`): the step and its upstream answer. */
  oauthStart?: ManagedMcpOAuthStartFailure;
}

export type ManagedMcpOAuthRefreshOutcome = {
  status?: number;
  networkCode?: string;
  /**
   * The 4xx body was a standard OAuth error that says "try again later" (`temporarily_unavailable`,
   * `server_error`; RFC 6749 §5.2 answers every token error with 400). Only this flag is kept,
   * never the body.
   */
  transientError?: true;
  /**
   * On a 4xx: the body's OAuth `error` code when it is a short token (`REFRESH_ERROR_CODE`), else
   * `unparsed` (not JSON, too large, or an `error` that is not such a token) or `absent` (an empty
   * body, or JSON without `error`). Never `error_description` or any other provider text.
   */
  errorCode?: string;
};

// Answers to a refresh that are about this attempt, not the grant: a timeout, "too early" and rate
// limiting. Like 5xx and network errors they are retried without reconnecting.
const TRANSIENT_REFRESH_STATUSES = new Set([408, 425, 429]);
const TRANSIENT_OAUTH_ERROR_CODES = new Set(["temporarily_unavailable", "server_error"]);

/**
 * The token endpoint's HTTP status when it refused the refresh grant itself: any 4xx other than
 * 408/425/429, unless its body said the failure is temporary. The SDK only acts on a standard
 * OAuth error body (`invalid_grant`, ...); a 4xx with a non-JSON body or an unknown `error` code is
 * swallowed as a `ServerError`, and the call then ends in Raft's "refresh is temporarily
 * unavailable" guard (managedMcpOAuthProvider.ts state()).
 */
export function managedMcpOAuthRefreshRefusedStatus(outcome: ManagedMcpOAuthRefreshOutcome | undefined): number | null {
  const status = outcome?.status;
  if (status === undefined || status < 400 || status > 499 || TRANSIENT_REFRESH_STATUSES.has(status)) return null;
  if (outcome?.transientError) return null;
  return status;
}

/**
 * Attaches a request's refresh outcome to its failure. On an OAuth request whose refresh the
 * provider refused (`managedMcpOAuthRefreshRefusedStatus`) with a body the SDK did not act on, a
 * failure otherwise reported as unreachable becomes `managed_mcp_oauth_required`: retrying with
 * the same refresh token cannot work, so the Connection must be reconnected. A parsed OAuth error
 * the SDK re-raised (e.g. `temporarily_unavailable`) keeps its own classification. The cause is
 * kept, so its trace reasons do not change.
 */
export function withManagedMcpOAuthRefreshOutcome(
  error: ManagedMcpGatewayError,
  outcome: ManagedMcpOAuthRefreshOutcome | undefined,
  authKind: ManagedMcpAuthKind,
): ManagedMcpGatewayError {
  if (!outcome) return error;
  const refused = authKind === "oauth" ? managedMcpOAuthRefreshRefusedStatus(outcome) : null;
  const result = refused !== null && error.code === "managed_mcp_unreachable" && !(error.cause instanceof OAuthError)
    ? new ManagedMcpGatewayError(
      `MCP OAuth renewal refused by the provider (HTTP ${refused}); reconnect from Settings`,
      "managed_mcp_oauth_required",
      { cause: error.cause },
    )
    : error;
  result.oauthRefresh = outcome;
  return result;
}

/** A failed request's error as `withClient` raises it: normalized for the Connection's auth, with its refresh outcome. */
export function managedMcpRequestFailure(
  error: unknown,
  timedOut: boolean,
  headers: Record<string, string>,
  authProvider: OAuthClientProvider | undefined,
  authKind: ManagedMcpAuthKind,
  refreshOutcome: ManagedMcpOAuthRefreshOutcome | undefined,
): ManagedMcpGatewayError {
  const normalized = normalizeManagedMcpClientErrorForConnection(error, timedOut, headers, authProvider, authKind);
  return withManagedMcpOAuthRefreshOutcome(normalized, refreshOutcome, authProvider ? "oauth" : authKind);
}

// A private marker for this guard's own DNS refusal. An unrelated EACCES must not be
// reported as a network-policy decision, even when undici wraps it in a fetch error.
class ManagedMcpLookupBlockedError extends Error {
  readonly code = "EACCES";

  constructor() {
    super("MCP endpoint resolved to a blocked address");
    this.name = "ManagedMcpLookupBlockedError";
  }
}

function isManagedMcpLookupBlocked(error: unknown): boolean {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof ManagedMcpLookupBlockedError) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/**
 * Error copy must follow the connection's auth mode. A 401/403 on an OAuth
 * connection means the grant expired (reconnect); the same status on a
 * none/headers connection is the endpoint rejecting our request and must never
 * be described with OAuth wording (Astro MCP ticket afe07b8d: unauthenticated
 * endpoint failing with "OAuth authorization expired").
 */
export type ManagedMcpAuthKind = "none" | "headers" | "oauth";

const MANAGED_MCP_TIMED_OUT_MESSAGE = "MCP request timed out";

export function normalizeManagedMcpClientError(error: unknown, timedOut: boolean, authKind: ManagedMcpAuthKind = "none"): ManagedMcpGatewayError {
  if (error instanceof ManagedMcpGatewayError) return error;
  const endpointRejected = error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403);
  if (authKind === "oauth") {
    const oauthFailureRequiresReconnect = error instanceof UnauthorizedError
      || endpointRejected
      || (error instanceof OAuthError && !(error instanceof ServerError) && !(error instanceof TemporarilyUnavailableError));
    if (oauthFailureRequiresReconnect) {
      return new ManagedMcpGatewayError("MCP OAuth authorization expired; reconnect from Settings", "managed_mcp_oauth_required", { cause: error });
    }
  } else if (endpointRejected) {
    return new ManagedMcpGatewayError(
      authKind === "headers"
        ? "The App's server turned down the saved credentials. Check the key, or sign in again, in the App's settings."
        : "The App's server asked for credentials, and this Connection has none. Add a key or sign in from the App's settings.",
      "managed_mcp_endpoint_auth_rejected",
      { cause: error },
    );
  }
  return new ManagedMcpGatewayError(
    timedOut ? MANAGED_MCP_TIMED_OUT_MESSAGE : "MCP server could not be reached",
    "managed_mcp_unreachable",
    { cause: error },
  );
}

function normalizedMappedIpv4(address: string): string {
  return address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
}

export function isManagedMcpAddressAllowed(address: string): boolean {
  const normalized = normalizedMappedIpv4(address);
  const family = isIP(normalized);
  return family !== 0 && !blockedAddresses.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

export function validateManagedMcpEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ManagedMcpGatewayError("MCP endpoint must be a valid URL", "managed_mcp_endpoint_invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new ManagedMcpGatewayError("MCP endpoint must be an HTTPS URL without credentials or a fragment", "managed_mcp_endpoint_invalid");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, "").replace(/^\[|\]$/gu, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new ManagedMcpGatewayError("MCP endpoint host is not allowed", "managed_mcp_endpoint_blocked");
  }
  if (isIP(hostname) && !isManagedMcpAddressAllowed(hostname)) {
    throw new ManagedMcpGatewayError("MCP endpoint address is not allowed", "managed_mcp_endpoint_blocked");
  }
  return url;
}

async function safeLookup(
  hostname: string,
  options: dns.LookupOneOptions | dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
): Promise<void> {
  try {
    const addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0) {
      callback(Object.assign(new Error("MCP endpoint did not resolve to an address"), { code: "EACCES" }), "", 0);
      return;
    }
    if (addresses.some(({ address }) => !isManagedMcpAddressAllowed(address))) {
      callback(new ManagedMcpLookupBlockedError(), "", 0);
      return;
    }
    if ("all" in options && options.all) {
      callback(null, addresses);
      return;
    }
    const requestedFamily = "family" in options && typeof options.family === "number" ? options.family : 0;
    const selected = addresses.find((item) => requestedFamily === 0 || item.family === requestedFamily) ?? addresses[0];
    callback(null, selected.address, selected.family);
  } catch (error) {
    callback(error as NodeJS.ErrnoException, "", 0);
  }
}

export function createSafeFetch(
  // Non-MCP callers keep their existing fetch error contract.
  opts: { timeoutMs?: number; reportPolicyRefusal?: boolean; maxResponseBytes?: number } = {},
): { fetch: typeof globalThis.fetch; close: () => Promise<void> } {
  const timeoutMs = opts.timeoutMs ?? MCP_TIMEOUT_MS;
  const dispatcher = new Agent({
    connect: { lookup: safeLookup as never },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
    maxResponseSize: opts.maxResponseBytes ?? MCP_MAX_HTTP_RESPONSE_BYTES,
  });
  const fetch = ((input: URL | RequestInfo, init?: RequestInit) => {
    const rawUrl = input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url;
    validateManagedMcpEndpoint(rawUrl);
    return undiciFetch(input as never, {
      ...init,
      redirect: "error",
      dispatcher,
    } as never).catch((error: unknown) => {
      if (opts.reportPolicyRefusal && isManagedMcpLookupBlocked(error)) {
        throw new ManagedMcpGatewayError("The server's network security check blocked this address", "managed_mcp_endpoint_blocked", { cause: error });
      }
      throw error;
    }) as unknown as Promise<Response>;
  }) as unknown as typeof globalThis.fetch;
  return { fetch, close: () => dispatcher.close() };
}

function normalizeInputSchema(value: unknown): ManagedMcpJsonSchema {
  if (typeof value !== "object" || value === null || Array.isArray(value) || (value as { type?: unknown }).type !== "object") {
    throw new ManagedMcpGatewayError("MCP tool inputSchema must be an object schema", "managed_mcp_catalog_invalid");
  }
  return value as ManagedMcpJsonSchema;
}

export function normalizeManagedMcpToolCatalog(tools: unknown[]): ManagedMcpToolCatalogEntry[] {
  if (tools.length > MANAGED_MCP_MAX_TOOLS_PER_SERVER) {
    throw new ManagedMcpGatewayError("MCP server exposes too many tools", "managed_mcp_catalog_invalid");
  }
  const names = new Set<string>();
  const normalized = tools.map((raw) => {
    if (typeof raw !== "object" || raw === null) {
      throw new ManagedMcpGatewayError("MCP tool catalog is invalid", "managed_mcp_catalog_invalid");
    }
    const tool = raw as Record<string, unknown>;
    if (
      typeof tool.name !== "string"
      || !tool.name.trim()
      || tool.name !== tool.name.trim()
      || tool.name.length > 128
      || names.has(tool.name)
    ) {
      throw new ManagedMcpGatewayError("MCP tool names must be non-empty and unique", "managed_mcp_catalog_invalid");
    }
    names.add(tool.name);
    return {
      name: tool.name,
      ...(typeof tool.title === "string" ? { title: tool.title.slice(0, 200) } : {}),
      ...(typeof tool.description === "string" ? { description: tool.description.slice(0, 4_000) } : {}),
      inputSchema: normalizeInputSchema(tool.inputSchema),
      ...(typeof tool.annotations === "object" && tool.annotations !== null ? {
        annotations: Object.fromEntries(
          ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]
            .filter((key) => typeof (tool.annotations as Record<string, unknown>)[key] === "boolean")
            .map((key) => [key, (tool.annotations as Record<string, boolean>)[key]]),
        ) as ManagedMcpToolCatalogEntry["annotations"],
      } : {}),
    };
  });
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > MANAGED_MCP_MAX_CATALOG_BYTES) {
    throw new ManagedMcpGatewayError("MCP tool catalog exceeds the size limit", "managed_mcp_catalog_invalid");
  }
  return normalized;
}

/**
 * A catalogued tool as a person reads it: its name, and its title and description only when the
 * server sent non-empty ones (already length-bounded by normalizeManagedMcpToolCatalog). The App
 * view's `server.tools` and the URL probe's `tools.items` both show tools this way.
 */
export function managedMcpToolSummary(tool: ManagedMcpToolCatalogEntry): { name: string; title?: string; description?: string } {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    ...(tool.description ? { description: tool.description } : {}),
  };
}

function normalizeCallResult(raw: unknown): ManagedMcpCallResult {
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { content?: unknown }).content)) {
    throw new ManagedMcpGatewayError("MCP tool returned an invalid result", "managed_mcp_result_invalid");
  }
  const result = raw as { content: unknown[]; isError?: unknown; structuredContent?: unknown };
  const content: ManagedMcpResultContent[] = result.content.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new ManagedMcpGatewayError("MCP tool returned unsupported content", "managed_mcp_result_invalid");
    }
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text };
    if (
      block.type === "image"
      && typeof block.data === "string"
      && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(block.data)
      && typeof block.mimeType === "string"
      && /^image\/[A-Za-z0-9!#$&^_.+-]{1,100}$/u.test(block.mimeType)
    ) {
      return { type: "image", data: block.data, mimeType: block.mimeType };
    }
    throw new ManagedMcpGatewayError("MCP tool returned unsupported content", "managed_mcp_result_invalid");
  });
  const normalized: ManagedMcpCallResult = {
    content,
    isError: result.isError === true,
    ...(typeof result.structuredContent === "object" && result.structuredContent !== null && !Array.isArray(result.structuredContent)
      ? { structuredContent: result.structuredContent as Record<string, unknown> }
      : {}),
  };
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > MANAGED_MCP_MAX_RESULT_BYTES) {
    throw new ManagedMcpGatewayError("MCP tool result exceeds the size limit", "managed_mcp_result_too_large");
  }
  return normalized;
}

export function normalizeManagedMcpClientErrorForConnection(
  error: unknown,
  timedOut: boolean,
  headers: Record<string, string>,
  authProvider?: OAuthClientProvider,
  authKind: ManagedMcpAuthKind = "none",
): ManagedMcpGatewayError {
  const effectiveAuthKind = authProvider
    ? "oauth"
    : authKind === "none" && Object.keys(headers).length > 0
      ? "headers"
      : authKind;
  return normalizeManagedMcpClientError(error, timedOut, effectiveAuthKind);
}

const OAUTH_FAILURE_DETAIL_MAX = 300;
const OAUTH_ERROR_CODE = /^[a-z0-9_.-]{1,64}$/iu;
const SECRET_KEYS = "access_token|refresh_token|id_token|client_secret|code_verifier|code|password|secret|token|api[_-]?key|authorization";
// A quoted value is replaced whole (it may contain spaces); an unquoted one up to its delimiter.
const QUOTED_SECRET_ASSIGNMENT = new RegExp(`\\b(${SECRET_KEYS})(["']?\\s*[:=]\\s*)("|')(?:(?!\\3)[^\\\\]|\\\\.)*\\3`, "giu");
const SECRET_ASSIGNMENT = new RegExp(`\\b(${SECRET_KEYS})(["']?\\s*[:=]\\s*["']?)[^\\s"'&,;]+`, "giu");
const BEARER = /\b(bearer|basic)\s+[^\s"',;]+/giu;
// Opaque credentials (Google access tokens, JWTs) are long unbroken runs; URLs break on "/" and ":".
const OPAQUE = /[A-Za-z0-9._~+-]{40,}/gu;

function redactOAuthFailureText(text: string): string {
  return text
    .replace(BEARER, "$1 [redacted]")
    .replace(QUOTED_SECRET_ASSIGNMENT, "$1$2$3[redacted]$3")
    .replace(SECRET_ASSIGNMENT, "$1$2[redacted]")
    .replace(OPAQUE, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Only a provider's human-readable message field; any other body shape yields nothing. */
function httpErrorMessage(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as { error?: unknown; error_description?: unknown; message?: unknown };
  const nested = record.error && typeof record.error === "object" ? (record.error as { message?: unknown }).message : undefined;
  const candidate = [nested, record.error_description, record.message].find((value) => typeof value === "string" && value.trim());
  return typeof candidate === "string" ? candidate : null;
}

/**
 * The provider's own reason behind a failed sign-in step, safe for a Connection's status line and
 * a log entry: the OAuth error code with its description, or the MCP endpoint's HTTP status with
 * the message field of its JSON error (Google says which API is disabled there). Only those fields
 * are read, credential-shaped text is redacted before truncation, and anything else, including
 * Raft's own internal errors, yields null so the caller shows a generic line.
 */
export function managedMcpOAuthFailureDetail(error: unknown): string | null {
  let root: unknown = error;
  while (root instanceof ManagedMcpGatewayError && root.cause !== undefined) root = root.cause;
  let detail: string;
  if (root instanceof OAuthError) {
    const code = OAUTH_ERROR_CODE.test(root.errorCode) ? root.errorCode : "oauth_error";
    // The SDK wraps a body that is not an OAuth error as `HTTP <status>: ... Raw body: <body>`;
    // keep only the status from it, never the body.
    const unparsed = /Invalid OAuth error response|Raw body:/u.test(root.message);
    const status = unparsed ? /^HTTP (\d{3})\b/u.exec(root.message)?.[1] : undefined;
    const description = unparsed
      ? (status ? `HTTP ${status}` : "")
      : root.message && root.message !== root.errorCode ? redactOAuthFailureText(root.message) : "";
    detail = description ? `${code}: ${description}` : code;
  } else if (root instanceof StreamableHTTPError && root.code !== undefined && root.code > 0) {
    const body = root.message.replace(/^Streamable HTTP error: (Error POSTing to endpoint: )?/u, "");
    const message = httpErrorMessage(body);
    detail = message ? `HTTP ${root.code}: ${redactOAuthFailureText(message)}` : `HTTP ${root.code}`;
  } else {
    return null;
  }
  return detail.length > OAUTH_FAILURE_DETAIL_MAX ? `${detail.slice(0, OAUTH_FAILURE_DETAIL_MAX - 1)}…` : detail;
}

/**
 * The provider's failure as a fixed vocabulary only: a standard OAuth error code (RFC 6749 / 6750) or
 * an HTTP status. Unlike `managedMcpOAuthFailureDetail` it never carries provider-supplied text, so
 * it can go on a tool call's status line and into the log.
 */
const STANDARD_OAUTH_ERROR_CODES = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope", "invalid_token", "insufficient_scope", "access_denied", "server_error", "temporarily_unavailable",
]);

export function managedMcpOAuthFailureCategory(error: unknown): string | null {
  let root: unknown = error;
  while (root instanceof ManagedMcpGatewayError && root.cause !== undefined) root = root.cause;
  if (root instanceof OAuthError) return STANDARD_OAUTH_ERROR_CODES.has(root.errorCode) ? root.errorCode : "oauth_error";
  if (root instanceof StreamableHTTPError && Number.isInteger(root.code) && root.code! >= 100 && root.code! <= 599) return `HTTP ${root.code}`;
  return null;
}

// Node/undici network codes, and OpenSSL's certificate codes (a TLS failure has no E-prefixed code).
const NETWORK_ERROR_CODE = /^(?:E[A-Z0-9_]{2,31}|UND_ERR_[A-Z0-9_]{1,40}|CERT_[A-Z_]{1,40}|UNABLE_TO_[A-Z_]{1,40}|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/u;
const ERROR_CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const LEADING_HTTP_STATUS = /^HTTP (\d{3})\b/u;

function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return "non_error";
  const ctor = (error as { constructor?: { name?: unknown } }).constructor?.name;
  if (typeof ctor === "string" && ctor !== "Error" && ERROR_CLASS_NAME.test(ctor)) return ctor;
  return ERROR_CLASS_NAME.test(error.name) ? error.name : "Error";
}

function httpStatusOf(error: unknown): number | null {
  if (error instanceof StreamableHTTPError) {
    return Number.isInteger(error.code) && error.code! >= 100 && error.code! <= 599 ? error.code! : null;
  }
  // The SDK reports OAuth/metadata HTTP failures as `HTTP <status>: ...` / `HTTP <status> trying to ...`;
  // only the status digits are read, never the rest of the message. A parsed OAuth error other than
  // the SDK's fallback `ServerError` carries the provider's own description, so it is not read.
  if (error instanceof OAuthError && !(error instanceof ServerError)) return null;
  if (error instanceof Error) {
    const status = Number(LEADING_HTTP_STATUS.exec(error.message)?.[1]);
    return status >= 100 && status <= 599 ? status : null;
  }
  return null;
}

// The MCP SDK raises a plain `Error` for protocol and transport-state failures (no HTTP status, no
// network code), so the class alone cannot tell them apart. Only the message's fixed opening words
// are matched; nothing after them (server-supplied values, nested error text) is read or recorded.
const PLAIN_ERROR_REASONS: ReadonlyArray<readonly [prefix: string, reason: string]> = [
  ["Not connected", "not_connected"],
  ["Server sent invalid initialize result", "invalid_initialize"],
  ["Server's protocol version is not supported", "protocol_version"],
  ["SSE stream disconnected", "sse_disconnected"],
  ["Failed to reconnect", "reconnect_failed"],
  ["Maximum reconnection attempts", "reconnect_exhausted"],
  ["Error POSTing to endpoint", "post_failed"],
  ["Endpoint origin does not match", "endpoint_origin_mismatch"],
  ["Server does not support", "capability_missing"],
  ["Received a response for an unknown message ID", "unknown_message_id"],
  ["Unknown message type", "unknown_message_type"],
  ["Incompatible auth server", "incompatible_auth_server"],
  ["Resource server does not implement OAuth", "no_protected_resource_metadata"],
  ["Protected resource ", "protected_resource_mismatch"],
  ["OAuth client information is bound to authorization server", "client_bound_other_auth_server"],
  ["Unsupported client authentication method", "unsupported_client_auth"],
  // Raft's own (managedMcpOAuthProvider.ts state()): a stored refresh token could not be used. With
  // no mcp_oauth_refresh_attempted beside it, no refresh was even sent (the SDK dropped the token,
  // e.g. one issued by a different authorization server).
  ["Managed MCP OAuth token refresh is temporarily unavailable", "oauth_refresh_unavailable"],
];

function plainErrorReason(error: unknown): string | null {
  if (!(error instanceof Error) || errorClassName(error) !== "Error") return null;
  if (LEADING_HTTP_STATUS.test(error.message)) return null;
  for (const [prefix, reason] of PLAIN_ERROR_REASONS) {
    if (error.message.startsWith(prefix)) return reason;
  }
  return "other";
}

export function networkErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_ERROR_CODE.test(code)) return code;
    current = current.cause;
  }
  return null;
}

/**
 * Why a managed MCP request failed, as trace attributes from a fixed vocabulary only: the class of
 * the underlying error, its HTTP status, the standard OAuth error code (a failed token refresh lands
 * here), the Node/undici network error code, and for the SDK's plain `Error`s a fixed reason from
 * the message's opening words (`other` when none match). `managed_mcp_unreachable` alone covers connect
 * failures, 5xx/429 answers, OAuth refresh failures and timeouts; these tell them apart. Never message
 * text, URLs or bodies.
 */
export function managedMcpFailureTraceAttrs(error: unknown): Record<string, string | number | boolean> {
  if (!(error instanceof ManagedMcpGatewayError)) return {};
  const attrs: Record<string, string | number | boolean> = {};
  // A start failure has no request-wide timeout; its network code (ETIMEDOUT, UND_ERR_*_TIMEOUT) says it.
  if (error.code === "managed_mcp_unreachable" && !error.oauthStart) attrs.mcp_timed_out = error.message === MANAGED_MCP_TIMED_OUT_MESSAGE;
  let root: unknown = error;
  for (let depth = 0; depth < 5 && root instanceof ManagedMcpGatewayError && root.cause !== undefined; depth += 1) root = root.cause;
  Object.assign(attrs, oauthRefreshTraceAttrs(error), oauthStartTraceAttrs(error));
  if (root === error) return attrs;
  attrs.mcp_cause_class = errorClassName(root);
  const status = httpStatusOf(root);
  if (status !== null) attrs.mcp_cause_http_status = status;
  if (root instanceof OAuthError) {
    attrs.mcp_cause_oauth_error = STANDARD_OAUTH_ERROR_CODES.has(root.errorCode) ? root.errorCode : "oauth_error";
  }
  const network = networkErrorCode(root);
  if (network) attrs.mcp_cause_network_code = network;
  const reason = network ? null : plainErrorReason(root);
  if (reason) attrs.mcp_cause_reason = reason;
  return attrs;
}

function oauthStartTraceAttrs(error: ManagedMcpGatewayError): Record<string, string | number | boolean> {
  const start = error.oauthStart;
  if (!start) return {};
  return {
    mcp_oauth_step: start.step,
    ...(start.host ? { mcp_oauth_upstream_host: start.host } : {}),
    ...(start.status !== undefined ? { mcp_oauth_upstream_status: start.status } : {}),
    ...(start.networkCode ? { mcp_oauth_upstream_network_code: start.networkCode } : {}),
    ...(start.redirected ? { mcp_oauth_upstream_redirected: true } : {}),
    ...(start.oauthError ? { mcp_oauth_upstream_error: start.oauthError } : {}),
  };
}

function oauthRefreshTraceAttrs(error: ManagedMcpGatewayError): Record<string, string | number | boolean> {
  const refresh = error.oauthRefresh;
  if (!refresh) return {};
  return {
    mcp_oauth_refresh_attempted: true,
    ...(refresh.status !== undefined ? { mcp_oauth_refresh_status: refresh.status } : {}),
    ...(refresh.networkCode ? { mcp_oauth_refresh_network_code: refresh.networkCode } : {}),
  };
}

export function isRefreshTokenRequest(init: RequestInit | undefined): boolean {
  return init?.method === "POST" && init.body instanceof URLSearchParams && init.body.get("grant_type") === "refresh_token";
}

const MAX_REFRESH_ERROR_BODY_BYTES = 16 * 1024;

/** An OAuth `error` code kept as written: a short token, so no free text can come through. */
const REFRESH_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The OAuth `error` code of a token endpoint's error body, read from a copy (see `errorCode`). */
export async function refreshErrorCode(response: Response): Promise<string> {
  try {
    const text = await response.clone().text();
    if (text.length > MAX_REFRESH_ERROR_BODY_BYTES) return "unparsed";
    if (!text.trim()) return "absent";
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return "unparsed";
    const code = (body as { error?: unknown }).error;
    if (code === undefined || code === null) return "absent";
    return typeof code === "string" && REFRESH_ERROR_CODE.test(code) ? code : "unparsed";
  } catch {
    return "unparsed";
  }
}

/**
 * Wraps a fetch to note the outcome of a `grant_type=refresh_token` token request: its HTTP status
 * (and on a 4xx the body's OAuth `error` code, when it is a short token), or the network code when
 * it never got an answer. Every request passes through unchanged.
 */
export function observeOAuthRefresh(fetchFn: typeof globalThis.fetch): {
  fetch: typeof globalThis.fetch;
  outcome: () => ManagedMcpOAuthRefreshOutcome | undefined;
} {
  let outcome: ManagedMcpOAuthRefreshOutcome | undefined;
  const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (!isRefreshTokenRequest(init)) return fetchFn(input, init);
    try {
      const response = await fetchFn(input, init);
      outcome = { status: response.status };
      if (response.status >= 400 && response.status <= 499) {
        const errorCode = await refreshErrorCode(response);
        outcome.errorCode = errorCode;
        if (TRANSIENT_OAUTH_ERROR_CODES.has(errorCode)) outcome.transientError = true;
      }
      return response;
    } catch (error) {
      const code = networkErrorCode(error);
      outcome = code ? { networkCode: code } : {};
      throw error;
    }
  }) as typeof globalThis.fetch;
  return { fetch, outcome: () => outcome };
}

/**
 * An OAuth provider that sends its refresh-token requests through a gate of its own: a tool call's
 * provider (managedMcpOAuthService.ts) lets only one refresh per Connection run at a time, across
 * server instances, and answers a caller that waited with the grant the first one stored.
 */
export interface ManagedMcpRefreshGatedProvider {
  gateRefreshFetch(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch;
}

function hasRefreshGate(provider: OAuthClientProvider | undefined): provider is OAuthClientProvider & ManagedMcpRefreshGatedProvider {
  return typeof (provider as Partial<ManagedMcpRefreshGatedProvider> | undefined)?.gateRefreshFetch === "function";
}

/**
 * The fetch a Connection's MCP client and its OAuth flow use: the refresh observer around the
 * network fetch, and outside it the provider's refresh gate when it has one, so the observer (and
 * the failure it describes) sees only refresh requests that really went to the provider.
 */
export function managedMcpClientFetch(
  fetchFn: typeof globalThis.fetch,
  authProvider?: OAuthClientProvider,
): { fetch: typeof globalThis.fetch; refreshOutcome: () => ManagedMcpOAuthRefreshOutcome | undefined } {
  const refresh = observeOAuthRefresh(fetchFn);
  return {
    fetch: hasRefreshGate(authProvider) ? authProvider.gateRefreshFetch(refresh.fetch) : refresh.fetch,
    refreshOutcome: refresh.outcome,
  };
}

async function withClient<T>(
  endpoint: string,
  headers: Record<string, string>,
  operation: (client: Client, signal: AbortSignal) => Promise<T>,
  authProvider?: OAuthClientProvider,
  authKind: ManagedMcpAuthKind = "none",
  onServerInfo?: McpServerInfoObserver,
): Promise<T> {
  const url = validateManagedMcpEndpoint(endpoint);
  const controller = new AbortController();
  const timeout = setClockTimeout(() => controller.abort(), MCP_TIMEOUT_MS);
  const client = new Client({ name: "raft-managed-mcp", version: "1.0.0" });
  const safeFetch = createSafeFetch({ reportPolicyRefusal: true });
  const refresh = managedMcpClientFetch(safeFetch.fetch, authProvider);
  try {
    const transport = new StreamableHTTPClientTransport(url, {
      fetch: refresh.fetch,
      ...(Object.keys(headers).length > 0 ? { requestInit: { headers } } : {}),
      ...(authProvider ? { authProvider } : {}),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1 },
    });
    await client.connect(transport, { signal: controller.signal, timeout: MCP_TIMEOUT_MS });
    onServerInfo?.(mcpStoredServerInfo(transport.protocolVersion, client.getServerVersion(), client.getInstructions()));
    return await operation(client, controller.signal);
  } catch (error) {
    throw managedMcpRequestFailure(error, controller.signal.aborted, headers, authProvider, authKind, refresh.refreshOutcome());
  } finally {
    clearClockTimeout(timeout);
    await client.close().catch(() => undefined);
    await safeFetch.close().catch(() => undefined);
  }
}

export async function collectManagedMcpTools(client: Pick<Client, "listTools">, signal: AbortSignal): Promise<ManagedMcpToolCatalogEntry[]> {
  const tools: ManagedMcpToolCatalogEntry[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: MCP_TIMEOUT_MS });
    tools.push(...normalizeManagedMcpToolCatalog(page.tools));
    // Check cumulative count/size and duplicate names, not just each page.
    normalizeManagedMcpToolCatalog(tools);
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (!cursor || cursors.has(cursor) || cursors.size >= MANAGED_MCP_MAX_TOOLS_PER_SERVER) {
        throw new ManagedMcpGatewayError("MCP tool pagination did not terminate", "managed_mcp_catalog_invalid");
      }
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return tools;
}

/**
 * Told what the server said about itself in `initialize` (sanitized), once the handshake succeeds.
 * The catalogue writers store it with the tools (`server_info`), so the add flow can pre-fill the
 * App's profile from a signed-in handshake (list-02).
 */
export type McpServerInfoObserver = (info: McpStoredServerInfo) => void;

export async function listManagedMcpTools(
  endpoint: string,
  headers: Record<string, string>,
  onServerInfo?: McpServerInfoObserver,
): Promise<ManagedMcpToolCatalogEntry[]> {
  return withClient(endpoint, headers, async (client, signal) => {
    return collectManagedMcpTools(client, signal);
  }, undefined, "none", onServerInfo);
}

/** The sign-in step an OAuth request belongs to, from its URL and method only. */
export type ManagedMcpOAuthStartStep =
  | "discovery_resource"
  | "discovery_authorization_server"
  | "registration"
  | "token"
  | "authorization"
  | "other";

/**
 * One request `auth()` made while starting a sign-in, as `observeOAuthStart` saw it. Only the
 * upstream host, the HTTP status, a network error code and, for a refused registration, the OAuth
 * `error` code from a fixed list; never a URL path, query, body or header.
 */
export type ManagedMcpOAuthStartRequest = {
  step: ManagedMcpOAuthStartStep;
  host: string;
  status?: number;
  /** The fetch itself failed (no HTTP answer); `networkCode` when the error had one. */
  fetchFailed?: true;
  /** Answered with a redirect, which Raft does not follow (createSafeFetch's `redirect: "error"`). */
  redirected?: true;
  networkCode?: string;
  /** Refused by Raft before sending: the URL was not an allowed public HTTPS address. */
  refusedByPolicy?: true;
  oauthError?: string;
  /** The exact error the fetch rejected with, so the classifier can tell it was this request's. */
  error?: unknown;
};

/** Where starting a sign-in failed, as `managedMcpFailureTraceAttrs` records it. */
export type ManagedMcpOAuthStartFailure = {
  step: ManagedMcpOAuthStartStep | "unknown";
  host?: string;
  status?: number;
  networkCode?: string;
  redirected?: true;
  oauthError?: string;
};

// RFC 6749 §5.2 / RFC 6750 (STANDARD_OAUTH_ERROR_CODES) and RFC 7591 §3.2.2 registration errors, and
// the other codes the SDK knows. Any other `error` value is recorded as `oauth_error`.
const KNOWN_OAUTH_ERROR_CODES = new Set([
  ...STANDARD_OAUTH_ERROR_CODES,
  "invalid_redirect_uri", "invalid_client_metadata", "invalid_software_statement", "unapproved_software_statement",
  "unsupported_response_type", "unsupported_token_type", "invalid_target", "method_not_allowed", "too_many_requests",
]);
const MAX_OAUTH_ERROR_BODY_BYTES = 16 * 1024;
const UPSTREAM_HOST = /^[a-z0-9.-]{1,253}$/u;

function oauthStartStepOf(url: URL, init: RequestInit | undefined): ManagedMcpOAuthStartStep {
  if (url.pathname.includes("/.well-known/oauth-protected-resource")) return "discovery_resource";
  if (url.pathname.includes("/.well-known/oauth-authorization-server") || url.pathname.includes("/.well-known/openid-configuration")) {
    return "discovery_authorization_server";
  }
  if ((init?.method ?? "GET").toUpperCase() === "POST") {
    // The SDK posts the token request as a form and the registration (RFC 7591) as JSON.
    return init?.body instanceof URLSearchParams ? "token" : "registration";
  }
  return "other";
}

/** The `error` code of a refused registration's body, from a fixed list. Reads a copy; keeps nothing else. */
async function registrationOAuthErrorOf(response: Response): Promise<string | undefined> {
  try {
    const text = await response.clone().text();
    if (text.length > MAX_OAUTH_ERROR_BODY_BYTES) return undefined;
    const code = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (typeof code !== "string") return undefined;
    return KNOWN_OAUTH_ERROR_CODES.has(code) ? code : "oauth_error";
  } catch {
    return undefined;
  }
}

/**
 * Wraps the fetch `auth()` uses to start a sign-in and notes each request's step and outcome. The
 * SDK swallows discovery failures (a network error, a 404) and moves on, and turns a registration
 * refusal with a code it does not know (RFC 7591 `invalid_redirect_uri`) into a `ServerError`, so
 * the error it finally throws does not say which request failed or why. Every request passes
 * through unchanged.
 */
export function observeOAuthStart(fetchFn: typeof globalThis.fetch): {
  fetch: typeof globalThis.fetch;
  requests: () => readonly ManagedMcpOAuthStartRequest[];
} {
  const requests: ManagedMcpOAuthStartRequest[] = [];
  const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    let url: URL | null = null;
    try {
      url = new URL(input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url);
    } catch {
      return fetchFn(input, init);
    }
    const host = url.hostname.toLowerCase();
    const request: ManagedMcpOAuthStartRequest = {
      step: oauthStartStepOf(url, init),
      host: UPSTREAM_HOST.test(host) ? host : "other",
    };
    requests.push(request);
    try {
      const response = await fetchFn(input, init);
      request.status = response.status;
      if (request.step === "registration" && !response.ok) {
        const oauthError = await registrationOAuthErrorOf(response);
        if (oauthError) request.oauthError = oauthError;
      }
      return response;
    } catch (error) {
      request.error = error;
      if (error instanceof ManagedMcpGatewayError && (error.code === "managed_mcp_endpoint_blocked" || error.code === "managed_mcp_endpoint_invalid")) {
        request.refusedByPolicy = true;
      } else if (isRefusedRedirect(error)) {
        request.redirected = true;
      } else {
        request.fetchFailed = true;
        const code = networkErrorCode(error);
        if (code) request.networkCode = code;
      }
      throw error;
    }
  }) as typeof globalThis.fetch;
  return { fetch, requests: () => requests };
}

// undici's rejection of a redirect under `redirect: "error"`: `TypeError("fetch failed")` caused by
// `Error("unexpected redirect")`, with no code. Only that fixed text is matched.
function isRefusedRedirect(error: unknown): boolean {
  return error instanceof TypeError && error.cause instanceof Error && error.cause.message === "unexpected redirect";
}

/**
 * Raft's own refusal raised inside `auth()` by the provider's storage (a `managed_mcp_*` code that is
 * not the gateway's, e.g. `managed_mcp_oauth_persist_failed` when the lease or Connection changed):
 * not the provider's failure, so it is passed on as it is.
 */
function isRaftRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ManagedMcpGatewayError) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.startsWith("managed_mcp_");
}

function failureOf(request: ManagedMcpOAuthStartRequest | undefined, step?: ManagedMcpOAuthStartFailure["step"]): ManagedMcpOAuthStartFailure {
  if (!request) return { step: step ?? "unknown" };
  return {
    step: step ?? request.step,
    host: request.host,
    ...(request.status !== undefined ? { status: request.status } : {}),
    ...(request.networkCode ? { networkCode: request.networkCode } : {}),
    ...(request.redirected ? { redirected: true as const } : {}),
    ...(request.oauthError ? { oauthError: request.oauthError } : {}),
  };
}

function startError(
  message: string,
  code: ManagedMcpGatewayError["code"],
  cause: unknown,
  failure: ManagedMcpOAuthStartFailure,
): ManagedMcpGatewayError {
  const error = new ManagedMcpGatewayError(message, code, { cause });
  error.oauthStart = failure;
  return error;
}

// The SDK's own discovery errors, matched on their fixed opening words only.
const DISCOVERY_FAILURE = /^HTTP \d{3} trying to load/u;

function isSchemaOrJsonError(error: unknown): boolean {
  return error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError");
}

/**
 * Why starting a sign-in failed, by the step that failed: discovery (the protected resource or
 * authorization server metadata could not be read), registration (the provider refused automatic
 * client registration, RFC 7591), the authorization request, or the network. `requests` is what
 * `observeOAuthStart` saw; without it only the error is read. The original error is the cause.
 *
 * Providers such as Google publish neither a registration endpoint nor client metadata document
 * support, so automatic registration cannot work there; the SDK reports that only as a plain Error
 * with this wording, which the test pins against the SDK.
 */
export function managedMcpOAuthStartError(
  error: unknown,
  requests: readonly ManagedMcpOAuthStartRequest[] = [],
): ManagedMcpGatewayError {
  const last = requests.at(-1);
  if (error instanceof ManagedMcpGatewayError && error.code === "managed_mcp_endpoint_blocked") {
    error.oauthStart ??= failureOf(last);
    return error;
  }
  if (error instanceof Error && error.message.includes("does not support dynamic client registration")) {
    return startError(
      "This MCP server does not support automatic client registration; register an OAuth client with the provider and enter it",
      "managed_mcp_oauth_client_registration_unsupported",
      error,
      failureOf(undefined, "registration"),
    );
  }
  // A request whose fetch rejected with exactly this error: it got no HTTP answer.
  const failedFetch = [...requests].reverse().find((request) => request.error !== undefined && request.error === error);
  if (failedFetch?.refusedByPolicy) {
    return startError(
      "The MCP server's sign-in settings point to an address Raft may not contact (it must be a public HTTPS URL)",
      "managed_mcp_oauth_discovery_failed",
      error,
      failureOf(failedFetch),
    );
  }
  if (failedFetch?.fetchFailed) {
    return startError(
      failedFetch.networkCode
        ? `The sign-in provider could not be reached (${failedFetch.networkCode})`
        : "The sign-in provider could not be reached",
      "managed_mcp_unreachable",
      error,
      failureOf(failedFetch),
    );
  }
  if (failedFetch?.redirected) {
    return startError(
      failedFetch.step === "registration"
        ? "The sign-in provider answered automatic client registration with a redirect, which Raft does not follow; register an OAuth client with the provider and enter it"
        : "This MCP server's OAuth metadata answered with a redirect, which Raft does not follow",
      failedFetch.step === "registration" ? "managed_mcp_oauth_registration_rejected" : "managed_mcp_oauth_discovery_failed",
      error,
      failureOf(failedFetch),
    );
  }
  // A connection that broke while the SDK read an answer's body (outside the fetch): undici's
  // `TypeError("terminated")` with a network cause such as UND_ERR_SOCKET or UND_ERR_BODY_TIMEOUT.
  const bodyNetworkCode = error instanceof TypeError ? networkErrorCode(error) : null;
  if (bodyNetworkCode) {
    return startError(
      `The sign-in provider could not be reached (${bodyNetworkCode})`,
      "managed_mcp_unreachable",
      error,
      { ...failureOf(last), networkCode: bodyNetworkCode },
    );
  }
  const asDiscovery = requests.filter((request) => request.step === "discovery_authorization_server");
  // Metadata is known when a discovery request got it, or when none was made: auth() then used the
  // provider's cached discovery state (a retry on an existing Connection) and posted to its endpoint.
  const asMetadataFound = asDiscovery.length === 0
    || asDiscovery.some((request) => request.status !== undefined && request.status >= 200 && request.status <= 299);
  if (last?.step === "registration") {
    // A registration the provider answered with an OAuth error, or any HTTP error once metadata named
    // the registration endpoint: the provider refused it.
    if (last.oauthError || (asMetadataFound && last.status !== undefined && (last.status < 200 || last.status > 299))) {
      return startError(
        last.oauthError
          ? `The sign-in provider refused automatic client registration (${last.oauthError}); register an OAuth client with the provider and enter it`
          : `The sign-in provider refused automatic client registration (HTTP ${last.status}); register an OAuth client with the provider and enter it`,
        "managed_mcp_oauth_registration_rejected",
        error,
        failureOf(last),
      );
    }
    if (asMetadataFound && isSchemaOrJsonError(error)) {
      return startError(
        "The sign-in provider answered automatic client registration with something Raft could not read; register an OAuth client with the provider and enter it",
        "managed_mcp_oauth_registration_rejected",
        error,
        failureOf(last),
      );
    }
    // No authorization server metadata was found, so the SDK guessed `/register` on its origin.
    if (!asMetadataFound && last.status !== undefined && (last.status < 200 || last.status > 299)) {
      const networkFailure = asDiscovery.find((request) => request.fetchFailed);
      if (networkFailure) {
        return startError(
          networkFailure.networkCode
            ? `The sign-in provider could not be reached (${networkFailure.networkCode})`
            : "The sign-in provider could not be reached",
          "managed_mcp_unreachable",
          error,
          failureOf(networkFailure),
        );
      }
      return startError(
        "This MCP server's OAuth authorization server metadata could not be found; check the URL, or ask the provider whether it supports OAuth sign-in",
        "managed_mcp_oauth_discovery_failed",
        error,
        failureOf(asDiscovery.at(-1) ?? last, "discovery_authorization_server"),
      );
    }
  }
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Incompatible auth server")) {
    return startError(
      "The sign-in provider does not support the sign-in Raft uses (authorization code with PKCE S256); register an OAuth client or contact the provider",
      "managed_mcp_oauth_setup_failed",
      error,
      failureOf(undefined, "authorization"),
    );
  }
  if (message.startsWith("Protected resource ")) {
    return startError(
      "This MCP server's OAuth metadata names a different resource than its URL",
      "managed_mcp_oauth_discovery_failed",
      error,
      failureOf([...requests].reverse().find((request) => request.step === "discovery_resource"), "discovery_resource"),
    );
  }
  const lastIsDiscovery = last?.step === "discovery_resource" || last?.step === "discovery_authorization_server";
  if (DISCOVERY_FAILURE.test(message) || (lastIsDiscovery && isSchemaOrJsonError(error))) {
    const failed = lastIsDiscovery && last.status !== undefined && (last.status < 200 || last.status > 299);
    const status = failed ? last.status : httpStatusOf(error);
    return startError(
      status !== null && status !== undefined
        ? `This MCP server's OAuth metadata could not be read (HTTP ${status})`
        : "This MCP server's OAuth metadata is invalid",
      "managed_mcp_oauth_discovery_failed",
      error,
      lastIsDiscovery ? failureOf(last) : { step: "discovery_authorization_server", ...(status ? { status } : {}) },
    );
  }
  // A step whose request the provider answered with an error, else after the last request (saving
  // what it returned, building the authorization URL).
  const lastFailed = last?.status !== undefined && (last.status < 200 || last.status > 299);
  return startError(
    "MCP OAuth sign-in could not be started; check the client configuration and provider requirements",
    "managed_mcp_oauth_setup_failed",
    error,
    lastFailed ? failureOf(last) : { step: "unknown" },
  );
}

export async function startManagedMcpOAuth(
  endpoint: string,
  provider: OAuthClientProvider,
  /** Tests only: answers discovery in place of the network. */
  fetchFn?: typeof fetch,
): Promise<"AUTHORIZED" | "REDIRECT"> {
  const url = validateManagedMcpEndpoint(endpoint);
  const safeFetch = createSafeFetch({ reportPolicyRefusal: true });
  const observed = observeOAuthStart(fetchFn ?? safeFetch.fetch);
  try {
    // The client's scope, when set, is the whole request. Raft's provider decides it for a
    // registered client (its fixed scope) and for dynamic registration or CIMD (the server's
    // scopes, with `offline_access` when the authorization server offers it); without a scope the
    // SDK falls back to the server's full scopes_supported.
    const scope = provider instanceof ManagedMcpOAuthProvider
      ? await provider.signInScope(() => discoverOAuthServerInfo(url, { fetchFn: observed.fetch }))
      : provider.clientMetadata.scope;
    return await auth(provider, { serverUrl: url, scope, fetchFn: observed.fetch });
  } catch (error) {
    if (isRaftRefusal(error)) throw error;
    throw managedMcpOAuthStartError(error, observed.requests());
  } finally {
    await safeFetch.close().catch(() => undefined);
  }
}

/**
 * What a sign-in's token response said besides the tokens, for the account's label. The SDK parses
 * the response with a stripping schema (only `access_token`, `id_token`, `scope` and the like
 * survive into `saveTokens`), so a provider field such as Notion's `workspace_name` is read here
 * from a copy of the raw answer. Only named display fields are kept, never a token.
 */
export type ManagedMcpOAuthTokenResponseFields = {
  workspaceName?: string;
};

const MAX_TOKEN_RESPONSE_COPY_BYTES = 64 * 1024;

function isAuthorizationCodeRequest(init: RequestInit | undefined): boolean {
  return init?.method === "POST" && init.body instanceof URLSearchParams && init.body.get("grant_type") === "authorization_code";
}

/**
 * Wraps a fetch to read the display fields of a successful `grant_type=authorization_code` token
 * answer from a copy of it. Every request and response passes through unchanged; a copy that can't
 * be read leaves the fields empty.
 */
export function observeOAuthTokenResponse(fetchFn: typeof globalThis.fetch): {
  fetch: typeof globalThis.fetch;
  fields: () => ManagedMcpOAuthTokenResponseFields;
} {
  let fields: ManagedMcpOAuthTokenResponseFields = {};
  const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const response = await fetchFn(input, init);
    if (!isAuthorizationCodeRequest(init) || !response.ok) return response;
    try {
      const text = await response.clone().text();
      if (Buffer.byteLength(text, "utf8") <= MAX_TOKEN_RESPONSE_COPY_BYTES) {
        const parsed = JSON.parse(text) as unknown;
        const workspaceName = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).workspace_name : undefined;
        fields = typeof workspaceName === "string" ? { workspaceName } : {};
      }
    } catch {
      fields = {};
    }
    return response;
  }) as typeof globalThis.fetch;
  return { fetch, fields: () => fields };
}

export async function completeManagedMcpOAuth(
  endpoint: string,
  provider: OAuthClientProvider,
  authorizationCode: string,
  /** Tests only: answers discovery and the token endpoint in place of the network. */
  fetchFn?: typeof fetch,
): Promise<ManagedMcpOAuthTokenResponseFields | void> {
  const url = validateManagedMcpEndpoint(endpoint);
  const safeFetch = createSafeFetch({ reportPolicyRefusal: true });
  const observed = observeOAuthTokenResponse(fetchFn ?? safeFetch.fetch);
  try {
    const result = await auth(provider, { serverUrl: url, authorizationCode, fetchFn: observed.fetch });
    if (result !== "AUTHORIZED") {
      throw new ManagedMcpGatewayError("MCP OAuth did not complete", "managed_mcp_oauth_required");
    }
    return observed.fields();
  } catch (error) {
    if (error instanceof ManagedMcpGatewayError) throw error;
    throw new ManagedMcpGatewayError(
      "MCP OAuth token exchange failed; check the client configuration and reconnect",
      "managed_mcp_unreachable",
      { cause: error },
    );
  } finally {
    await safeFetch.close().catch(() => undefined);
  }
}

const USERINFO_TIMEOUT_MS = 5_000;
const USERINFO_MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * One OIDC userinfo request after a sign-in, for the account's label only: GET with the new access
 * token, through the SSRF-safe fetch (https, public addresses only, no redirects), 5 s overall,
 * 64 KiB. Null on any failure or a non-JSON answer (a signed `application/jwt` one included):
 * the label is optional, so this never fails the sign-in. The answer's claims are display text,
 * never authentication.
 */
export async function fetchManagedMcpOAuthUserinfo(
  userinfoEndpoint: string,
  accessToken: string,
  /** Tests only: answers in place of the network. */
  fetchFn?: typeof fetch,
): Promise<Record<string, unknown> | null> {
  const safeFetch = createSafeFetch({ timeoutMs: USERINFO_TIMEOUT_MS, maxResponseBytes: USERINFO_MAX_RESPONSE_BYTES });
  const controller = new AbortController();
  const timeout = setClockTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
  try {
    // Checked here too, so a test fetch gets the same refusal as the real one.
    validateManagedMcpEndpoint(userinfoEndpoint);
    const response = await (fetchFn ?? safeFetch.fetch)(userinfoEndpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/(?:[\w.+-]+\+)?json\b/iu.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > USERINFO_MAX_RESPONSE_BYTES) return null;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  } finally {
    clearClockTimeout(timeout);
    await safeFetch.close().catch(() => undefined);
  }
}

export async function listManagedMcpOAuthTools(
  endpoint: string,
  provider: OAuthClientProvider,
  onServerInfo?: McpServerInfoObserver,
): Promise<ManagedMcpToolCatalogEntry[]> {
  return withClient(endpoint, {}, async (client, signal) => {
    return collectManagedMcpTools(client, signal);
  }, provider, "none", onServerInfo);
}

export async function callManagedMcpTool(input: {
  endpoint: string;
  headers: Record<string, string>;
  name: string;
  arguments: Record<string, unknown>;
}): Promise<ManagedMcpCallResult> {
  return withClient(input.endpoint, input.headers, async (client, signal) => normalizeCallResult(
    await client.callTool({ name: input.name, arguments: input.arguments }, undefined, { signal, timeout: MCP_TIMEOUT_MS }),
  ));
}

export async function callManagedMcpOAuthTool(input: {
  endpoint: string;
  provider: OAuthClientProvider;
  name: string;
  arguments: Record<string, unknown>;
}): Promise<ManagedMcpCallResult> {
  return withClient(input.endpoint, {}, async (client, signal) => normalizeCallResult(
    await client.callTool({ name: input.name, arguments: input.arguments }, undefined, { signal, timeout: MCP_TIMEOUT_MS }),
  ), input.provider);
}
