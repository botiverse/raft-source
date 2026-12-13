// Several return URLs per App (#wg-apps-ux:#48, Tenny bb40584a): entry 1 is
// oauth_clients.return_url as before; entries 2-5 redirect only.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { accessTokenForTest } from "../test/integration/credentials";
import { integrationAuditEvents, oauthAccessRequests, oauthClientReturnUrls, oauthClients, serverAgentMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { createOAuthClient } from "../services/oauthService";
import { serverAppOrigins } from "../services/installedAppOrigins";

const test = createApiTest();

const FIRST = "https://first.example.test/callback";
const SECOND = "https://second.example.test/callback";
const THIRD = "https://third.example.test/oauth";

type Fixture = Awaited<ReturnType<typeof setUp>>;

async function setUp({ app, seed }: { app: { baseUrl: string }; seed: any }) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const { client, clientSecret } = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, name: "Many returns", returnUrl: FIRST,
  });
  const token = await accessTokenForTest(owner.id);
  const patch = (body: unknown) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": server.id, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const authorize = (body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/oauth/authorize/human`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: client.clientId, serverId: server.id, scopes: ["openid", "profile"], ...body }),
  });
  const exchange = (params: Record<string, string>) => fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${client.clientId}:${clientSecret}`).toString("base64")}` },
    body: new URLSearchParams({ grant_type: "authorization_code", ...params }),
  });
  return { owner, server, client, patch, authorize, exchange };
}

async function setList(fx: Fixture, returnUrls: string[]) {
  const res = await fx.patch({ returnUrls });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as { returnUrl: string | null; returnUrls: string[] };
}

test("PATCH returnUrls stores the list canonical, answers returnUrls with returnUrl as entry 1, and audits the list", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  const body = await setList(fx, [FIRST, " https://Second.example.test/callback ", THIRD]);
  assert.deepEqual(body.returnUrls, [FIRST, SECOND, THIRD]);
  assert.equal(body.returnUrl, FIRST);

  const extras = await ctx.db.select().from(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, fx.client.id));
  assert.deepEqual(extras.map((row) => [row.position, row.url]).sort(), [[2, SECOND], [3, THIRD]]);

  const [audit] = await ctx.db.select({ diff: integrationAuditEvents.diff }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, fx.client.id), eq(integrationAuditEvents.eventType, "app.updated")))
    .orderBy(desc(integrationAuditEvents.createdAt)).limit(1);
  assert.deepEqual((audit?.diff as Record<string, unknown>).returnUrls, { before: [FIRST], after: [FIRST, SECOND, THIRD] });

  // The editor list answers the same.
  const list = await fetch(`${ctx.app.baseUrl}/api/integrations/clients`, {
    headers: { Authorization: `Bearer ${await accessTokenForTest(fx.owner.id)}`, "X-Server-Id": fx.server.id },
  });
  const row = (await list.json() as Array<{ id: string; returnUrls: string[] }>).find((item) => item.id === fx.client.id);
  assert.deepEqual(row?.returnUrls, [FIRST, SECOND, THIRD]);

  // The sign-in lookup lists them too.
  const lookup = await fetch(`${ctx.app.baseUrl}/api/oauth/clients/lookup?clientId=${fx.client.clientId}&serverId=${fx.server.id}`, {
    headers: { Authorization: `Bearer ${await accessTokenForTest(fx.owner.id)}` },
  });
  assert.deepEqual((await lookup.json() as { returnUrls: string[] }).returnUrls, [FIRST, SECOND, THIRD]);
});

test("PATCH refuses a bad list without writing anything", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  const six = Array.from({ length: 6 }, (_, index) => `https://app.example.test/${index}`);
  for (const [returnUrls, code] of [
    [six, "APP_RETURN_URLS_INVALID"],
    [[FIRST, FIRST], "APP_RETURN_URLS_INVALID"],
    [[FIRST, "http://second.example.test/callback"], "APP_RETURN_URLS_INVALID"],
    [[FIRST, `${SECOND}#frag`], "APP_RETURN_URLS_INVALID"],
  ] as const) {
    const res = await fx.patch({ returnUrls });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { code: string }).code, code);
  }
  const conflict = await fx.patch({ returnUrl: SECOND, returnUrls: [FIRST, SECOND] });
  assert.equal(conflict.status, 400);
  assert.equal((await conflict.json() as { code: string }).code, "APP_RETURN_URLS_CONFLICT");
  const [row] = await ctx.db.select({ returnUrl: oauthClients.returnUrl }).from(oauthClients).where(eq(oauthClients.id, fx.client.id));
  assert.equal(row?.returnUrl, FIRST);
  assert.equal((await ctx.db.select().from(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, fx.client.id))).length, 0);
});

test("returnUrl alone keeps the other entries; null clears them all; a reorder moves return_url", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  await setList(fx, [FIRST, SECOND, THIRD]);

  const keep = await fx.patch({ returnUrl: "https://new.example.test/cb" });
  assert.deepEqual((await keep.json() as { returnUrls: string[] }).returnUrls, ["https://new.example.test/cb", SECOND, THIRD]);

  // Reordering so another URL is first is a return URL change: return_url moves with it.
  const reordered = await setList(fx, [THIRD, SECOND, "https://new.example.test/cb"]);
  assert.equal(reordered.returnUrl, THIRD);
  const [row] = await ctx.db.select({ returnUrl: oauthClients.returnUrl }).from(oauthClients).where(eq(oauthClients.id, fx.client.id));
  assert.equal(row?.returnUrl, THIRD);

  const cleared = await fx.patch({ returnUrl: null });
  assert.deepEqual(await cleared.json().then((value: any) => [value.returnUrl, value.returnUrls]), [null, []]);
  assert.equal((await ctx.db.select().from(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, fx.client.id))).length, 0);
});

test("a JWT-token App can't have return URLs", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  const toJwt = await fx.patch({ returnUrls: [], agentTokenType: "JWT" });
  assert.equal(toJwt.status, 200);
  const res = await fx.patch({ returnUrls: [FIRST, SECOND] });
  assert.equal(res.status, 409);
  assert.equal((await res.json() as { code: string }).code, "AGENT_TOKEN_TYPE_REDIRECT_CONFLICT");
  assert.equal((await ctx.db.select().from(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, fx.client.id))).length, 0);
});

test("authorize matches any entry exactly, needs one named when there are several, and answers the matched one", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  // One entry: omitting it still works, as before.
  const single = await fx.authorize({});
  assert.equal(single.status, 200);
  assert.equal((await single.json() as { returnUrl: string }).returnUrl, FIRST);

  await setList(fx, [FIRST, SECOND]);
  const omitted = await fx.authorize({});
  assert.equal(omitted.status, 400);
  assert.equal((await omitted.json() as { code?: string }).code, undefined, "no code without a named URL");

  const second = await fx.authorize({ returnUrl: SECOND });
  assert.equal(second.status, 200);
  assert.equal((await second.json() as { returnUrl: string }).returnUrl, SECOND);

  for (const returnUrl of [`${SECOND}/more`, "https://second.example.test/call", `${SECOND}?next=1`, "https://attacker.example.test/callback"]) {
    const res = await fx.authorize({ returnUrl });
    assert.equal(res.status, 400, returnUrl);
    assert.equal((await res.json() as { code?: string }).code, undefined, "no code for an unlisted URL");
  }
});

test("removing a return URL refuses the codes issued and not yet exchanged (legacy and OIDC)", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  await setList(fx, [FIRST, SECOND]);

  const legacy = await fx.authorize({ returnUrl: SECOND });
  const { code: legacyCode } = await legacy.json() as { code: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const oidc = await fx.authorize({ returnUrl: SECOND, oidc: true, codeChallenge: challenge, codeChallengeMethod: "S256" });
  assert.equal(oidc.status, 200);
  const { code: oidcCode } = await oidc.json() as { code: string };

  // A code for the URL that stays is refused too: a legacy code doesn't say which URL it was for.
  const kept = await fx.authorize({ returnUrl: FIRST });
  const { code: keptCode } = await kept.json() as { code: string };

  await setList(fx, [FIRST]);
  const denied = await ctx.db.select({ status: oauthAccessRequests.status }).from(oauthAccessRequests)
    .where(eq(oauthAccessRequests.id, legacyCode));
  assert.equal(denied[0]?.status, "denied");

  // A denied code answers access_denied, as a revoked sign-in's does.
  const legacyExchange = await fx.exchange({ code: legacyCode });
  assert.equal(legacyExchange.status, 403);
  const oidcExchange = await fx.exchange({ code: oidcCode, redirect_uri: SECOND, code_verifier: verifier });
  assert.equal(oidcExchange.status, 400);
  assert.equal((await oidcExchange.json() as { error: string }).error, "invalid_grant");
  assert.equal((await fx.exchange({ code: keptCode })).status, 403);

  // A code issued after the edit for the URL that stays works.
  const fresh = await fx.authorize({ returnUrl: FIRST });
  const { code: freshCode } = await fresh.json() as { code: string };
  const ok = await fx.exchange({ code: freshCode });
  assert.equal(ok.status, 200, await ok.clone().text());
});

test("an OIDC code's sealed redirect URI is checked against the list at exchange, even when no deny reached it", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  await setList(fx, [FIRST, SECOND]);
  const oidc = await fx.authorize({ returnUrl: SECOND, oidc: true });
  const { code } = await oidc.json() as { code: string };
  // The list loses SECOND behind the edit path's back (an old release's write): only the exchange check stands.
  await ctx.db.delete(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, fx.client.id));
  const res = await fx.exchange({ code, redirect_uri: SECOND });
  assert.equal(res.status, 400);
  assert.equal((await res.json() as { error: string }).error, "invalid_grant");
});

test("only the first return URL proves an origin; the others prove nothing", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  await setList(fx, [FIRST, SECOND, THIRD]);
  const origins = await serverAppOrigins(fx.server.id);
  assert.deepEqual(origins.apps.get(fx.client.id)?.origins, ["https://first.example.test"]);
});

test("the agent edit takes returnUrls and stores them as the web edit does", async ({ app, seed, db }) => {
  const ctx = { app, seed, db };
  const fx = await setUp(ctx);
  const { mintAgentCredential } = await import("../services/agentCredentialService");
  const agent = await createAgent(fx.server.id, "return-urls-admin", { runtime: "codex" });
  await ctx.db.update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, fx.server.id), eq(serverAgentMembers.agentId, agent.id)));
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: "return-urls", issuedVia: "computer", createdByUserId: null });
  const res = await fetch(`${ctx.app.baseUrl}/internal/agent-api/integrations/app/update`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientKey: fx.client.clientId, returnUrls: [FIRST, "https://SECOND.example.test/callback"] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await res.json() as { updatedFields: string[] }).updatedFields, ["returnUrls"]);
  const extras = await ctx.db.select({ url: oauthClientReturnUrls.url }).from(oauthClientReturnUrls)
    .where(eq(oauthClientReturnUrls.clientId, fx.client.id));
  assert.deepEqual(extras.map((row) => row.url), [SECOND]);
});
