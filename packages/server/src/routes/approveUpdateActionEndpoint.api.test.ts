import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import type { Database } from "../db";
import {
  integrationAuditEvents, oauthAppLinkPreviews, oauthClientInstalls, oauthClients, oauthUserConsents, officialAppRegistry,
} from "../db/schema";
import { __setPreviewHttpForTests, __settleAppLinkPreviewRechecksForTests } from "../services/appLinkPreviewService";
import { __resetLinkCardActionLimitsForTests } from "../services/linkCardActionLimits";
import { __resetLinkCardReadBudgetForTests } from "../services/linkCardReadService";
import { ALL_CAPABILITIES, appAnswer, cardFixture, clientRequestId, handleFor, post, stubApp, type CardFixture } from "../test/linkCardActionFixture";
import { UNREVIEWED_APP_CAPABILITY } from "@botiverse/raft-shared/src/appLinkPreview";
import { ensureCurrentTextRevision } from "../services/appPromptTextService";

// #wg-apps-ux:#16 (cindyz, design v6): an App this Server allowed card
// buttons for (RFC 076 §17) that then changes its action endpoint is one more
// thing in Approve update, beside login scopes, data groups and prompt text.
// The detail shows it (`action_endpoint`, `approval_required`), the notice
// counts it, and approving with the endpoint as shown
// (`expected_action_endpoint`) allows it again in the same transaction. A
// client that sends no endpoint (the web before the field) approves the rest
// and leaves it waiting. It never turns buttons on for the first time, and
// official and server_local Apps never get there. It is the only way to
// allow a changed endpoint again: the card-buttons control refuses it
// (#wg-apps-ux:#35) and only withdraws.
const test = createApiTest();
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
const originalOfficialServer = process.env.RAFT_OFFICIAL_PUBLISHER_SERVER_ID;
beforeEach(() => {
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});
afterEach(async () => {
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  __resetLinkCardActionLimitsForTests();
  __resetLinkCardReadBudgetForTests();
  for (const [name, value] of [["RAFT_OIDC_SIGNING_PRIVATE_KEY", originalKey], ["RAFT_OFFICIAL_PUBLISHER_SERVER_ID", originalOfficialServer]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

type Seed = Parameters<typeof cardFixture>[1];
type Headers = Record<string, string>;
const setOfficial = (db: Database, fx: CardFixture, status: "approved" | "disabled") =>
  db.update(officialAppRegistry).set({ status }).where(eq(officialAppRegistry.oauthClientId, fx.client.id));
const setEndpoint = (db: Database, fx: CardFixture, actionEndpoint: string) =>
  db.update(oauthAppLinkPreviews).set({ actionEndpoint }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
const allowDirectly = (db: Database, installId: string, endpoint: string) =>
  db.update(oauthClientInstalls).set({ allowedActionEndpoint: endpoint, actionsAllowedAt: new Date() }).where(eq(oauthClientInstalls.id, installId));
const installRow = async (db: Database, id: string) => (await db.select({
  allowed: oauthClientInstalls.allowedActionEndpoint, approvedScopes: oauthClientInstalls.approvedScopes,
}).from(oauthClientInstalls).where(eq(oauthClientInstalls.id, id)))[0]!;
/** The endpoint last allowed on the row, kept through a withdraw (#wg-apps-ux:#36): an agent allows only that one. */
const lastAllowed = async (db: Database, id: string) => (await db.select({ last: oauthClientInstalls.lastAllowedActionEndpoint })
  .from(oauthClientInstalls).where(eq(oauthClientInstalls.id, id)))[0]!.last;
const allowAudits = (db: Database, fx: CardFixture) => db.select().from(integrationAuditEvents)
  .where(and(eq(integrationAuditEvents.clientId, fx.client.id), eq(integrationAuditEvents.eventType, "app.link_card_actions_allowed")));

/** A shared App (not official) installed on another Server, its scopes approved there: nothing to approve yet. */
async function installedElsewhere(db: Database, seed: Seed) {
  const fx = await cardFixture(db, seed);
  await setOfficial(db, fx, "disabled");
  const server = await seed.server({ owner: fx.owner });
  const channel = await seed.channel({ server, members: [fx.owner] });
  const message = await seed.message({ channel, author: fx.owner, content: fx.content });
  // Installed as an admin does: the App's current prompt text confirmed.
  const { revisionId: confirmedTextRevisionId } = await db.transaction((tx) => ensureCurrentTextRevision(tx, fx.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ clientId: fx.client.id, serverId: server.id, installedByUserId: fx.owner.id, confirmedTextRevisionId }).returning();
  await db.insert(oauthUserConsents).values({ serverId: server.id, userId: fx.owner.id, clientId: fx.client.id, scopes: ["openid", "profile"] });
  const headers = { ...fx.headers, "X-Server-Id": server.id };
  await db.update(oauthClientInstalls).set({ approvedScopes: (await detail(headers, fx)).requested_scopes }).where(eq(oauthClientInstalls.id, install!.id));
  return { fx, elsewhere: { server, message, install: install!, headers } };
}

let baseUrl = "";
const integrations = (path: string, headers: Headers, init: RequestInit = {}) => fetch(`${baseUrl}/api/integrations${path}`, { ...init, headers });
type Detail = {
  approval_required: boolean; requested_scopes: string[]; requested_groups: string[]; new_scopes: string[];
  action_endpoint: { current: string | null; allowed: string | null; state: string };
};
async function detail(headers: Headers, fx: CardFixture): Promise<Detail> {
  const res = await integrations(`/marketplace/${fx.client.id}/install/app-notifications`, headers);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Detail;
}
async function notice(headers: Headers) {
  const res = await integrations("/permission-updates", headers);
  assert.equal(res.status, 200);
  return await res.json() as { count: number; needsAdminReview: boolean };
}
/** Approve update with what the detail showed; `actionEndpoint` undefined leaves the field out. */
async function approve(headers: Headers, fx: CardFixture, shown: Detail, actionEndpoint?: unknown) {
  const res = await integrations(`/marketplace/${fx.client.id}/install/app-notifications/grant`, headers, {
    method: "PUT",
    body: JSON.stringify({
      expected_scopes: shown.requested_scopes, expected_groups: shown.requested_groups,
      ...(actionEndpoint === undefined ? {} : { expected_action_endpoint: actionEndpoint }),
    }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const executeElsewhere = (fx: CardFixture, elsewhere: Awaited<ReturnType<typeof installedElsewhere>>["elsewhere"]) => post(baseUrl, "execute", elsewhere, {
  client_request_id: clientRequestId(),
  handle: handleFor(fx, { binding: {
    capabilities: [...ALL_CAPABILITIES, UNREVIEWED_APP_CAPABILITY].sort(), serverId: elsewhere.server.id, installationKey: elsewhere.install.id, messageId: elsewhere.message.id,
  } }).handle,
});

test("endpoint_changed is an update to approve: the detail and the notice show it, a stale endpoint is refused with nothing written, and approving the one shown allows it with the scope change in one request", async ({ app, db, seed }) => {
  baseUrl = app.baseUrl;
  const { fx, elsewhere } = await installedElsewhere(db, seed);
  const calls = stubApp(() => appAnswer({ status: "accepted" }));
  const v1 = fx.actionEndpoint;
  const v2 = `${fx.actionEndpoint}-v2`;
  await allowDirectly(db, elsewhere.install.id, v1);
  const allowed = await detail(elsewhere.headers, fx);
  assert.deepEqual([allowed.approval_required, allowed.action_endpoint], [false, { current: v1, allowed: v1, state: "allowed" }]);
  assert.deepEqual(await notice(elsewhere.headers), { count: 0, needsAdminReview: false });

  // The developer moves the endpoint and adds a login scope.
  await setEndpoint(db, fx, v2);
  await db.update(oauthClients).set({ allowedScopes: ["openid", "profile", "email"] }).where(eq(oauthClients.id, fx.client.id));
  const shown = await detail(elsewhere.headers, fx);
  assert.deepEqual([shown.approval_required, shown.new_scopes, shown.action_endpoint], [true, ["email"], { current: v2, allowed: v1, state: "endpoint_changed" }]);
  assert.deepEqual(await notice(elsewhere.headers), { count: 1, needsAdminReview: true });
  assert.equal((await executeElsewhere(fx, elsewhere)).status, 410, "links only until approved");

  // An endpoint not in force: the expectation 409, carrying the endpoint to show again; nothing written.
  const before = await installRow(db, elsewhere.install.id);
  for (const sent of [v1, `${v2}-other`]) {
    const refused = await approve(elsewhere.headers, fx, shown, sent);
    assert.equal(refused.status, 409, `${String(sent)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.code, "APP_PERMISSIONS_CHANGED");
    assert.deepEqual(refused.body.current_action_endpoint, { current: v2, allowed: v1, state: "endpoint_changed" });
  }
  assert.deepEqual(await installRow(db, elsewhere.install.id), before);
  assert.equal(await lastAllowed(db, elsewhere.install.id), null, "nothing written (the fixture's allow set none)");
  assert.equal((await allowAudits(db, fx)).length, 0);
  assert.equal((await approve(elsewhere.headers, fx, shown, 42)).status, 400, "not a string");

  // The endpoint as shown: scopes and the allow together, the allow audited like the control's.
  const approved = await approve(elsewhere.headers, fx, shown, v2);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.allowed_action_endpoint, v2);
  assert.deepEqual(await installRow(db, elsewhere.install.id), { allowed: v2, approvedScopes: shown.requested_scopes });
  assert.equal(await lastAllowed(db, elsewhere.install.id), v2, "the re-allow is the one allowed last now");
  const [event, ...more] = await allowAudits(db, fx);
  assert.equal(more.length, 0);
  assert.deepEqual([event!.serverId, event!.actorType, event!.actorId, event!.metadata], [elsewhere.server.id, "human", fx.owner.id, { clientKey: fx.client.clientId, actionEndpoint: v2 }]);
  const after = await detail(elsewhere.headers, fx);
  assert.deepEqual([after.approval_required, after.action_endpoint], [false, { current: v2, allowed: v2, state: "allowed" }]);
  assert.deepEqual(await notice(elsewhere.headers), { count: 0, needsAdminReview: false });
  const card = await fetch(`${baseUrl}/api/integrations/clients/${fx.client.id}/action-endpoint`, { headers: elsewhere.headers });
  const cardButtons = (await card.json() as { card_buttons: Record<string, unknown> }).card_buttons;
  assert.deepEqual([cardButtons.state, (cardButtons.changed_by as { id: string }).id], ["allowed", fx.owner.id]);
  // Its buttons act again, on the new endpoint.
  const acted = await executeElsewhere(fx, elsewhere);
  assert.equal(acted.status, 200, JSON.stringify(acted.body));
  assert.equal(calls.filter((c) => c.url === v2).length, 1);
  // Approving again with the same endpoint writes no second allow.
  assert.equal((await approve(elsewhere.headers, fx, after, v2)).status, 200);
  assert.equal((await allowAudits(db, fx)).length, 1);
});

test("endpoint_changed, approved without an endpoint (the web before the field): the rest is granted, the allow is left as it is and still waits for approval", async ({ app, db, seed }) => {
  baseUrl = app.baseUrl;
  const { fx, elsewhere } = await installedElsewhere(db, seed);
  const v1 = fx.actionEndpoint;
  const v2 = `${fx.actionEndpoint}-v2`;
  await allowDirectly(db, elsewhere.install.id, v1);
  await setEndpoint(db, fx, v2);
  await db.update(oauthClients).set({ allowedScopes: ["openid", "profile", "email"] }).where(eq(oauthClients.id, fx.client.id));
  const shown = await detail(elsewhere.headers, fx);
  assert.deepEqual([shown.new_scopes, shown.action_endpoint.state], [["email"], "endpoint_changed"]);

  for (const sent of [undefined, null]) {
    const approved = await approve(elsewhere.headers, fx, shown, sent);
    assert.equal(approved.status, 200, `${String(sent)}: ${JSON.stringify(approved.body)}`);
    assert.equal(approved.body.allowed_action_endpoint, v1);
  }
  assert.deepEqual(await installRow(db, elsewhere.install.id), { allowed: v1, approvedScopes: shown.requested_scopes });
  assert.equal((await allowAudits(db, fx)).length, 0);
  const after = await detail(elsewhere.headers, fx);
  assert.deepEqual([after.approval_required, after.new_scopes, after.action_endpoint], [true, [], { current: v2, allowed: v1, state: "endpoint_changed" }]);
  assert.deepEqual(await notice(elsewhere.headers), { count: 1, needsAdminReview: true });
});

test("Approve update never turns buttons on the first time: a matching endpoint is ignored while not_allowed, another one refused", async ({ app, db, seed }) => {
  baseUrl = app.baseUrl;
  const { fx, elsewhere } = await installedElsewhere(db, seed);
  stubApp(() => appAnswer({ status: "accepted" }));
  const shown = await detail(elsewhere.headers, fx);
  assert.deepEqual([shown.approval_required, shown.action_endpoint], [false, { current: fx.actionEndpoint, allowed: null, state: "not_allowed" }]);
  assert.equal((await notice(elsewhere.headers)).count, 0);

  const ignored = await approve(elsewhere.headers, fx, shown, fx.actionEndpoint);
  assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
  assert.equal(ignored.body.allowed_action_endpoint, null);
  assert.equal((await installRow(db, elsewhere.install.id)).allowed, null);
  assert.equal((await allowAudits(db, fx)).length, 0);
  assert.equal((await executeElsewhere(fx, elsewhere)).status, 410);
  const other = await approve(elsewhere.headers, fx, shown, `${fx.actionEndpoint}-other`);
  assert.equal(other.status, 409); assert.equal(other.body.code, "APP_PERMISSIONS_CHANGED");
  assert.equal((await approve(elsewhere.headers, fx, shown)).status, 200, "nothing sent: as before");
  assert.equal((await installRow(db, elsewhere.install.id)).allowed, null);
});

test("official and server_local Apps are never endpoint_changed: not in the detail or the notice, and Approve update needs no endpoint", async ({ app, db, seed }) => {
  baseUrl = app.baseUrl;
  // Official (§4 decides), with an allow left from before it was official.
  const { fx, elsewhere } = await installedElsewhere(db, seed);
  await allowDirectly(db, elsewhere.install.id, fx.actionEndpoint);
  await setEndpoint(db, fx, `${fx.actionEndpoint}-v2`);
  await setOfficial(db, fx, "approved");
  const official = await detail(elsewhere.headers, fx);
  assert.deepEqual([official.approval_required, official.action_endpoint.state], [false, "not_applicable"]);
  assert.equal((await notice(elsewhere.headers)).count, 0);
  assert.equal((await approve(elsewhere.headers, fx, official)).status, 200);
  assert.equal((await installRow(db, elsewhere.install.id)).allowed, fx.actionEndpoint, "nothing re-allowed");

  // server_local on its own Server: its buttons follow the endpoint.
  const own = await cardFixture(db, seed);
  await setOfficial(db, own, "disabled");
  await db.update(oauthClients).set({ appType: "server_local" }).where(eq(oauthClients.id, own.client.id));
  await allowDirectly(db, own.install.id, own.actionEndpoint);
  await setEndpoint(db, own, `${own.actionEndpoint}-v2`);
  const local = await detail(own.headers, own);
  assert.deepEqual([local.approval_required, local.action_endpoint.state], [false, "not_applicable"]);
  assert.equal((await notice(own.headers)).count, 0);
  assert.equal((await approve(own.headers, own, local)).status, 200);
});

test("the card-buttons control can't allow a changed endpoint again (409 OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED, nothing written): Approve update does; withdrawing still works and settles the update", async ({ app, db, seed }) => {
  baseUrl = app.baseUrl;
  const { fx, elsewhere } = await installedElsewhere(db, seed);
  const v1 = fx.actionEndpoint;
  const v2 = `${fx.actionEndpoint}-v2`;
  await allowDirectly(db, elsewhere.install.id, v1);
  await setEndpoint(db, fx, v2);
  assert.equal((await notice(elsewhere.headers)).count, 1);
  const control = (method: "PUT" | "DELETE", actionEndpoint?: string) => integrations(`/clients/${fx.client.id}/action-endpoint/own-server-actions`, elsewhere.headers, {
    method, ...(actionEndpoint === undefined ? {} : { body: JSON.stringify({ action_endpoint: actionEndpoint }) }),
  });

  // The control's allow, with the endpoint in force or any other: refused, nothing written, still waiting in Approve update.
  for (const sent of [v2, v1]) {
    const refused = await control("PUT", sent);
    const body = await refused.json() as Record<string, any>;
    assert.deepEqual([refused.status, body.code], [409, "OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED"], `${sent}: ${JSON.stringify(body)}`);
  }
  assert.equal((await installRow(db, elsewhere.install.id)).allowed, v1);
  assert.equal((await allowAudits(db, fx)).length, 0);
  assert.equal((await notice(elsewhere.headers)).count, 1);

  // Approve update allows exactly the endpoint it showed.
  const shown = await detail(elsewhere.headers, fx);
  assert.equal((await approve(elsewhere.headers, fx, shown, v2)).status, 200);
  assert.deepEqual((await detail(elsewhere.headers, fx)).action_endpoint, { current: v2, allowed: v2, state: "allowed" });
  assert.equal(await lastAllowed(db, elsewhere.install.id), v2);
  assert.equal((await notice(elsewhere.headers)).count, 0);

  // Changed again and withdrawn on the control: nothing left to approve; a later allow there is a first allow.
  const v3 = `${fx.actionEndpoint}-v3`;
  await setEndpoint(db, fx, v3);
  assert.equal((await notice(elsewhere.headers)).count, 1);
  assert.equal((await control("DELETE")).status, 200);
  assert.deepEqual((await detail(elsewhere.headers, fx)).action_endpoint, { current: v3, allowed: null, state: "not_allowed" });
  assert.equal(await lastAllowed(db, elsewhere.install.id), v2, "the withdraw keeps the one allowed last");
  assert.equal((await notice(elsewhere.headers)).count, 0);
  // A person's first allow (people are unchanged by #wg-apps-ux:#36; an agent's would need a person: linkCardButtons.api.test.ts).
  assert.equal((await control("PUT", v3)).status, 200);
  assert.equal((await installRow(db, elsewhere.install.id)).allowed, v3);
  assert.equal(await lastAllowed(db, elsewhere.install.id), v3);
});
