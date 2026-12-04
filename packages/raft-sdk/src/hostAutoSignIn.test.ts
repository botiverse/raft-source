import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  appendVaryHeader,
  createRaftHostAutoSignIn,
  DEFAULT_RAFT_HOST_GUARD_COOKIE,
  isRaftHostCancelledCallback,
  parseRaftHost,
  RAFT_HOST_HEADER,
  RaftAppError,
  type RaftHostNodeRequestLike,
  type RaftHostNodeResponseLike,
} from "./app";

test("parseRaftHost reads desktop, ios and android case-insensitively and rejects unknown, compound or cross-realm values", () => {
  assert.equal(parseRaftHost(new Headers({ "Raft-Host": "desktop" })), "desktop");
  assert.equal(parseRaftHost(new Headers({ "raft-host": "  IOS " })), "ios");
  assert.equal(parseRaftHost({ "RAFT-HOST": "android" }), "android");
  assert.equal(parseRaftHost({ "raft-host": ["desktop"] }), "desktop");
  assert.equal(parseRaftHost({ "raft-host": ["desktop", "ios"] }), null);
  assert.equal(parseRaftHost({ "Raft-Host": "desktop", "raft-host": "ios" }), null, "case-duplicate keys join and reject");
  assert.equal(parseRaftHost({ "raft-host": "web" }), null);
  assert.equal(parseRaftHost({ "raft-host": "" }), null);
  assert.equal(parseRaftHost({}), null);
  // Cross-realm / polyfilled Headers (not `instanceof Headers`, has `.get()`).
  const crossRealmHeaders = { get: (name: string) => (name.toLowerCase() === "raft-host" ? "android" : null) };
  assert.equal(parseRaftHost(crossRealmHeaders), "android");
});

test("isRaftHostCancelledCallback detects error=access_denied and ignores fragments", () => {
  assert.equal(isRaftHostCancelledCallback("https://app.example/callback?error=access_denied&state=abc"), true);
  assert.equal(isRaftHostCancelledCallback("/login/raft/callback?state=1&error=access_denied#frag"), true);
  assert.equal(isRaftHostCancelledCallback(new URL("https://app.example/cb?error=access_denied")), true);
  assert.equal(isRaftHostCancelledCallback(new URLSearchParams("error=access_denied")), true);
  assert.equal(isRaftHostCancelledCallback("error=access_denied"), true);
  assert.equal(isRaftHostCancelledCallback("error=access_denied#frag"), true);
  assert.equal(isRaftHostCancelledCallback("/login/raft/callback#foo?error=access_denied"), false);
  assert.equal(isRaftHostCancelledCallback("https://app.example/cb#?error=access_denied"), false);
  assert.equal(isRaftHostCancelledCallback("https://app.example/cb?error=server_error"), false);
  assert.equal(isRaftHostCancelledCallback("https://app.example/cb?code=123"), false);
  assert.equal(isRaftHostCancelledCallback("/login/raft/callback"), false);
});

test("appendVaryHeader merges without duplicates and preserves wildcard", () => {
  assert.equal(appendVaryHeader(null), RAFT_HOST_HEADER);
  assert.equal(appendVaryHeader("Accept-Encoding"), "Accept-Encoding, Raft-Host");
  assert.equal(appendVaryHeader("Accept-Encoding, raft-host"), "Accept-Encoding, raft-host");
  assert.equal(appendVaryHeader(["Cookie", "Accept-Encoding"]), "Cookie, Accept-Encoding, Raft-Host");
  assert.equal(appendVaryHeader("*"), "*");
});

test("evaluate redirects unauthenticated GET document navigations with Raft-Host, preserving deep links and setting guard + cache headers", async () => {
  const auto = createRaftHostAutoSignIn({
    loginUrl: ({ url }) => `/login/raft?next=${encodeURIComponent(url.pathname + url.search)}`,
  });
  const req = new Request("https://stamp.example/org/repo/pull/42?tab=files", {
    headers: {
      "Raft-Host": "desktop",
      Accept: "text/html,application/xhtml+xml",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
    },
  });
  const decision = await auto.evaluate(req, { isAuthenticated: false });
  assert.equal(decision.action, "redirect");
  if (decision.action !== "redirect") return;
  assert.equal(decision.host, "desktop");
  assert.equal(decision.location, "/login/raft?next=%2Forg%2Frepo%2Fpull%2F42%3Ftab%3Dfiles");
  assert.equal(decision.varyHeader, "Raft-Host");
  assert.equal(decision.setCookie, `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`);

  const res = decision.response();
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), decision.location);
  assert.equal(res.headers.get("set-cookie"), decision.setCookie);
  assert.equal(res.headers.get("vary"), "Raft-Host");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("local curl -H 'Raft-Host: desktop' http://localhost:3000/ works without Sec-Fetch headers and omits Secure on loopback HTTP", async () => {
  const auto = createRaftHostAutoSignIn({ loginUrl: "/login/raft" });
  const req = new Request("http://localhost:3000/dashboard", {
    headers: { "Raft-Host": "desktop", Accept: "*/*" },
  });
  const decision = await auto.evaluate(req, { isAuthenticated: false });
  assert.equal(decision.action, "redirect");
  if (decision.action !== "redirect") return;
  assert.equal(decision.setCookie, `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`);
  assert.equal(decision.setCookie.includes("Secure"), false);
});

test("loop guards, Accept/cookie parsing, and relative/protocol-relative URL safety", async () => {
  const auto = createRaftHostAutoSignIn({
    loginUrl: "/login/raft",
    shouldHandle: ({ url }) => !url.pathname.startsWith("/health"),
  });

  const checkContinue = async (
    url: string,
    init: RequestInit,
    expectedReason: string,
    expectedVary: string | null,
    isAuthenticated = false,
  ) => {
    const decision = await auto.evaluate(new Request(url, init), { isAuthenticated });
    assert.equal(decision.action, "continue", `${expectedReason}: should continue`);
    if (decision.action === "continue") {
      assert.equal(decision.reason, expectedReason);
      assert.equal(decision.varyHeader, expectedVary);
    }
  };

  await checkContinue("https://app.example/", { method: "POST", headers: { "Raft-Host": "desktop" } }, "method_not_get", null);
  const headDoc = await auto.evaluate(
    new Request("https://app.example/", { method: "HEAD", headers: { "Raft-Host": "desktop", Accept: "text/html" } }),
    { isAuthenticated: false },
  );
  assert.equal(headDoc.action, "continue");
  if (headDoc.action === "continue") {
    assert.equal(headDoc.reason, "method_not_get");
    assert.equal(headDoc.host, "desktop");
    assert.equal(headDoc.varyHeader, "Raft-Host");
  }
  await checkContinue("https://app.example/api/me", { method: "HEAD", headers: { "Raft-Host": "desktop", Accept: "application/json" } }, "method_not_get", null);
  await checkContinue("https://app.example/api/me", { headers: { "Raft-Host": "desktop", "Sec-Fetch-Dest": "empty" } }, "not_document", null);
  await checkContinue("https://app.example/api/me", { headers: { "Raft-Host": "desktop", "Sec-Fetch-Mode": "cors" } }, "not_document", null);
  await checkContinue("https://app.example/api/me", { headers: { "Raft-Host": "desktop", Accept: "application/json" } }, "not_document", null);
  await checkContinue("https://app.example/api/me", { headers: { "Raft-Host": "desktop", Accept: "application/json; profile=text/html" } }, "not_document", null);
  await checkContinue("https://app.example/api/me", { headers: { "Raft-Host": "desktop", Accept: "text/html;q=0, application/json" } }, "not_document", null);
  await checkContinue("https://app.example/", { headers: { Accept: "text/html" } }, "no_raft_host", "Raft-Host");
  await checkContinue("https://app.example/healthz", { headers: { "Raft-Host": "ios" } }, "skipped", "Raft-Host");
  await checkContinue("https://app.example/?error=access_denied", { headers: { "Raft-Host": "android" } }, "oauth_error", "Raft-Host");
  await checkContinue("https://app.example/callback?code=abc&state=xyz", { headers: { "Raft-Host": "desktop" } }, "oauth_callback", "Raft-Host");
  await checkContinue(
    "https://app.example/",
    { headers: { "Raft-Host": "desktop", Cookie: `session=abc; ${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted` } },
    "guard_cookie",
    "Raft-Host",
  );
  await checkContinue(
    "https://app.example/",
    { headers: { "Raft-Host": "desktop", Cookie: `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=logged_out` } },
    "guard_cookie",
    "Raft-Host",
  );
  await checkContinue("https://app.example/", { headers: { "Raft-Host": "desktop" } }, "authenticated", "Raft-Host", true);
  await checkContinue("https://app.example/login/raft", { headers: { "Raft-Host": "desktop" } }, "same_as_login_url", "Raft-Host");

  // Empty or quoted-empty guard cookie does NOT block auto sign-in.
  for (const emptyCookie of [`${DEFAULT_RAFT_HOST_GUARD_COOKIE}=`, `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=""`]) {
    const d = await auto.evaluate(new Request("https://app.example/", { headers: { "Raft-Host": "desktop", Cookie: emptyCookie } }), { isAuthenticated: false });
    assert.equal(d.action, "redirect", `empty cookie ${emptyCookie} must not trigger guard`);
  }

  // Multi-header Cookie arrays (HTTP/2) and case-duplicate Cookie keys.
  const arrayCookieDecision = await auto.evaluate(
    { method: "GET", url: "/pulls", headers: { host: "app.example", "raft-host": "desktop", cookie: ["session=abc", `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted`] } },
    { isAuthenticated: false },
  );
  assert.equal(arrayCookieDecision.action, "continue");
  if (arrayCookieDecision.action === "continue") assert.equal(arrayCookieDecision.reason, "guard_cookie");

  const dupKeyCookie = await auto.evaluate(
    { method: "GET", url: "/pulls", headers: { host: "app.example", "raft-host": "desktop", Cookie: "a=1", cookie: `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=1` } },
    { isAuthenticated: false },
  );
  assert.equal(dupKeyCookie.action, "continue");
  if (dupKeyCookie.action === "continue") assert.equal(dupKeyCookie.reason, "guard_cookie");

  // Relative URLs fail closed on Secure; protocol-relative paths cannot hijack host to localhost.
  const relativeNoHost = await auto.evaluate(
    { method: "GET", url: "/pulls", headers: { "raft-host": "desktop" } },
    { isAuthenticated: false },
  );
  assert.equal(relativeNoHost.action, "redirect");
  if (relativeNoHost.action === "redirect") assert.equal(relativeNoHost.setCookie.includes("Secure"), true);

  const relativeProdHost = await auto.evaluate(
    { method: "GET", url: "//localhost/pulls", headers: { host: "stamp.example", "raft-host": "desktop" } },
    { isAuthenticated: false },
  );
  assert.equal(relativeProdHost.action, "redirect");
  if (relativeProdHost.action === "redirect") assert.equal(relativeProdHost.setCookie.includes("Secure"), true);

  const malformedRelative = await auto.evaluate(
    { method: "GET", url: "//[::bad", headers: { host: "stamp.example", "raft-host": "desktop" } },
    { isAuthenticated: false },
  );
  assert.equal(malformedRelative.action, "redirect");
  if (malformedRelative.action === "redirect") assert.equal(malformedRelative.setCookie.includes("Secure"), true);

  const relativeLoopback = await auto.evaluate(
    { method: "GET", url: "/pulls", headers: { host: "localhost:3000", "raft-host": "desktop" } },
    { isAuthenticated: false },
  );
  assert.equal(relativeLoopback.action, "redirect");
  if (relativeLoopback.action === "redirect") assert.equal(relativeLoopback.setCookie.includes("Secure"), false);

  // Cross-origin loginUrl does not falsely match same_as_login_url.
  const crossOriginLogin = createRaftHostAutoSignIn({ loginUrl: "https://auth.example/pulls" });
  const crossDecision = await crossOriginLogin.evaluate(new Request("https://app.example/pulls", { headers: { "Raft-Host": "desktop" } }), { isAuthenticated: false });
  assert.equal(crossDecision.action, "redirect");
});

test("handle() Web Fetch wrapper forwards extra args (env, ctx), handles 204/304/101/immutable headers, and preserves Set-Cookie", async () => {
  const auto = createRaftHostAutoSignIn({
    isAuthenticated: async (req) => new Headers(req.headers as HeadersInit).get("cookie")?.includes("sid=ok") === true,
    loginUrl: "/login/raft",
  });
  let calls = 0;
  let capturedEnv: unknown;
  const wrapped = auto.handle(async (req, env: { region: string }) => {
    calls += 1;
    capturedEnv = env;
    const path = new URL(req.url).pathname;
    if (path === "/not-modified") {
      // Simulate upstream 304 with a non-null empty stream body (would crash naive new Response(res.body, { status: 304 })).
      return {
        status: 304,
        statusText: "Not Modified",
        headers: new Headers({ ETag: '"v1"' }),
        body: new ReadableStream({ start(c) { c.close(); } }),
      } as unknown as Response;
    }
    if (path === "/no-content") return new Response(null, { status: 204 });
    if (path === "/upgrade") return { status: 101, statusText: "Switching Protocols", headers: new Headers(), body: null } as unknown as Response;
    const headers = new Headers({ "Content-Type": "text/html", Vary: "Accept-Encoding" });
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; Path=/");
    return new Response("<h1>Hello</h1>", { status: 200, headers });
  });

  // Normal browser (no Raft-Host): passes through, forwards env, merges Vary, preserves multiple Set-Cookie headers.
  const normal = await wrapped(new Request("https://app.example/", { headers: { Accept: "text/html" } }), { region: "iad" });
  assert.equal(normal.status, 200);
  assert.deepEqual(capturedEnv, { region: "iad" });
  assert.equal(normal.headers.get("vary"), "Accept-Encoding, Raft-Host");
  assert.deepEqual(normal.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
  assert.equal(calls, 1);

  // Raft host, unauthenticated: redirects without calling downstream handler.
  const redirected = await wrapped(new Request("https://app.example/", { headers: { "Raft-Host": "ios", Accept: "text/html" } }), { region: "iad" });
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.get("location"), "/login/raft");
  assert.equal(redirected.headers.get("vary"), "Raft-Host");
  assert.equal(calls, 1);

  // 304 Not Modified with non-null body stream does not throw and still adds Vary: Raft-Host.
  const notModified = await wrapped(new Request("https://app.example/not-modified", { headers: { Accept: "text/html" } }), { region: "iad" });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("vary"), "Raft-Host");
  assert.equal(notModified.headers.get("etag"), '"v1"');

  // 204 No Content gets Vary: Raft-Host without throwing.
  const noContent = await wrapped(new Request("https://app.example/no-content", { headers: { Accept: "text/html" } }), { region: "iad" });
  assert.equal(noContent.status, 204);
  assert.equal(noContent.headers.get("vary"), "Raft-Host");

  // 101 Switching Protocols returned untouched.
  const upgrade = await wrapped(new Request("https://app.example/upgrade", { headers: { Accept: "text/html" } }), { region: "iad" });
  assert.equal(upgrade.status, 101);

  // POST and API GET do NOT get Vary: Raft-Host.
  const postRes = await wrapped(new Request("https://app.example/", { method: "POST", headers: { "Raft-Host": "desktop" } }), { region: "iad" });
  assert.equal(postRes.headers.get("vary"), "Accept-Encoding");
  const apiRes = await wrapped(new Request("https://app.example/api", { headers: { "Raft-Host": "desktop", Accept: "application/json" } }), { region: "iad" });
  assert.equal(apiRes.headers.get("vary"), "Accept-Encoding");

  // HEAD document gets Vary: Raft-Host without redirecting.
  const headRes = await wrapped(new Request("https://app.example/", { method: "HEAD", headers: { "Raft-Host": "desktop", Accept: "text/html" } }), { region: "iad" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("vary"), "Accept-Encoding, Raft-Host");
});

test("nodeMiddleware() handles Express req overrides, query strings containing '://', appendHeader, TLS detection, and error forwarding", async () => {
  interface ExpressReq extends RaftHostNodeRequestLike {
    session?: { userId?: string };
  }
  const auto = createRaftHostAutoSignIn({
    loginUrl: ({ url }) => `/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`,
  });
  const middleware = auto.nodeMiddleware<ExpressReq>({
    isAuthenticated: async (req) => {
      if (String(req.headers.cookie ?? "").includes("boom=1")) throw new Error("session store down");
      return Boolean(req.session?.userId);
    },
  });

  const run = (
    req: ExpressReq,
    opts: { initialHeaders?: Record<string, string | string[]>; useAppendHeader?: boolean } = {},
  ) =>
    new Promise<{ statusCode: number | undefined; headers: Map<string, string | string[]>; ended: boolean; nextCalled: boolean; nextErr: unknown }>((resolve) => {
      const headers = new Map<string, string | string[]>(Object.entries(opts.initialHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const res: RaftHostNodeResponseLike = {
        statusCode: 200,
        getHeader: (name) => headers.get(name.toLowerCase()),
        setHeader: (name, value) => { headers.set(name.toLowerCase(), value); },
        ...(opts.useAppendHeader
          ? {
              appendHeader: (name: string, value: string | readonly string[]) => {
                const key = name.toLowerCase();
                const cur = headers.get(key);
                const list = Array.isArray(value) ? [...value] : [value as string];
                headers.set(key, cur === undefined ? (list.length === 1 ? list[0]! : list) : [...(Array.isArray(cur) ? cur : [cur]), ...list]);
              },
            }
          : {}),
        end: () => resolve({ statusCode: res.statusCode, headers, ended: true, nextCalled: false, nextErr: undefined }),
      };
      middleware(req, res, (err) => resolve({ statusCode: res.statusCode, headers, ended: false, nextCalled: true, nextErr: err }));
    });

  // Query containing `://` MUST NOT corrupt URL or bypass oauth_error / deep-link preservation.
  const queryWithScheme = await run(
    { method: "GET", originalUrl: "/share?url=https://example.com/a", headers: { host: "stamp.example", "raft-host": "desktop", accept: "text/html" } },
    { initialHeaders: { "set-cookie": "theme=dark; Path=/" }, useAppendHeader: true },
  );
  assert.equal(queryWithScheme.ended, true);
  assert.equal(queryWithScheme.statusCode, 302);
  assert.equal(queryWithScheme.headers.get("location"), "/auth/login?next=%2Fshare%3Furl%3Dhttps%3A%2F%2Fexample.com%2Fa");
  assert.deepEqual(queryWithScheme.headers.get("set-cookie"), [
    "theme=dark; Path=/",
    `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
  ]);

  // Callback with `://` in query + error=access_denied must NOT redirect.
  const cancelledWithScheme = await run({
    method: "GET",
    originalUrl: "/callback?error=access_denied&from=https://app.raft.build",
    headers: { host: "stamp.example", "raft-host": "desktop", accept: "text/html" },
  });
  assert.equal(cancelledWithScheme.nextCalled, true);

  // Protocol-relative path + missing Host header still keeps Secure cookie.
  const noHostProtoRel = await run({
    method: "GET",
    url: "//localhost/foo",
    headers: { "raft-host": "desktop", accept: "text/html" },
  });
  assert.equal(noHostProtoRel.ended, true);
  assert.equal(String(noHostProtoRel.headers.get("set-cookie")).includes("Secure"), true);

  // Loopback with encrypted socket or multi-hop X-Forwarded-Proto: https -> Secure.
  const tlsLoopback = await run({
    method: "GET",
    url: "/pulls",
    socket: { encrypted: true },
    headers: { host: "localhost:3000", "raft-host": "desktop", accept: "text/html" },
  });
  assert.equal(String(tlsLoopback.headers.get("set-cookie")).includes("Secure"), true);

  const fwdLoopback = await run({
    method: "GET",
    url: "/pulls",
    headers: { host: "localhost:3000", "x-forwarded-proto": "https, http", "raft-host": "desktop", accept: "text/html" },
  });
  assert.equal(String(fwdLoopback.headers.get("set-cookie")).includes("Secure"), true);

  // Express req.session passes through with Vary merged.
  const passed = await run(
    { method: "GET", url: "/repos/1", session: { userId: "u1" }, headers: { host: "stamp.example", "raft-host": "desktop" } },
    { initialHeaders: { vary: "Cookie" } },
  );
  assert.equal(passed.nextCalled, true);
  assert.equal(passed.nextErr, undefined);
  assert.equal(passed.headers.get("vary"), "Cookie, Raft-Host");

  // Compile-time proof that `nodeMiddleware()` accepts `node:http` `IncomingMessage` & `ServerResponse`.
  const stdMiddleware: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void = createRaftHostAutoSignIn({
    isAuthenticated: () => false,
    loginUrl: "/login/raft",
  }).nodeMiddleware();
  assert.equal(typeof stdMiddleware, "function");

  // Errors from isAuthenticated go to next(err).
  const errored = await run({ method: "GET", url: "/", headers: { host: "stamp.example", "raft-host": "desktop", cookie: "boom=1" } });
  assert.equal(errored.nextCalled, true);
  assert.ok(errored.nextErr instanceof Error && errored.nextErr.message === "session store down");

  // nodeMiddleware({ isAuthenticated }) stays lazy: does not call the override when Raft-Host is absent or method is POST.
  const nonHostBoom = await run({ method: "GET", url: "/", headers: { host: "stamp.example", accept: "text/html", cookie: "boom=1" } });
  assert.equal(nonHostBoom.nextCalled, true);
  assert.equal(nonHostBoom.nextErr, undefined);
  assert.equal(nonHostBoom.headers.get("vary"), "Raft-Host");
  const postBoom = await run({ method: "POST", url: "/", headers: { host: "stamp.example", "raft-host": "desktop", cookie: "boom=1" } });
  assert.equal(postBoom.nextCalled, true);
  assert.equal(postBoom.nextErr, undefined);
});

test("logoutCookie, clearGuardCookie, custom options, and invalid options validation", async () => {
  const auto = createRaftHostAutoSignIn({
    loginUrl: "/login/raft",
    cookieName: "custom_guard",
    cookiePath: "/app",
    guardMaxAgeSeconds: 120,
    logoutMaxAgeSeconds: 3600,
    secure: false,
  });
  assert.equal(auto.logoutCookie(), "custom_guard=logged_out; Path=/app; HttpOnly; SameSite=Lax; Max-Age=3600");
  assert.equal(auto.logoutCookie({ secure: true }), "custom_guard=logged_out; Path=/app; HttpOnly; SameSite=Lax; Max-Age=3600; Secure");
  assert.equal(auto.clearGuardCookie(), "custom_guard=; Path=/app; HttpOnly; SameSite=Lax; Max-Age=0");
  assert.equal(auto.clearGuardCookie({ secure: true }), "custom_guard=; Path=/app; HttpOnly; SameSite=Lax; Max-Age=0; Secure");

  const defaultAuto = createRaftHostAutoSignIn({ loginUrl: "http://127.0.0.1:4000/login" });
  assert.equal(defaultAuto.logoutCookie(), `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=logged_out; Path=/; HttpOnly; SameSite=Lax; Secure`);

  // Dynamic loginUrl returning an unsafe target rejects with RaftAppError("invalid_options").
  const badDynamic = createRaftHostAutoSignIn({ loginUrl: () => "/\\evil.example" });
  await assert.rejects(
    () => badDynamic.evaluate(new Request("https://app.example/", { headers: { "Raft-Host": "desktop" } }), { isAuthenticated: false }),
    (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
  );

  for (const bad of [
    { loginUrl: "" },
    { loginUrl: "//evil.example/steal" },
    { loginUrl: "/\\evil.example/steal" },
    { loginUrl: "/\t/evil.example/steal" },
    { loginUrl: "/login\x00" },
    { loginUrl: "/login\r\nX-Injected: 1" },
    { loginUrl: "http://evil.example/login" },
    { loginUrl: "http://localhost.evil.example/login" },
    { loginUrl: "/login", cookieName: "bad name" },
    { loginUrl: "/login", cookiePath: "relative" },
    { loginUrl: "/login", cookiePath: "/a; Domain=evil.example" },
    { loginUrl: "/login", cookiePath: "/a\x00b" },
    { loginUrl: "/login", guardMaxAgeSeconds: 0 },
    { loginUrl: "/login", guardMaxAgeSeconds: 1.5 },
    { loginUrl: "/login", logoutMaxAgeSeconds: 0 },
    { loginUrl: "/login", logoutMaxAgeSeconds: -5 },
    { loginUrl: "/login", logoutMaxAgeSeconds: 1.5 },
  ]) {
    assert.throws(
      () => createRaftHostAutoSignIn(bad as never),
      (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
      `should reject invalid options: ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => defaultAuto.handle(async () => new Response("ok")),
    (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
  );
  assert.throws(
    () => defaultAuto.nodeMiddleware(),
    (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
  );
  // evaluate() fails fast when neither options.isAuthenticated nor a valid { isAuthenticated: boolean } override is provided.
  for (const req of [
    new Request("https://app.example/", { headers: { Accept: "text/html" } }),
    new Request("https://app.example/", { method: "POST", headers: { "Raft-Host": "desktop" } }),
    new Request("https://app.example/", { method: "HEAD", headers: { "Raft-Host": "desktop", Accept: "text/html" } }),
  ]) {
    await assert.rejects(
      () => defaultAuto.evaluate(req),
      (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
    );
  }
  const hostDocReq = new Request("https://app.example/", { headers: { "Raft-Host": "desktop", Accept: "text/html" } });
  for (const badOverride of [null, false, {}, { isAuthenticated: undefined }, { isAuthenticated: "false" }]) {
    await assert.rejects(
      () => defaultAuto.evaluate(hostDocReq, badOverride as never),
      (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
    );
  }

  // evaluate() with configured options.isAuthenticated: invoked lazily only after cheap/loop-guard checks,
  // overridden cleanly by { isAuthenticated: boolean }, and still rejects malformed non-undefined overrides.
  let authCalls = 0;
  let authResult = false;
  const configuredAuto = createRaftHostAutoSignIn({
    loginUrl: "/login/raft",
    isAuthenticated: async () => {
      authCalls += 1;
      return authResult;
    },
  });
  for (const earlyReq of [
    new Request("https://app.example/", { method: "POST", headers: { "Raft-Host": "desktop" } }),
    new Request("https://app.example/", { method: "HEAD", headers: { "Raft-Host": "desktop", Accept: "text/html" } }),
    new Request("https://app.example/api", { headers: { "Raft-Host": "desktop", Accept: "application/json" } }),
    new Request("https://app.example/", { headers: { Accept: "text/html" } }),
    new Request("https://app.example/", {
      headers: { "Raft-Host": "desktop", Accept: "text/html", Cookie: `${DEFAULT_RAFT_HOST_GUARD_COOKIE}=attempted` },
    }),
  ]) {
    const decision = await configuredAuto.evaluate(earlyReq);
    assert.equal(decision.action, "continue");
  }
  assert.equal(authCalls, 0);

  const redirectDecision = await configuredAuto.evaluate(hostDocReq);
  assert.equal(redirectDecision.action, "redirect");
  assert.equal(authCalls, 1);

  authResult = true;
  const authDecision = await configuredAuto.evaluate(hostDocReq);
  assert.equal(authDecision.action, "continue");
  if (authDecision.action === "continue") assert.equal(authDecision.reason, "authenticated");
  assert.equal(authCalls, 2);

  // Explicit boolean override takes precedence without invoking options.isAuthenticated.
  const overriddenFalse = await configuredAuto.evaluate(hostDocReq, { isAuthenticated: false });
  assert.equal(overriddenFalse.action, "redirect");
  const overriddenTrue = await configuredAuto.evaluate(hostDocReq, { isAuthenticated: true });
  assert.equal(overriddenTrue.action, "continue");
  if (overriddenTrue.action === "continue") assert.equal(overriddenTrue.reason, "authenticated");
  assert.equal(authCalls, 2);

  for (const badOverride of [null, false, {}, { isAuthenticated: undefined }, { isAuthenticated: "false" }]) {
    await assert.rejects(
      () => configuredAuto.evaluate(hostDocReq, badOverride as never),
      (err: unknown) => err instanceof RaftAppError && err.code === "invalid_options",
    );
  }
  assert.equal(authCalls, 2);
});
