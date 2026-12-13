import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import type { Database } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, officialAppRegistry } from "../db/schema";
import { addMember } from "../services/serverService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { __setPreviewHttpForTests, __settleAppLinkPreviewRechecksForTests } from "../services/appLinkPreviewService";
import { cardFixture, type CardFixture } from "../test/linkCardActionFixture";
import { seedBoundGuest } from "../test/guestFixture";

// #wg-apps-ux:#43: an installed App's detail for anyone in the Server, read
// only (GET /api/integrations/clients/:clientId/installed-detail): its card
// buttons' state here, its link previews with the reader's own answer, and
// what the Server approved for it. Members read it; they change only their own
// link previews (the existing consent and decline routes). The admins' reads
// and switches keep their answers and stay theirs.
const test = createApiTest();
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
const originalOfficialServer = process.env.RAFT_OFFICIAL_PUBLISHER_SERVER_ID;
beforeEach(() => {
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});
afterEach(async () => {
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  for (const [name, value] of [["RAFT_OIDC_SIGNING_PRIVATE_KEY", originalKey], ["RAFT_OFFICIAL_PUBLISHER_SERVER_ID", originalOfficialServer]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

type Seed = Parameters<typeof cardFixture>[1];
type Headers = Record<string, string>;
const unofficial = (db: Database, fx: CardFixture) => db.update(officialAppRegistry).set({ status: "disabled" }).where(eq(officialAppRegistry.oauthClientId, fx.client.id));

/** A person's headers on `serverId`. */
async function headersFor(email: string, serverId: string): Promise<Headers> {
  return { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": serverId, "Content-Type": "application/json" };
}

/** A shared App (not official) installed on another Server, `elsewhere`, whose owner is the fixture's owner, with a plain member there. */
async function sharedAppElsewhere(db: Database, seed: Seed) {
  const fx = await cardFixture(db, seed);
  await unofficial(db, fx);
  const server = await seed.server({ owner: fx.owner });
  const [install] = await db.insert(oauthClientInstalls).values({
    clientId: fx.client.id, serverId: server.id, installedByUserId: fx.owner.id,
    approvedScopes: ["openid", "profile"], approvedGroups: ["channel", "no-such-group"],
  }).returning();
  const member = await seed.human();
  await addMember(server.id, member.id);
  return {
    fx, server, install: install!,
    owner: await headersFor(fx.owner.email, server.id),
    member: await headersFor(member.email, server.id),
  };
}

async function readDetail(baseUrl: string, clientId: string, headers: Headers) {
  const res = await fetch(`${baseUrl}/api/integrations/clients/${clientId}/installed-detail`, { headers });
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() as Record<string, any> };
}
async function send(baseUrl: string, path: string, method: "GET" | "POST" | "PUT" | "DELETE", headers: Headers, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/integrations${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

test("a member reads the three items of a shared App installed on their Server: not allowed until an admin allows it, their own link previews, the approved scopes and groups", async ({ app, db, seed }) => {
  const { fx, owner, member } = await sharedAppElsewhere(db, seed);

  const first = await readDetail(app.baseUrl, fx.client.id, member);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.cache, "private, no-store");
  // Exactly these fields: no endpoint, reject reason, who changed it, or a pending update's asks.
  assert.deepEqual(first.body, {
    card_buttons: { mode: "allow", state: "not_allowed", in_force: false },
    link_previews: { origin: fx.origin, additional_origins: [], your_choice: "not_asked" },
    // A stored group that is no group any more is left out, as the admins' read does.
    can_see: { approved_scopes: ["openid", "profile"], approved_groups: ["channel"] },
  });

  // An admin there allows the buttons: the member reads it.
  const allow = await send(app.baseUrl, `/clients/${fx.client.id}/action-endpoint/own-server-actions`, "PUT", owner, { action_endpoint: fx.actionEndpoint });
  assert.equal(allow.status, 200, JSON.stringify(allow.body));
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, member)).body.card_buttons, { mode: "allow", state: "allowed", in_force: true });

  // The member switches their own link previews with the routes Settings › App authorizations uses.
  assert.equal((await send(app.baseUrl, `/clients/${fx.client.id}/link-preview-consent`, "POST", member)).status, 200);
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, member)).body.link_previews, { origin: fx.origin, additional_origins: [], your_choice: "allowed" });
  assert.equal((await send(app.baseUrl, `/clients/${fx.client.id}/link-preview-decline`, "POST", member)).status, 200);
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, member)).body.link_previews, { origin: fx.origin, additional_origins: [], your_choice: "declined" });
  // Their answer is their own: the owner still has none there.
  assert.equal((await readDetail(app.baseUrl, fx.client.id, owner)).body.link_previews.your_choice, "not_asked");

  // An update waiting for approval adds nothing to what it can see.
  await db.update(oauthClients).set({ allowedScopes: ["openid", "profile", "email"] }).where(eq(oauthClients.id, fx.client.id));
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, member)).body.can_see, { approved_scopes: ["openid", "profile"], approved_groups: ["channel"] });
});

test("regression guard: a member gets no way to change card buttons or permissions, and the admins' reads stay theirs and unchanged", async ({ app, db, seed }) => {
  const { fx, owner, member } = await sharedAppElsewhere(db, seed);
  const cards = `/clients/${fx.client.id}/action-endpoint`;

  assert.equal((await send(app.baseUrl, `${cards}/own-server-actions`, "PUT", member, { action_endpoint: fx.actionEndpoint })).status, 404);
  assert.equal((await send(app.baseUrl, `${cards}/own-server-actions`, "DELETE", member)).status, 404);
  assert.equal((await send(app.baseUrl, cards, "GET", member)).status, 404);
  assert.equal((await send(app.baseUrl, `/marketplace/${fx.client.id}/install/app-notifications`, "GET", member)).status, 403);
  assert.equal((await send(app.baseUrl, `/marketplace/${fx.client.id}/install/app-notifications/grant`, "PUT", member, {})).status, 403);
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, member)).body.card_buttons, { mode: "allow", state: "not_allowed", in_force: false });

  // The admins' card-button read keeps its fields (`paths`, the registration's, since #wg-apps-ux:#47).
  const adminCards = await send(app.baseUrl, cards, "GET", owner);
  assert.equal(adminCards.status, 200);
  assert.deepEqual(Object.keys(adminCards.body).sort(), ["action_endpoint", "additional_origins", "card_buttons", "origin", "own_server_actions", "paths", "pending_action_endpoint", "reject_reason", "requested_at"]);
  assert.equal(adminCards.body.card_buttons.action_endpoint, fx.actionEndpoint);
  // An admin reads the same detail as a member.
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, owner)).body, (await readDetail(app.baseUrl, fx.client.id, member)).body);
});

test("a server_local App on its own Server: a member reads its buttons on by default, and off once an admin switches them off", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  await unofficial(db, fx);
  await db.update(oauthClients).set({ appType: "server_local" }).where(eq(oauthClients.id, fx.client.id));
  const member = await seed.human();
  await addMember(fx.server.id, member.id);
  const memberHeaders = await headersFor(member.email, fx.server.id);

  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, memberHeaders)).body.card_buttons, { mode: "own_server", state: "on", in_force: true });
  assert.equal((await send(app.baseUrl, `/clients/${fx.client.id}/action-endpoint/own-server-actions`, "DELETE", fx.headers)).status, 200);
  assert.deepEqual((await readDetail(app.baseUrl, fx.client.id, memberHeaders)).body.card_buttons, { mode: "own_server", state: "off", in_force: false });
});

test("an official App has no card-button state to show (Raft decides), and an App with no link-preview registration has neither", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const member = await seed.human();
  await addMember(fx.server.id, member.id);
  const memberHeaders = await headersFor(member.email, fx.server.id);

  const official = await readDetail(app.baseUrl, fx.client.id, memberHeaders);
  assert.equal(official.body.card_buttons, null);
  assert.deepEqual(official.body.link_previews, { origin: fx.origin, additional_origins: [], your_choice: "not_asked" });

  await db.delete(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  const unregistered = await readDetail(app.baseUrl, fx.client.id, memberHeaders);
  assert.equal(unregistered.status, 200);
  assert.equal(unregistered.body.card_buttons, null);
  assert.equal(unregistered.body.link_previews, null);
});

test("a member of another Server sees nothing: not installed there is 404, and this Server's id is refused to a non-member", async ({ app, db, seed }) => {
  const { fx, server } = await sharedAppElsewhere(db, seed);
  const outsider = await seed.human();
  const theirs = await seed.server({ owner: outsider });

  const onTheirs = await readDetail(app.baseUrl, fx.client.id, await headersFor(outsider.email, theirs.id));
  assert.equal(onTheirs.status, 404);
  assert.equal(onTheirs.body.code, "installation_not_found");
  assert.equal(onTheirs.body.can_see, undefined);

  const onOurs = await readDetail(app.baseUrl, fx.client.id, await headersFor(outsider.email, server.id));
  assert.equal(onOurs.status, 403);
  assert.equal(onOurs.body.can_see, undefined);

  // An installation not active here reads as nothing too, as does a malformed id.
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.serverId, server.id));
  const owner = await headersFor(fx.owner.email, server.id);
  assert.equal((await readDetail(app.baseUrl, fx.client.id, owner)).status, 404);
  assert.equal((await readDetail(app.baseUrl, "not-an-id", owner)).status, 404);
});

test("a Guest is refused as on the other App reads, and an agent's key is not a session here", async ({ app, db, seed }) => {
  const { fx, server } = await sharedAppElsewhere(db, seed);
  const guest = await seed.human();
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  const guestRead = await readDetail(app.baseUrl, fx.client.id, await headersFor(guest.email, server.id));
  assert.equal(guestRead.status, 403);
  assert.equal(guestRead.body.code, "server_management_guest_forbidden");

  const agent = await createAgent(server.id, `detail-agent-${Date.now()}`, { runtime: "claude", model: "sonnet" });
  const key = (await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read"], name: "detail", issuedVia: "computer", createdByUserId: null })).apiKey;
  const agentRead = await readDetail(app.baseUrl, fx.client.id, { Authorization: `Bearer ${key}`, "X-Server-Id": server.id });
  assert.equal(agentRead.status, 401);
});
