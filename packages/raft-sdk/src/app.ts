// `@botiverse/raft-sdk/app` (RFC 079 1c): the client a Raft App uses with a
// person's Login with Raft access token. Login proves who the person is;
// every Server-related request names its Server and Raft checks it live
// (RFC 079 §5.4, §5.5). So the top-level client reads only identity and the
// list of Servers, and every Server request goes through `forServer(id)`,
// which adds `server_id` itself: a request without a Server cannot be
// written (§8.2 item 3). Nothing is cached here: roles and membership come
// from Raft on every call (§8.2 item 2). Nothing here is exported from the
// package root or from `./agent`.
//
// Experimental: RFC 079 is still settling, so the shape may change in a minor
// release until account mode ships.
import { fetchWithoutRedirect } from "@botiverse/raft-shared/src/fetchWithoutRedirect";
import { asServerId, type ServerId } from "@botiverse/raft-shared/src/brandedIds";
import { showableRefusalSentence } from "@botiverse/raft-shared/src/refusal";
import { LOOPBACK_HOSTS, RaftAppError, type RaftAppErrorCode } from "./appError";
import { smallJsonRefusalBody } from "./refusalBody";

export { RaftAppError, type RaftAppErrorCode, type ServerId };

// RFC 086 §5.3: opening a card form's sealed SecretInput values, and sealing
// them as a client does. Pure functions, no client involved; the one
// implementation is shared's (the web seals with the same module), inlined
// with jose like the rest of shared.
export {
  createSealedInputsMemory, openSealedInputs, sealedInputsBinding, sealInputs,
  type OpenSealedInputsOptions, type OpenSealedInputsResult, type SealedInputsBinding, type SealedInputsBindingInputs,
  type SealedInputsDelivery, type SealedInputsPrivateJwk, type SealedInputsPublicJwk, type SealedInputsRefusal, type SealInputsOptions,
} from "@botiverse/raft-shared/src/sealedInputs";

// #proj-workspace:#358: App-entry auto sign-in when opened inside Raft Desktop / Mobile (`Raft-Host`).
export {
  appendVaryHeader,
  createRaftHostAutoSignIn,
  DEFAULT_RAFT_HOST_GUARD_COOKIE,
  DEFAULT_RAFT_HOST_GUARD_MAX_AGE_SECONDS,
  isRaftHostCancelledCallback,
  parseRaftHost,
  RAFT_HOST_HEADER,
  RAFT_HOST_PLATFORMS,
  type RaftHostAutoSignIn,
  type RaftHostAutoSignInDecision,
  type RaftHostAutoSignInOptions,
  type RaftHostContinueReason,
  type RaftHostHeaders,
  type RaftHostLoginContext,
  type RaftHostNodeRequestLike,
  type RaftHostNodeResponseLike,
  type RaftHostPlatform,
  type RaftHostRequestLike,
} from "./hostAutoSignIn";

/** The public Raft API origin the Raft Apps guide gives. */
const DEFAULT_BASE_URL = "https://api.raft.build";

// A Server id exactly as Raft returns it. The server refuses anything else
// (a slug, upper case) with its one 403; the SDK refuses it before asking.
const SERVER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The longest wait the client reports: Raft's windows are a minute; a larger value is a proxy's or junk. */
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * Retry-After as whole seconds, 1 to MAX_RETRY_AFTER_SECONDS: delta-seconds
 * or an HTTP date; 1 when it is missing or unreadable, so a caller always has
 * a wait it can hand to setTimeout.
 */
function retryAfterSecondsOf(header: string | null): number {
  const value = header?.trim() ?? "";
  let seconds = Number.NaN;
  if (/^\d+$/.test(value)) seconds = Number(value);
  else if (value !== "") seconds = Math.ceil((Date.parse(value) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return 1;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, seconds));
}

export interface CreateRaftAppClientOptions {
  /** The person's (or agent's) Login with Raft access token. Never logged or put in an error. */
  accessToken: string;
  /** Raft API origin. Defaults to `https://api.raft.build`; a trailing slash is fine. */
  baseUrl?: string;
  /** fetch implementation (tests, proxies, timeouts). Defaults to the global fetch. */
  fetch?: typeof fetch;
}

/**
 * Open: Raft may add roles. Treat a role you don't know as least-privileged
 * (below `guest`), never as one you do.
 */
export type RaftAppServerRole = "owner" | "admin" | "member" | "guest" | (string & {});

/** Open: Raft may add principal kinds. Treat one you don't know as neither a person nor an agent. */
export type RaftAppPrincipalType = "human" | "agent" | (string & {});

/** A Server as `servers()` and `membership()` return it: exactly these four fields, read live. */
export interface RaftAppServer {
  /** The id to pass to `forServer`. */
  id: ServerId;
  /** For display and links only; never accepted where a Server is named. */
  slug: string;
  name: string;
  /** This person's (or agent's) role on the Server right now. */
  role: RaftAppServerRole;
}

export interface RaftAppServerList {
  /** The Servers where this person can use this app. A server-mode login lists at most its own. */
  servers: RaftAppServer[];
}

/** Who logged in. Server claims are left out: read them per Server through `forServer`. */
export interface RaftAppUserInfo {
  /** The account id: the only identity to key data on (RFC 079 §5.2). */
  sub: string;
  type: RaftAppPrincipalType;
  /** The handle. */
  preferred_username: string;
  name: string;
  avatar_url: string | null;
  picture: string | null;
  description: string | null;
  /** Present only when the login holds the `email` scope. Never authorizes anything. */
  email?: string;
  email_verified?: boolean;
  /** The scopes this token holds, space-separated. */
  scope: string;
  client_id: string;
  client_name: string;
}

export interface RaftAppServerInfo {
  id: ServerId;
  slug: string;
  name: string;
  avatar_url: string | null;
  picture: string | null;
  /** Absent means unknown: never grant a paid entitlement on it, never show a paid wall on it. */
  is_paid?: boolean;
  /** Absent means unknown, as for `is_paid`. */
  plan_tier?: "free" | "paid";
}

export interface RaftAppAgent {
  id: string;
  handle: string;
  display_name: string | null;
  avatar_url: string | null;
  picture: string | null;
}

export interface RaftAppAgentList {
  agents: RaftAppAgent[];
}

/** Reads that name no Server. There is no Server method and no way to pass a Server here. */
export interface RaftAppClient {
  /** `GET /api/oauth/userinfo`: who logged in. */
  userinfo(): Promise<RaftAppUserInfo>;
  /** `GET /api/oauth/servers`: the Servers where this person can use this app. */
  servers(): Promise<RaftAppServerList>;
  /**
   * A client for one Server. `serverId` is a Server id as `servers()`
   * returns it, never a slug; anything else throws `invalid_server_id`
   * before any request.
   */
  forServer(serverId: string): RaftAppServerClient;
}

/** Reads on one Server. Each request names it as `server_id`, and Raft checks it live. */
export interface RaftAppServerClient {
  readonly serverId: ServerId;
  /** `GET /api/oauth/serverinfo?server_id=`: the Server's public profile. */
  serverinfo(): Promise<RaftAppServerInfo>;
  /** `GET /api/oauth/membership?server_id=`: this person's live role there. */
  membership(): Promise<RaftAppServer>;
  /** `GET /api/oauth/agents?server_id=`: the Server's agents. Needs the `agent:read` scope. */
  agents(): Promise<RaftAppAgentList>;
}

export function createRaftAppClient(options: CreateRaftAppClientOptions): RaftAppClient {
  const accessToken = options?.accessToken;
  if (typeof accessToken !== "string" || accessToken.length === 0 || /\s/.test(accessToken)) {
    throw new RaftAppError("invalid_options", "accessToken must be the Login with Raft access token");
  }
  const base = requireBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  if (options.fetch === undefined && typeof globalThis.fetch !== "function") {
    throw new RaftAppError("invalid_options", "No global fetch in this runtime; pass options.fetch");
  }
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function get(endpoint: Endpoint, serverId?: ServerId): Promise<unknown> {
    const url = new URL(`${base}/api/oauth/${endpoint}`);
    if (serverId !== undefined) url.searchParams.set("server_id", serverId);
    const where = `/api/oauth/${endpoint}`;
    let response: Response;
    try {
      // These endpoints never redirect; following one would carry the token elsewhere.
      response = await fetchWithoutRedirect(doFetch, url.toString(), {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      });
    } catch (cause) {
      throw new RaftAppError("network_error", `Could not reach Raft for ${where}`, null, { cause });
    }
    if (!response.ok) throw await refusal(response, where, serverId === undefined ? [accessToken] : [accessToken, serverId]);
    try {
      return await response.json();
    } catch {
      throw invalidResponse(where);
    }
  }

  const client: RaftAppClient = {
    async userinfo() {
      return parseUserInfo(await get("userinfo"));
    },
    async servers() {
      const body = await get("servers");
      const list = isRecord(body) ? body.servers : undefined;
      if (!Array.isArray(list)) throw invalidResponse("/api/oauth/servers");
      return { servers: list.map((entry) => parseServer(entry, "/api/oauth/servers")) };
    },
    forServer(serverId) {
      if (typeof serverId !== "string" || !SERVER_ID_RE.test(serverId)) {
        throw new RaftAppError(
          "invalid_server_id",
          "forServer needs a Server id as servers() returns it (a lowercase UUID); a slug or name is never accepted",
        );
      }
      const id = asServerId(serverId);
      return Object.freeze({
        serverId: id,
        async serverinfo() {
          return parseServerInfo(await get("serverinfo", id), id);
        },
        async membership() {
          const server = parseServer(await get("membership", id), "/api/oauth/membership");
          if (server.id !== id) throw invalidResponse("/api/oauth/membership");
          return server;
        },
        async agents() {
          const body = await get("agents", id);
          const list = isRecord(body) ? body.agents : undefined;
          if (!Array.isArray(list)) throw invalidResponse("/api/oauth/agents");
          return { agents: list.map(parseAgent) };
        },
      });
    },
  };
  return Object.freeze(client);
}

type Endpoint = "userinfo" | "servers" | "serverinfo" | "membership" | "agents";

function requireBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RaftAppError("invalid_options", "baseUrl must be an absolute HTTP(S) URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RaftAppError("invalid_options", "baseUrl must use HTTPS");
  }
  // The access token goes on every request: plain HTTP only to this machine
  // (a local dev server), never across a network.
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new RaftAppError("invalid_options", "baseUrl must use HTTPS (plain HTTP only for localhost, 127.0.0.1 or [::1])");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new RaftAppError("invalid_options", "baseUrl must not carry credentials, a query or a fragment");
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/**
 * Raft's own words for a refusal: the body's `error` when it is a sentence,
 * else its OAuth `error_description` (where `error` is a code, as in
 * `server_access_denied`); one showable line (showableRefusalSentence), else
 * null. Nothing else of the body is read. A sentence holding the access
 * token or the id of the Server asked about is dropped.
 */
async function refusalWords(response: Response, withheld: readonly string[]): Promise<{ sentence: string | null; code: unknown }> {
  const body = await smallJsonRefusalBody(response);
  if (!isRecord(body)) return { sentence: null, code: undefined };
  const sentence = showableRefusalSentence(body.error, withheld) ?? showableRefusalSentence(body.error_description, withheld);
  return { sentence, code: body.error };
}

// The body is read only for Raft's sentence and the 403's error code
// (refusalWords); the message is that sentence, then the status and what to do.
async function refusal(response: Response, where: string, withheld: readonly string[]): Promise<RaftAppError> {
  const { status } = response;
  const { sentence, code } = await refusalWords(response, withheld);
  if (status === 401) {
    return new RaftAppError("unauthorized", sentence
      ? `${sentence} (401 for ${where}): log in again`
      : `Raft refused the access token (401) for ${where}: log in again`, status);
  }
  if (status === 400) {
    return new RaftAppError("invalid_request", sentence
      ? `${sentence} (400 for ${where})`
      : `Raft found the request to ${where} malformed (400)`, status);
  }
  if (status === 429) {
    const retryAfterSeconds = retryAfterSecondsOf(response.headers.get("retry-after"));
    const wait = `Retry in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}`;
    return new RaftAppError(
      "rate_limited",
      sentence ? `${sentence} (429 for ${where}). ${wait}` : `Raft is rate-limiting requests to ${where} (429). ${wait}`,
      status,
      { retryAfterSeconds },
    );
  }
  // refusal-ok: OAuth error envelope: `error` is the code (server_access_denied), its words are `error_description`.
  if (status === 403 && code === "server_access_denied") {
    return new RaftAppError(
      "server_access_denied",
      sentence
        ? `${sentence} (403 server_access_denied for ${where})`
        : `This access token cannot be used for ${where} on that Server (403 server_access_denied)`,
      status,
    );
  }
  return new RaftAppError("http_error", sentence ? `${sentence} (HTTP ${status} for ${where})` : `Raft answered HTTP ${status} for ${where}`, status);
}

function invalidResponse(where: string): RaftAppError {
  return new RaftAppError("invalid_response", `Raft's answer to ${where} is not the documented shape`, null);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Roles and principal types are open vocabularies: any non-empty string passes
// through, so a value Raft adds later does not fail the whole call.
function isOpenValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// The producing adapter for ServerId: a value is branded only after it has
// the shape of a Server id.
function serverIdFrom(value: unknown, where: string): ServerId {
  if (typeof value !== "string" || !SERVER_ID_RE.test(value)) throw invalidResponse(where);
  return asServerId(value);
}

function parseServer(value: unknown, where: string): RaftAppServer {
  if (!isRecord(value) || typeof value.slug !== "string" || typeof value.name !== "string" || !isOpenValue(value.role)) {
    throw invalidResponse(where);
  }
  return { id: serverIdFrom(value.id, where), slug: value.slug, name: value.name, role: value.role };
}

function parseServerInfo(value: unknown, expected: ServerId): RaftAppServerInfo {
  const where = "/api/oauth/serverinfo";
  if (!isRecord(value) || typeof value.slug !== "string" || typeof value.name !== "string") throw invalidResponse(where);
  const id = serverIdFrom(value.id, where);
  if (id !== expected) throw invalidResponse(where);
  return {
    id,
    slug: value.slug,
    name: value.name,
    avatar_url: str(value.avatar_url),
    picture: str(value.picture),
    ...(typeof value.is_paid === "boolean" ? { is_paid: value.is_paid } : {}),
    ...(value.plan_tier === "free" || value.plan_tier === "paid" ? { plan_tier: value.plan_tier } : {}),
  };
}

// Projects identity only: server_id, server_slug and server_role are dropped.
function parseUserInfo(value: unknown): RaftAppUserInfo {
  if (
    !isRecord(value)
    || typeof value.sub !== "string"
    || value.sub.length === 0
    || !isOpenValue(value.type)
    || typeof value.preferred_username !== "string"
    || typeof value.name !== "string"
    || typeof value.scope !== "string"
    || typeof value.client_id !== "string"
    || typeof value.client_name !== "string"
  ) {
    throw invalidResponse("/api/oauth/userinfo");
  }
  return {
    sub: value.sub,
    type: value.type,
    preferred_username: value.preferred_username,
    name: value.name,
    avatar_url: str(value.avatar_url),
    picture: str(value.picture),
    description: str(value.description),
    ...(typeof value.email === "string" ? { email: value.email } : {}),
    ...(typeof value.email_verified === "boolean" ? { email_verified: value.email_verified } : {}),
    scope: value.scope,
    client_id: value.client_id,
    client_name: value.client_name,
  };
}

function parseAgent(value: unknown): RaftAppAgent {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.handle !== "string") {
    throw invalidResponse("/api/oauth/agents");
  }
  return {
    id: value.id,
    handle: value.handle,
    display_name: str(value.display_name),
    avatar_url: str(value.avatar_url),
    picture: str(value.picture),
  };
}
