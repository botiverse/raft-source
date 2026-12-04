// Gates that hide that a route exists (a staging-only tool, an internal route
// with nothing configured, the OTLP relay in privacy mode) let the request
// fall through (next()), so it is answered exactly as a sibling path no route
// takes, asked the same way: the same status, content type and body (but for
// each one's own `path`), whatever answers it (the catch-all, or an auth
// check further on).
import assert from "node:assert/strict";
import { vi } from "vitest";
import { setPrivacyModeForTest } from "../config/privacyMode";
import { apiTest as test } from "../test/integration/apiTest";
import { unknownRouteBody } from "./unknownRoute";

type Answer = { status: number; contentType: string | null; headers: Record<string, string>; body: Record<string, unknown> };

/** Headers that differ between any two answers (the clock, the body's length and hash, the trace). */
const PER_ANSWER_HEADERS = new Set(["date", "etag", "content-length", "traceparent", "x-trace-id", "x-request-id"]);

async function answerOf(res: Response): Promise<Answer> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => { if (!PER_ANSWER_HEADERS.has(name)) headers[name] = value; });
  return { status: res.status, contentType: res.headers.get("content-type"), headers, body: await res.json() as Record<string, unknown> };
}

async function ask(baseUrl: string, path: string, init: RequestInit = {}): Promise<Answer> {
  return answerOf(await fetch(`${baseUrl}${path}`, init));
}

/**
 * `gated` (asked at `gatedPath`) answers as `unknown` (asked at `unknownPath`): `path`, where there is one, is each one's own.
 * `allHeaders`: every header is the same too, but PER_ANSWER_HEADERS (not for the check Worker's router, which sets its own: a known limit).
 */
function assertSameAnswer(gated: Answer, gatedPath: string, unknown: Answer, unknownPath: string, what: string, options: { allHeaders?: boolean } = {}): void {
  const { path: gatedOwnPath, ...gatedRest } = gated.body;
  const { path: unknownOwnPath, ...unknownRest } = unknown.body;
  const shape = (answer: Answer, body: Record<string, unknown>) => ({
    status: answer.status,
    contentType: answer.contentType,
    ...(options.allHeaders ? { headers: answer.headers } : {}),
    body,
  });
  assert.deepEqual(shape(gated, gatedRest), shape(unknown, unknownRest), what);
  if (unknownOwnPath === undefined) {
    assert.equal(gatedOwnPath, undefined, what);
  } else {
    assert.equal(unknownOwnPath, unknownPath, what);
    assert.equal(gatedOwnPath, gatedPath, what);
  }
}

test("the catch-all answers unknownRouteBody for the path asked, without the query", async ({ app }) => {
  const path = "/api/no-such-route/anywhere";
  const answer = await ask(app.baseUrl, `${path}?x=1`, { method: "POST" });
  assert.deepEqual([answer.status, answer.body], [404, unknownRouteBody(path)]);
});

test("feature-hiding gates answer exactly as an unknown sibling path asked the same way", async ({ app, seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const asOwner = http.as(owner, server);
  const previousDeployment = process.env.DEPLOYMENT_ENV;
  const previousBranch = process.env.SLOCK_RELEASE_BRANCH;
  const checkToken = "c".repeat(40);
  const json = { "Content-Type": "application/json" };
  const askAsOwner = async (path: string, init: RequestInit): Promise<Answer> => answerOf(await asOwner.request(path, init));
  try {
    // The hosted Cindy test entry, off staging (even for the server's owner).
    delete process.env.DEPLOYMENT_ENV;
    const hostedCindy = `/api/servers/${server.id}/hosted-cindy`;
    const serversUnknown = `/api/servers/${server.id}/no-such-route`;
    assertSameAnswer(
      await askAsOwner(hostedCindy, { method: "POST" }), hostedCindy,
      await askAsOwner(serversUnknown, { method: "POST" }), serversUnknown,
      "hosted Cindy off staging, the owner's session",
    );
    assertSameAnswer(
      await ask(app.baseUrl, hostedCindy, { method: "POST" }), hostedCindy,
      await ask(app.baseUrl, serversUnknown, { method: "POST" }), serversUnknown,
      "hosted Cindy off staging, anonymous",
    );

    // Staging self-account retirement, off staging: anonymous, and with a person's own session.
    delete process.env.SLOCK_RELEASE_BRANCH;
    const retire = "/api/auth/staging-self-account/retire";
    const authUnknown = "/api/auth/no-such-route";
    const retireBody = JSON.stringify({ userId: owner.id, capability: "anything" });
    assertSameAnswer(
      await ask(app.baseUrl, retire, { method: "POST", headers: json, body: retireBody }), retire,
      await ask(app.baseUrl, authUnknown, { method: "POST", headers: json, body: retireBody }), authUnknown,
      "retire off staging, anonymous",
    );
    assertSameAnswer(
      await askAsOwner(retire, { method: "POST", headers: json, body: retireBody }), retire,
      await askAsOwner(authUnknown, { method: "POST", headers: json, body: retireBody }), authUnknown,
      "retire off staging, a session",
    );

    // The content Worker's internal routes with no token configured: anonymous, and with some bearer.
    vi.stubEnv("ARTIFACTS_CONTENT_RAFT_TOKENS", "");
    const authorize = "/internal/artifacts-content/authorize";
    const internalUnknown = "/internal/no-such-route";
    for (const headers of [json, { ...json, Authorization: `Bearer ${"r".repeat(40)}` }]) {
      assertSameAnswer(
        await ask(app.baseUrl, authorize, { method: "POST", headers, body: "{}" }), authorize,
        await ask(app.baseUrl, internalUnknown, { method: "POST", headers, body: "{}" }), internalUnknown,
        `content Worker routes with no token (${Object.keys(headers).join(", ")})`,
      );
    }

    // A check Worker path that isn't one, asked with the Worker's own token.
    vi.stubEnv("ARTIFACTS_CHECK_WORKER_TOKEN", checkToken);
    const checkUnknown = "/internal/artifacts-check/no-such-route";
    const withCheckToken = { headers: { Authorization: `Bearer ${checkToken}` } };
    assertSameAnswer(
      await ask(app.baseUrl, checkUnknown, withCheckToken), checkUnknown,
      await ask(app.baseUrl, internalUnknown, withCheckToken), internalUnknown,
      "an unknown check Worker path, with the Worker's token",
    );

    // The OTLP relay in privacy mode.
    setPrivacyModeForTest(true);
    const relay = "/internal/trace-ingest/otlp/v1/traces";
    const relayUnknown = "/internal/trace-ingest/otlp/v1/no-such-route";
    assertSameAnswer(
      await ask(app.baseUrl, relay, { method: "POST", headers: json, body: "{}" }), relay,
      await ask(app.baseUrl, relayUnknown, { method: "POST", headers: json, body: "{}" }), relayUnknown,
      "the OTLP relay in privacy mode, anonymous",
    );
    // Bodies are parsed as for any other path: malformed JSON, and JSON past the global parser's limit.
    for (const [what, body] of [["malformed JSON", "{not json"], ["a ~200 KB JSON body", JSON.stringify({ pad: "x".repeat(200 * 1024) })]] as const) {
      assertSameAnswer(
        await ask(app.baseUrl, relay, { method: "POST", headers: json, body }), relay,
        await ask(app.baseUrl, internalUnknown, { method: "POST", headers: json, body }), internalUnknown,
        `the OTLP relay in privacy mode, ${what}, anonymous`,
      );
    }
  } finally {
    setPrivacyModeForTest(false);
    vi.unstubAllEnvs();
    if (previousDeployment === undefined) delete process.env.DEPLOYMENT_ENV;
    else process.env.DEPLOYMENT_ENV = previousDeployment;
    if (previousBranch === undefined) delete process.env.SLOCK_RELEASE_BRANCH;
    else process.env.SLOCK_RELEASE_BRANCH = previousBranch;
  }
});

// Removed routes are not refused specially: App agent runtime control's
// start / stop / reset-session (removed 2026-11-26, #proj-apps:#105) answer as
// an unknown sibling path under /api/app-installation asked the same way, with
// or without an installation bearer. (With a valid token carrying the group
// in its stored grant: routes/appAgentRuntimeControlRemoved.api.test.ts.)
test("removed App agent runtime control routes answer exactly as an unknown sibling path", async ({ app }) => {
  const agentId = "8f6c2c3e-5b1a-4d7e-9a0b-1c2d3e4f5a6b";
  const unknownPath = `/api/app-installation/agents/${agentId}/no-such-action`;
  const bearers: Array<Record<string, string>> = [{}, { Authorization: `Bearer raft_installation_${"x".repeat(40)}` }];
  for (const bearer of bearers) {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...bearer };
    for (const action of ["start", "stop", "reset-session"]) {
      const removedPath = `/api/app-installation/agents/${agentId}/${action}`;
      const removed = await ask(app.baseUrl, removedPath, { method: "POST", headers, body: "{}" });
      assert.deepEqual([removed.status, removed.body], [404, unknownRouteBody(removedPath)], action);
      assertSameAnswer(
        removed, removedPath,
        await ask(app.baseUrl, unknownPath, { method: "POST", headers, body: "{}" }), unknownPath,
        `${action} (${Object.keys(headers).join(", ")})`,
      );
    }
  }
});

// Unreleased features behind a flag (all off here: no flag rows, not staging),
// whose off answer no client reads by code: each falls through, so it is
// answered as an unknown sibling path asked the same way, by the same person.
test("flag-gated features, off, answer exactly as an unknown sibling path asked the same way", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const json = { "Content-Type": "application/json" };
  const someId = "8f6c2c3e-5b1a-4d7e-9a0b-1c2d3e4f5a6b";
  const as = { owner: http.as(owner, server), member: http.as(member, server) };
  const same = async (who: keyof typeof as, gatedPath: string, unknownPath: string, init: RequestInit, what: string) => {
    assertSameAnswer(
      await answerOf(await as[who].request(gatedPath, init)), gatedPath.split("?")[0],
      await answerOf(await as[who].request(unknownPath, init)), unknownPath.split("?")[0],
      `${what} (${who}, ${init.method ?? "GET"})`,
      { allHeaders: true },
    );
  };
  const servers = `/api/servers/${server.id}`;
  const serversUnknown = `${servers}/no-such-route`;

  // Agent Lounge (agent_lounge_v0).
  for (const method of ["GET", "POST"]) {
    await same("member", `/api/agents/${someId}/lounge`, `/api/agents/${someId}/no-such-route`, { method }, "agent lounge");
  }

  // Public server settings: before the owner check, so a member is answered the same too.
  for (const who of ["owner", "member"] as const) {
    await same(who, `${servers}/public-visibility`, serversUnknown, {}, "public visibility");
    await same(who, `${servers}/public-visibility`, serversUnknown, { method: "PATCH", headers: json, body: JSON.stringify({ publiclyVisible: true }) }, "public visibility");
    await same(who, `${servers}/public-search`, serversUnknown, { method: "PATCH", headers: json, body: JSON.stringify({ publicSearchEnabled: true }) }, "public search");
  }

  // A person's own data export (data_export_v0): no Cache-Control of its own either.
  await same("owner", "/api/me/data-exports", "/api/me/no-such-route", {}, "personal data export");
  await same("owner", "/api/me/data-exports", "/api/me/no-such-route", { method: "POST", headers: json, body: "{}" }, "personal data export");

  // View Context grants (agent_context_view_v0).
  await same("owner", `${servers}/agent-context-view-grants`, serversUnknown, {}, "View Context grants");
  await same("member", `${servers}/agent-context-view-grants/${someId}`, `${serversUnknown}/${someId}`, { method: "DELETE" }, "View Context grant revoke");

  // Server SSO (server_sso_v1): before the domain id guard too.
  await same("owner", `${servers}/sso`, serversUnknown, {}, "server SSO");
  await same("owner", `${servers}/sso/domains/not-a-uuid`, `${serversUnknown}/domains/not-a-uuid`, { method: "DELETE" }, "server SSO domain");

  // "On this computer" checks: routes/computerChecks.api.test.ts (it needs a Computer and an orchestrator).

  // The push reachability probe (mobile_fcm_probe_v0).
  await same("owner", "/api/push/registrations/some-installation/probe", "/api/push/registrations/some-installation/no-such-route", { method: "POST", headers: json, body: JSON.stringify({ probeId: someId }) }, "push probe");
});
