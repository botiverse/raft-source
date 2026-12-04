// Server-side auto sign-in for Raft Apps opened from Raft Desktop or Mobile
// (#proj-workspace:#358).
//
// When a person opens an App from a Raft App entry — a verified App link card
// in a conversation, or the Apps page on clients that open Apps in-app — Raft
// attaches `Raft-Host: desktop | ios | android` to top-level document
// navigations for that entry's origin (and never to other tabs, subresources,
// or unrelated sites). An unauthenticated App server that sees this header can
// redirect straight into its normal Login with Raft route: Raft intercepts the
// authorize request, approves silently if the person already consented, or
// shows its consent sheet on first use (and returns `returnUrl?error=access_denied`,
// plus `state` if sent, on cancel).
//
// Loop prevention lives in five checks enforced here:
// 1. A short-lived first-party guard cookie set before redirecting (one attempt
//    per window even if cookies/callback fail).
// 2. An explicit logout sets the same guard cookie (`logoutCookie()`), so
//    signing out lands on the normal login screen instead of bouncing back in.
// 3. Any `?error=...` query parameter (including `?error=access_denied` after
//    cancelling consent) never auto-redirects.
// 4. An in-flight OAuth callback (`?code=...&state=...`) never auto-redirects.
// 5. Navigating to the same origin+path as `loginUrl` never redirects to itself.
//
// Pure Web-standard implementation (no Node-only dependencies): runs in
// Cloudflare Workers, Next.js, Hono, Deno, Bun and Node/Express.
import { LOOPBACK_HOSTS, RaftAppError } from "./appError";

/** The HTTP request header Raft sends on document navigations opened from an App entry. */
export const RAFT_HOST_HEADER = "Raft-Host";

/** Known `Raft-Host` header values sent by Raft clients. */
export const RAFT_HOST_PLATFORMS = ["desktop", "ios", "android"] as const;

export type RaftHostPlatform = (typeof RAFT_HOST_PLATFORMS)[number];

/** Default first-party cookie used to prevent auto sign-in loops and preserve explicit logout. */
export const DEFAULT_RAFT_HOST_GUARD_COOKIE = "raft_host_signin_guard";

/** Default guard cookie TTL after an automatic redirect (10 minutes, matching OAuth code lifetime). */
export const DEFAULT_RAFT_HOST_GUARD_MAX_AGE_SECONDS = 600;

const KNOWN_PLATFORMS: ReadonlySet<string> = new Set(RAFT_HOST_PLATFORMS);
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_CTL_RE = /[\x00-\x1f\x7f]/;
const ABSOLUTE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Web `Headers` (including cross-realm / polyfilled instances) or a plain Node/framework header map. */
export type RaftHostHeaders =
  | { get(name: string): string | null }
  | Record<string, string | readonly string[] | undefined>;

/** Minimal request shape accepted by `evaluate` (Web `Request` satisfies this directly). */
export interface RaftHostRequestLike {
  method?: string;
  url: string | URL;
  headers: RaftHostHeaders;
}

/**
 * Duck-typed Node / Express / Connect request (compatible with `node:http`'s
 * `IncomingMessage` and `@types/express`'s `Request` without depending on either).
 */
export interface RaftHostNodeRequestLike {
  method?: string;
  originalUrl?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
  socket?: unknown;
}

/** Duck-typed Node / Express / Connect response (compatible with `http.ServerResponse`). */
export interface RaftHostNodeResponseLike {
  statusCode?: number;
  headersSent?: boolean;
  getHeader?(name: string): number | string | string[] | undefined;
  setHeader(name: string, value: string | string[]): unknown;
  appendHeader?(name: string, value: string | readonly string[]): unknown;
  end(chunk?: unknown): unknown;
}

export interface RaftHostLoginContext {
  request: RaftHostRequestLike;
  url: URL;
  host: RaftHostPlatform;
}

export interface RaftHostAutoSignInOptions {
  /**
   * Where to send an unauthenticated visitor to start Login with Raft: either a
   * fixed relative path (e.g. `"/login/raft"`) or a builder that preserves the
   * current path (e.g. `({ url }) => "/login/raft?next=" + encodeURIComponent(url.pathname + url.search)`).
   * Must be a safe relative path starting with `/` (not `//` or `/\`) or an HTTPS
   * (or loopback HTTP) URL. If you pass `next`, validate it is a same-origin
   * relative path before redirecting after sign-in.
   */
  loginUrl: string | ((context: RaftHostLoginContext) => string);
  /**
   * Whether this request already carries a valid App session. Required for
   * `.handle()` and `.nodeMiddleware()` (unless overridden per middleware call),
   * and required for `.evaluate()` unless `{ isAuthenticated }` is passed on each call.
   */
  isAuthenticated?: (request: RaftHostRequestLike) => boolean | Promise<boolean>;
  /** Optional predicate to skip routes that should never auto-redirect (e.g. `/login`, `/login/*`, `/healthz`). */
  shouldHandle?: (context: RaftHostLoginContext) => boolean;
  /** First-party guard cookie name. Defaults to `raft_host_signin_guard`. */
  cookieName?: string;
  /** Guard cookie `Path` attribute. Defaults to `/`. */
  cookiePath?: string;
  /** Guard cookie `Max-Age` in seconds after an automatic redirect. Defaults to 600 (10 minutes). */
  guardMaxAgeSeconds?: number;
  /**
   * Optional `Max-Age` in seconds for `logoutCookie()`. When omitted, the
   * logout guard is a session cookie (lasts until the browser closes or
   * `clearGuardCookie()` is sent on explicit login).
   */
  logoutMaxAgeSeconds?: number;
  /**
   * Override the cookie `Secure` attribute. When omitted, `Secure` is set for
   * HTTPS and non-loopback hosts, and omitted only for plain loopback HTTP
   * (`localhost`, `127.0.0.1`, `[::1]`) so local development works out of the box.
   */
  secure?: boolean;
}

export type RaftHostContinueReason =
  | "method_not_get"
  | "not_document"
  | "no_raft_host"
  | "skipped"
  | "oauth_error"
  | "oauth_callback"
  | "guard_cookie"
  | "authenticated"
  | "same_as_login_url";

export type RaftHostAutoSignInDecision =
  | {
      action: "redirect";
      host: RaftHostPlatform;
      location: string;
      setCookie: string;
      varyHeader: typeof RAFT_HOST_HEADER;
      headers: Readonly<Record<"Location" | "Set-Cookie" | "Vary" | "Cache-Control", string>>;
      /** Builds a 302 `Response` carrying `Location`, `Set-Cookie`, `Vary: Raft-Host` and `Cache-Control: no-store`. */
      response(): Response;
    }
  | {
      action: "continue";
      host: RaftHostPlatform | null;
      reason: RaftHostContinueReason;
      /**
       * `"Raft-Host"` whenever the response could vary by `Raft-Host` (all GET
       * and HEAD document requests, even when `Raft-Host` was absent, so shared
       * caches never serve a normal browser's page to a Raft host). `null` for
       * other methods and non-document requests.
       */
      varyHeader: typeof RAFT_HOST_HEADER | null;
    };

export interface RaftHostAutoSignIn {
  /**
   * Evaluates one request without touching any framework response object.
   * Requires either `options.isAuthenticated` on `createRaftHostAutoSignIn` or
   * `{ isAuthenticated: boolean }` passed here; otherwise rejects with
   * `RaftAppError("invalid_options")`.
   */
  evaluate(
    request: Request | RaftHostRequestLike,
    override?: { isAuthenticated: boolean },
  ): Promise<RaftHostAutoSignInDecision>;
  /**
   * Wraps a Web Standard `(request: Request, ...args) => Response | Promise<Response>`
   * handler (Cloudflare Workers `(request, env, ctx)`, Next.js, Hono, Deno, Bun).
   * Redirects when triggered; merges `Vary: Raft-Host` onto continued document responses.
   */
  handle<Args extends unknown[]>(
    next: (request: Request, ...args: Args) => Response | Promise<Response>,
  ): (request: Request, ...args: Args) => Promise<Response>;
  /**
   * Node / Express / Connect middleware `(req, res, next)`. Merges
   * `Vary: Raft-Host` on document requests and sends a 302 redirect when triggered.
   * Pass `{ isAuthenticated }` here when your session check reads Express properties
   * like `req.session` or `req.cookies` directly off the framework request object.
   */
  nodeMiddleware<Req extends RaftHostNodeRequestLike = RaftHostNodeRequestLike>(override?: {
    isAuthenticated?: (req: Req) => boolean | Promise<boolean>;
  }): (
    req: Req,
    res: RaftHostNodeResponseLike,
    next: (err?: unknown) => void,
  ) => void;
  /** `Set-Cookie` header value to attach on logout so the visitor stays on the login screen. */
  logoutCookie(options?: { secure?: boolean }): string;
  /** `Set-Cookie` header value to clear the guard cookie after a successful sign-in. */
  clearGuardCookie(options?: { secure?: boolean }): string;
  /** Returns `true` when an OAuth callback URL carries `error=access_denied` (person cancelled Raft's sheet). */
  isCancelledCallback(urlOrSearch: string | URL | URLSearchParams): boolean;
}

function isHeadersGetter(headers: RaftHostHeaders): headers is { get(name: string): string | null } {
  return typeof (headers as { get?: unknown }).get === "function";
}

function readHeader(headers: RaftHostHeaders, name: string, arrayJoin = ", "): string | null {
  if (isHeadersGetter(headers)) {
    const value = headers.get(name);
    return typeof value === "string" ? value : null;
  }
  const target = name.toLowerCase();
  const collected: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) collected.push(item);
    } else {
      collected.push(value as string);
    }
  }
  return collected.length === 0 ? null : collected.join(arrayJoin);
}

/**
 * Reads `Raft-Host` from a request's headers. Returns `"desktop"`, `"ios"` or
 * `"android"` on an exact match (trimmed, ASCII case-insensitive), else `null`.
 */
export function parseRaftHost(headers: RaftHostHeaders): RaftHostPlatform | null {
  const raw = readHeader(headers, RAFT_HOST_HEADER);
  if (raw === null) return null;
  const normalized = raw.trim().toLowerCase();
  return KNOWN_PLATFORMS.has(normalized) ? (normalized as RaftHostPlatform) : null;
}

/**
 * Returns `true` when an OAuth callback URL or query carries `error=access_denied`
 * (the standard OAuth error Raft returns when the person cancels the consent sheet).
 * Callbacks should validate `state` as usual and show the normal sign-in screen
 * rather than an error loop.
 */
export function isRaftHostCancelledCallback(urlOrSearch: string | URL | URLSearchParams): boolean {
  let params: URLSearchParams;
  if (urlOrSearch instanceof URLSearchParams) {
    params = urlOrSearch;
  } else if (urlOrSearch instanceof URL) {
    params = urlOrSearch.searchParams;
  } else if (typeof urlOrSearch === "string") {
    const hashIndex = urlOrSearch.indexOf("#");
    const withoutHash = hashIndex === -1 ? urlOrSearch : urlOrSearch.slice(0, hashIndex);
    const queryIndex = withoutHash.indexOf("?");
    if (queryIndex !== -1) {
      params = new URLSearchParams(withoutHash.slice(queryIndex + 1));
    } else if (withoutHash.includes("://") || withoutHash.startsWith("/")) {
      return false;
    } else {
      params = new URLSearchParams(withoutHash);
    }
  } else {
    return false;
  }
  return params.get("error") === "access_denied";
}

/**
 * Merges a token (default `"Raft-Host"`) into a `Vary` header value without
 * losing existing tokens or duplicating case-insensitively. Preserves `"*"`.
 */
export function appendVaryHeader(
  existing: string | readonly string[] | undefined | null,
  token: string = RAFT_HOST_HEADER,
): string {
  const raw = typeof existing === "string"
    ? existing
    : Array.isArray(existing)
      ? existing.join(", ")
      : "";
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.includes("*")) return "*";
  const lower = token.toLowerCase();
  if (!parts.some((part) => part.toLowerCase() === lower)) parts.push(token);
  return parts.join(", ");
}

function hasGuardCookie(cookieHeader: string | null, cookieName: string): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== cookieName) continue;
    const rawValue = part.slice(eq + 1).trim();
    const unquoted = rawValue.length >= 2 && rawValue.startsWith("\"") && rawValue.endsWith("\"")
      ? rawValue.slice(1, -1).trim()
      : rawValue;
    if (unquoted.length > 0) return true;
  }
  return false;
}

function acceptsHtml(acceptHeader: string): boolean {
  for (const rawEntry of acceptHeader.split(",")) {
    const [rawType, ...params] = rawEntry.split(";");
    const mediaType = rawType?.trim().toLowerCase();
    if (mediaType !== "text/html" && mediaType !== "*/*") continue;
    let zeroWeight = false;
    for (const param of params) {
      const [key, val] = param.split("=");
      if (key?.trim().toLowerCase() === "q" && val !== undefined) {
        const q = Number(val.trim());
        if (Number.isFinite(q) && q <= 0) zeroWeight = true;
      }
    }
    if (!zeroWeight) return true;
  }
  return false;
}

function isDocumentNavigation(headers: RaftHostHeaders): boolean {
  const dest = readHeader(headers, "sec-fetch-dest")?.trim().toLowerCase();
  if (dest && dest !== "document") return false;
  const mode = readHeader(headers, "sec-fetch-mode")?.trim().toLowerCase();
  if (mode && mode !== "navigate") return false;
  const accept = readHeader(headers, "accept");
  if (accept && !acceptsHtml(accept)) return false;
  return true;
}

function parseBareHost(rawHost: string | null | undefined): string | null {
  const trimmed = rawHost?.trim();
  if (!trimmed || HEADER_CTL_RE.test(trimmed) || /[\s/\\@?#]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || !parsed.host) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

function parseSafeRequestUrl(
  raw: string | URL,
  headers: RaftHostHeaders,
  explicitProto?: "http" | "https",
): URL {
  if (raw instanceof URL) return raw;
  if (ABSOLUTE_URL_SCHEME_RE.test(raw)) {
    try {
      return new URL(raw);
    } catch {
      // Fall through to fail-closed origin + root path.
    }
  }
  const bareHost = parseBareHost(readHeader(headers, "host"));
  const forwardedProto = readHeader(headers, "x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  let origin: string;
  if (bareHost) {
    const proto = explicitProto === "https" || forwardedProto === "https"
      ? "https"
      : explicitProto === "http" || forwardedProto === "http"
        ? "http"
        : "http";
    origin = `${proto}://${bareHost}`;
  } else {
    // Missing or malformed Host header: fail closed to an https placeholder so
    // cookies keep `Secure` unless we explicitly know it is loopback HTTP.
    origin = "https://raft-app.invalid";
  }
  const normalizedPath = raw.startsWith("/") ? raw : `/${raw}`;
  try {
    // Concatenate directly rather than `new URL(path, origin)` so a protocol-relative
    // path like `//localhost/foo` or `/\evil` can never override `origin`.
    return new URL(`${origin}${normalizedPath}`);
  } catch {
    return new URL("/", origin);
  }
}

function defaultSecureForUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return !LOOPBACK_HOSTS.has(url.hostname);
}

function formatCookie(options: {
  name: string;
  value: string;
  path: string;
  maxAgeSeconds?: number;
  secure: boolean;
}): string {
  const parts = [
    `${options.name}=${options.value}`,
    `Path=${options.path}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${options.maxAgeSeconds}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

function validateLoginLocation(location: string): string {
  if (typeof location !== "string" || location.length === 0 || HEADER_CTL_RE.test(location)) {
    throw new RaftAppError("invalid_options", "loginUrl must return a non-empty URL or relative path without control characters");
  }
  if (location.startsWith("/")) {
    if (location.startsWith("//") || location.startsWith("/\\")) {
      throw new RaftAppError("invalid_options", "loginUrl must not be a protocol-relative URL (starting with // or /\\)");
    }
    let resolved: URL;
    try {
      resolved = new URL(location, "https://raft-app.invalid");
    } catch {
      throw new RaftAppError("invalid_options", "loginUrl must be a valid relative path starting with /");
    }
    if (resolved.origin !== "https://raft-app.invalid") {
      throw new RaftAppError("invalid_options", "loginUrl relative path must resolve to the same origin");
    }
    return location;
  }
  let parsed: URL;
  try {
    parsed = new URL(location);
  } catch {
    throw new RaftAppError("invalid_options", "loginUrl must be a relative path starting with / or an HTTPS URL");
  }
  if (parsed.protocol === "https:") return location;
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) return location;
  throw new RaftAppError("invalid_options", "loginUrl must use HTTPS (plain HTTP is allowed only for loopback hosts)");
}

function isSamePathTarget(requestUrl: URL, location: string): boolean {
  try {
    const resolved = new URL(location, requestUrl);
    return resolved.origin === requestUrl.origin && resolved.pathname === requestUrl.pathname;
  } catch {
    return false;
  }
}

function isSocketEncrypted(socket: unknown): boolean {
  return typeof socket === "object" && socket !== null && (socket as { encrypted?: unknown }).encrypted === true;
}

function nodeRequestToRequestLike(req: RaftHostNodeRequestLike): RaftHostRequestLike {
  const explicitProto: "http" | "https" | undefined = req.protocol === "https" || isSocketEncrypted(req.socket)
    ? "https"
    : req.protocol === "http"
      ? "http"
      : undefined;
  const path = req.originalUrl ?? req.url ?? "/";
  const url = parseSafeRequestUrl(path, req.headers, explicitProto);
  return { method: req.method ?? "GET", url, headers: req.headers };
}

function appendNodeSetCookie(res: RaftHostNodeResponseLike, cookie: string): void {
  if (typeof res.appendHeader === "function") {
    res.appendHeader("Set-Cookie", cookie);
    return;
  }
  const existing = res.getHeader?.("Set-Cookie");
  if (existing === undefined) {
    res.setHeader("Set-Cookie", cookie);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, cookie]);
  } else {
    res.setHeader("Set-Cookie", [String(existing), cookie]);
  }
}

function mergeNodeVary(res: RaftHostNodeResponseLike, token: string): void {
  const existing = res.getHeader?.("Vary");
  const merged = appendVaryHeader(typeof existing === "number" ? String(existing) : existing, token);
  res.setHeader("Vary", merged);
}

/**
 * Creates a reusable auto sign-in helper for a Raft App's server.
 *
 * Handles header parsing (`Raft-Host: desktop | ios | android`), document-only
 * filtering, loop-guard cookie, `?error=` and `?code=&state=` bypasses,
 * `Vary: Raft-Host` cache safety, and `Cache-Control: no-store` on the redirect.
 */
export function createRaftHostAutoSignIn(options: RaftHostAutoSignInOptions): RaftHostAutoSignIn {
  if (!options || (typeof options.loginUrl !== "string" && typeof options.loginUrl !== "function")) {
    throw new RaftAppError("invalid_options", "loginUrl must be a path, HTTPS URL, or function returning one");
  }
  if (typeof options.loginUrl === "string") validateLoginLocation(options.loginUrl);

  const cookieName = options.cookieName ?? DEFAULT_RAFT_HOST_GUARD_COOKIE;
  if (typeof cookieName !== "string" || !COOKIE_NAME_RE.test(cookieName)) {
    throw new RaftAppError("invalid_options", "cookieName must be a valid RFC 6265 cookie token");
  }
  const cookiePath = options.cookiePath ?? "/";
  if (typeof cookiePath !== "string" || !cookiePath.startsWith("/") || cookiePath.includes(";") || HEADER_CTL_RE.test(cookiePath)) {
    throw new RaftAppError("invalid_options", "cookiePath must start with / and contain no ';' or control characters");
  }
  const guardMaxAgeSeconds = options.guardMaxAgeSeconds ?? DEFAULT_RAFT_HOST_GUARD_MAX_AGE_SECONDS;
  if (!Number.isInteger(guardMaxAgeSeconds) || guardMaxAgeSeconds <= 0) {
    throw new RaftAppError("invalid_options", "guardMaxAgeSeconds must be a positive integer");
  }
  if (options.logoutMaxAgeSeconds !== undefined && (!Number.isInteger(options.logoutMaxAgeSeconds) || options.logoutMaxAgeSeconds <= 0)) {
    throw new RaftAppError("invalid_options", "logoutMaxAgeSeconds must be a positive integer");
  }

  async function evaluateWithAuthenticator(
    request: Request | RaftHostRequestLike,
    checkAuthenticated: () => boolean | Promise<boolean>,
  ): Promise<RaftHostAutoSignInDecision> {
    const method = (request.method ?? "GET").toUpperCase();
    const host = parseRaftHost(request.headers);
    if (method !== "GET") {
      // RFC 9110 §9.3.2: HEAD carries the same Vary metadata as GET for shared caches,
      // while never triggering an auto sign-in redirect.
      const varyHeader = method === "HEAD" && isDocumentNavigation(request.headers) ? RAFT_HOST_HEADER : null;
      return { action: "continue", host, reason: "method_not_get", varyHeader };
    }
    if (!isDocumentNavigation(request.headers)) {
      return { action: "continue", host, reason: "not_document", varyHeader: null };
    }
    if (!host) {
      return { action: "continue", host: null, reason: "no_raft_host", varyHeader: RAFT_HOST_HEADER };
    }
    const url = parseSafeRequestUrl(request.url, request.headers);
    if (options.shouldHandle && !options.shouldHandle({ request, url, host })) {
      return { action: "continue", host, reason: "skipped", varyHeader: RAFT_HOST_HEADER };
    }
    if (url.searchParams.has("error")) {
      return { action: "continue", host, reason: "oauth_error", varyHeader: RAFT_HOST_HEADER };
    }
    if (url.searchParams.has("code") && url.searchParams.has("state")) {
      return { action: "continue", host, reason: "oauth_callback", varyHeader: RAFT_HOST_HEADER };
    }
    if (hasGuardCookie(readHeader(request.headers, "cookie", "; "), cookieName)) {
      return { action: "continue", host, reason: "guard_cookie", varyHeader: RAFT_HOST_HEADER };
    }
    if (await checkAuthenticated()) {
      return { action: "continue", host, reason: "authenticated", varyHeader: RAFT_HOST_HEADER };
    }
    const rawLocation = typeof options.loginUrl === "function"
      ? options.loginUrl({ request, url, host })
      : options.loginUrl;
    const location = validateLoginLocation(rawLocation);
    if (isSamePathTarget(url, location)) {
      return { action: "continue", host, reason: "same_as_login_url", varyHeader: RAFT_HOST_HEADER };
    }
    const secure = options.secure ?? defaultSecureForUrl(url);
    const setCookie = formatCookie({
      name: cookieName,
      value: "attempted",
      path: cookiePath,
      maxAgeSeconds: guardMaxAgeSeconds,
      secure,
    });
    const headers = Object.freeze({
      Location: location,
      "Set-Cookie": setCookie,
      Vary: RAFT_HOST_HEADER,
      "Cache-Control": "no-store",
    });
    return {
      action: "redirect",
      host,
      location,
      setCookie,
      varyHeader: RAFT_HOST_HEADER,
      headers,
      response: () => new Response(null, { status: 302, headers }),
    };
  }

  async function evaluate(
    request: Request | RaftHostRequestLike,
    override?: { isAuthenticated: boolean },
  ): Promise<RaftHostAutoSignInDecision> {
    if (override !== undefined) {
      if (typeof override !== "object" || override === null || typeof override.isAuthenticated !== "boolean") {
        throw new RaftAppError("invalid_options", "evaluate() override must be { isAuthenticated: boolean }");
      }
      return evaluateWithAuthenticator(request, () => override.isAuthenticated);
    }
    const configured = options.isAuthenticated;
    if (typeof configured !== "function") {
      throw new RaftAppError(
        "invalid_options",
        "isAuthenticated must be configured on createRaftHostAutoSignIn or passed to evaluate(request, { isAuthenticated })",
      );
    }
    return evaluateWithAuthenticator(request, () => configured(request));
  }

  function requireAuthenticator(override?: unknown): void {
    if (typeof override !== "function" && typeof options.isAuthenticated !== "function") {
      throw new RaftAppError("invalid_options", "isAuthenticated is required when using handle() or nodeMiddleware()");
    }
  }

  const helper: RaftHostAutoSignIn = {
    evaluate,
    handle<Args extends unknown[]>(next: (request: Request, ...args: Args) => Response | Promise<Response>) {
      requireAuthenticator();
      return async (request: Request, ...args: Args): Promise<Response> => {
        const decision = await evaluate(request);
        if (decision.action === "redirect") return decision.response();
        const response = await next(request, ...args);
        if (!decision.varyHeader || response.status < 200 || response.status > 599) return response;
        const headers = new Headers(response.headers);
        headers.set("Vary", appendVaryHeader(headers.get("Vary"), decision.varyHeader));
        if (NULL_BODY_STATUSES.has(response.status)) {
          void response.body?.cancel().catch(() => undefined);
          return new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      };
    },
    nodeMiddleware<Req extends RaftHostNodeRequestLike = RaftHostNodeRequestLike>(override?: {
      isAuthenticated?: (req: Req) => boolean | Promise<boolean>;
    }) {
      requireAuthenticator(override?.isAuthenticated);
      return (req: Req, res: RaftHostNodeResponseLike, next: (err?: unknown) => void) => {
        const adapted = nodeRequestToRequestLike(req);
        const run = (): Promise<RaftHostAutoSignInDecision> =>
          override?.isAuthenticated
            ? evaluateWithAuthenticator(adapted, () => override.isAuthenticated!(req))
            : evaluate(adapted);
        void run().then(
          (decision) => {
            if (res.headersSent) return;
            if (decision.varyHeader) mergeNodeVary(res, decision.varyHeader);
            if (decision.action === "redirect") {
              res.statusCode = 302;
              res.setHeader("Location", decision.location);
              res.setHeader("Cache-Control", "no-store");
              appendNodeSetCookie(res, decision.setCookie);
              res.end();
              return;
            }
            next();
          },
          (err) => next(err),
        );
      };
    },
    logoutCookie(cookieOptions) {
      return formatCookie({
        name: cookieName,
        value: "logged_out",
        path: cookiePath,
        ...(options.logoutMaxAgeSeconds !== undefined ? { maxAgeSeconds: options.logoutMaxAgeSeconds } : {}),
        secure: cookieOptions?.secure ?? options.secure ?? true,
      });
    },
    clearGuardCookie(cookieOptions) {
      return formatCookie({
        name: cookieName,
        value: "",
        path: cookiePath,
        maxAgeSeconds: 0,
        secure: cookieOptions?.secure ?? options.secure ?? true,
      });
    },
    isCancelledCallback: isRaftHostCancelledCallback,
  };
  return Object.freeze(helper);
}
