import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db";
import { appCardExecutors, featureFlags, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, oauthUserConsents } from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { __settleAppLinkPreviewRechecksForTests, __setPreviewHttpForTests } from "../services/appLinkPreviewService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { addHuman } from "../services/channelService";
import { __resetLinkCardActionLimitsForTests } from "../services/linkCardActionLimits";
import { __setLinkCardActionHooksForTests } from "../services/linkCardActionService";
import { __setLinkCardReceiptHooksForTests } from "../services/linkCardReceiptService";
import { createOAuthClient } from "../services/oauthService";
import { addMember, removeMember } from "../services/serverService";
import {
  appAnswer, appAuth, cardFixture, clientRequestId, handleFor, post, sendCardUpdate, statusOf, stubApp, type CardFixture,
} from "../test/linkCardActionFixture";

// #proj-apps:#130: a SUCCESSFUL App card execute (the App answered and Raft
// recorded the operation `done`) makes the presser known to that App on that
// Server, as a Server-bound sign-in would: the installation's role read
// answers for them. Refused, failed or unknown executes don't. It ends when
// they leave, end it from their App logins, or the App is uninstalled (the
// suspension's code path: appCardExecutors.test.ts).
// The membership events' `sub` is appCardExecutors.test.ts.
const test = createApiTest({ skipAuthRateLimit: true });
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
const originalOfficialServer = process.env.RAFT_OFFICIAL_PUBLISHER_SERVER_ID;
beforeEach(() => {
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});
afterEach(async () => {
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  __setLinkCardActionHooksForTests(null);
  __setLinkCardReceiptHooksForTests(null);
  __resetLinkCardActionLimitsForTests();
  for (const [name, value] of [["RAFT_OIDC_SIGNING_PRIVATE_KEY", originalKey], ["RAFT_OFFICIAL_PUBLISHER_SERVER_ID", originalOfficialServer]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

type Viewer = { id: string; headers: Record<string, string> };

/** Another member of the fixture's Server, in its channel, who agreed to the App's link cards (no sign-in: no login token). */
async function viewer(db: Database, seed: Parameters<typeof cardFixture>[1], fx: CardFixture): Promise<Viewer> {
  const human = await seed.human();
  await addMember(fx.server.id, human.id, "member");
  await addHuman(fx.channel.id, human.id);
  await db.insert(oauthUserConsents).values({ serverId: fx.server.id, userId: human.id, clientId: fx.client.id, scopes: ["openid", "profile"] });
  return { id: human.id, headers: { ...fx.headers, Authorization: `Bearer ${await tokenForHuman(human.email)}` } };
}

/** One execute of the fixture's card by `who`, the App answering `answer`: the operation, its update token and the execute JWT's claims. */
async function execute(baseUrl: string, fx: CardFixture, who: Viewer, answer: Record<string, unknown>) {
  const calls = stubApp(() => appAnswer(answer));
  const made = handleFor(fx, { binding: { viewerId: who.id } });
  const res = await post(baseUrl, "execute", who, { client_request_id: clientRequestId(), handle: made.handle });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const call = calls.find((item) => item.body.phase === "execute");
  assert.ok(call, "the execute was sent to the App");
  return { operationId: res.body.operation_id as string, state: res.body.state as string, updateToken: call.body.update_token as string, claims: call.claims };
}

/** The fixture's installation granted `server` and `agent`, and a role read with a credential holding `groups`. */
async function roleReader(baseUrl: string, db: Database, fx: CardFixture, groups: string[] = ["server"]) {
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({
    clientId: fx.client.id, revision: 1, requestedGroups: ["server", "agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: fx.owner.id,
  }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server", "agent"], outboundCurrentEvents: [] })
    .where(eq(oauthClients.id, fx.client.id));
  await db.update(oauthClientInstalls).set({ approvedRequestRevisionId: revision!.id, approvedGroups: ["server", "agent"], grantRevision: 1 })
    .where(eq(oauthClientInstalls.id, fx.install.id));
  const credential = await mintAppInstallationCredential({ clientId: fx.client.id, installationId: fx.install.id, requestedGroups: groups });
  assert.ok(credential);
  return async (sub: string) => {
    const res = await fetch(`${baseUrl}/api/app-installation/members/${sub}/role`, { headers: { Authorization: `Bearer ${credential.token}` } });
    return { status: res.status, body: await res.json() as unknown };
  };
}

const rows = (db: Database, userId: string) => db.select().from(appCardExecutors).where(eq(appCardExecutors.userId, userId));

test("only a successful execute makes the presser known: refused, failed and unknown answers don't; done does, and the role read then answers", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const read = await roleReader(app.baseUrl, db, fx);
  const alice = await viewer(db, seed, fx);
  const none = { status: 200, body: { role: null } };
  assert.deepEqual(await read(alice.id), none, "link-card consent alone is no sign-in");

  for (const answer of [{ status: "refused" }, { status: "failed_not_sent" }, { status: "unknown" }, { status: "accepted" }]) {
    const op = await execute(app.baseUrl, fx, alice, answer);
    assert.notEqual(op.state, "done", JSON.stringify(answer));
    assert.deepEqual(await rows(db, alice.id), [], `${answer.status}: not known`);
    assert.deepEqual(await read(alice.id), none, `${answer.status}: the role read still answers null`);
  }

  const done = await execute(app.baseUrl, fx, alice, { status: "done" });
  assert.equal(done.state, "done");
  assert.equal(done.claims.sub, alice.id, "the execute JWT named the presser's sub: nothing new is disclosed");
  assert.equal(done.claims.server_id, fx.server.id);
  const [row] = await rows(db, alice.id);
  assert.ok(row, "done: known");
  assert.deepEqual([row.installationId, row.clientId, row.serverId, row.endedAt], [fx.install.id, fx.client.id, fx.server.id, null]);
  assert.deepEqual(await read(alice.id), { status: 200, body: { role: "member" } });
});

test("a done recorded later counts too: the App's update-token update and its status answer", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const bob = await viewer(db, seed, fx), carol = await viewer(db, seed, fx);

  const accepted = await execute(app.baseUrl, fx, bob, { status: "accepted" });
  assert.deepEqual(await rows(db, bob.id), []);
  const updated = await sendCardUpdate(app.baseUrl, appAuth(fx), { update_token: accepted.updateToken, update_id: `upd-${randomUUID()}`, outcome: "done" });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal((await rows(db, bob.id)).length, 1, "the update recorded done: known");

  const unknown = await execute(app.baseUrl, fx, carol, { status: "unknown" });
  assert.deepEqual(await rows(db, carol.id), []);
  __setLinkCardReceiptHooksForTests({ forwardIntervalMs: 0 });
  stubApp(() => appAnswer({ status: "done" }));
  const status = await statusOf(app.baseUrl, carol, { operation_id: unknown.operationId });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.state, "done");
  assert.equal((await rows(db, carol.id)).length, 1, "the status answer recorded done: known");

  // A refusal that arrives by update after `accepted` is not a success.
  const dave = await viewer(db, seed, fx);
  const later = await execute(app.baseUrl, fx, dave, { status: "accepted" });
  const refused = await sendCardUpdate(app.baseUrl, appAuth(fx), { update_token: later.updateToken, update_id: `upd-${randomUUID()}`, outcome: "refused" });
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  assert.deepEqual(await rows(db, dave.id), []);
});

test("known per installation: another App on the Server, or the same App on another Server, gets nothing", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  await roleReader(app.baseUrl, db, fx);
  const erin = await viewer(db, seed, fx);
  assert.equal((await execute(app.baseUrl, fx, erin, { status: "done" })).state, "done");

  const groups = ["server"];
  const [revision] = await db.select({ id: oauthAppPermissionRevisions.id }).from(oauthAppPermissionRevisions).where(eq(oauthAppPermissionRevisions.clientId, fx.client.id));
  const otherServer = await seed.server({ owner: fx.owner });
  await addMember(otherServer.id, erin.id, "member");
  const [foreign] = await db.insert(oauthClientInstalls).values({
    serverId: otherServer.id, clientId: fx.client.id, installedByUserId: fx.owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: groups, grantRevision: 1,
  }).returning();
  const other = await createOAuthClient({ serverId: fx.server.id, createdByUserId: fx.owner.id, appType: "third_party_global", name: "Other App", clientId: `other-${randomUUID().slice(0, 8)}` });
  const [otherRevision] = await db.insert(oauthAppPermissionRevisions).values({
    clientId: other.client.id, revision: 1, requestedGroups: groups, requestedEvents: [], state: "active", createdByType: "human", createdById: fx.owner.id,
  }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: otherRevision!.id, outboundCurrentGroups: groups, outboundCurrentEvents: [] })
    .where(eq(oauthClients.id, other.client.id));
  const [otherInstall] = await db.insert(oauthClientInstalls).values({
    serverId: fx.server.id, clientId: other.client.id, installedByUserId: fx.owner.id, approvedRequestRevisionId: otherRevision!.id, approvedGroups: groups, grantRevision: 1,
  }).returning();

  for (const [label, clientId, installationId] of [["same App, other Server", fx.client.id, foreign!.id], ["other App, same Server", other.client.id, otherInstall!.id]] as const) {
    const credential = await mintAppInstallationCredential({ clientId, installationId, requestedGroups: groups });
    assert.ok(credential, label);
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${erin.id}/role`, { headers: { Authorization: `Bearer ${credential.token}` } });
    assert.deepEqual({ status: res.status, body: await res.json() }, { status: 200, body: { role: null } }, label);
  }
});

test("account mode without `server`: a known non-guest member's own role answers; a guest gets the one refusal", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const frank = await viewer(db, seed, fx), stranger = await viewer(db, seed, fx);
  assert.equal((await execute(app.baseUrl, fx, frank, { status: "done" })).state, "done");
  const read = await roleReader(app.baseUrl, db, fx, ["agent"]);
  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, fx.client.id));
  // The account-login switch oauth_account_login, on for everyone (missing reads as off).
  const setAccountLogin = async (on: boolean) => {
    const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
    await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "card-executors", ...values })
      .onConflictDoUpdate({ target: featureFlags.key, set: values });
  };
  await setAccountLogin(true);
  const refusal = await read(stranger.id);
  assert.equal(refusal.status, 403, "never signed in, never executed: the credential-lacks-server refusal");
  assert.deepEqual(await read(frank.id), { status: 200, body: { role: "member" } });
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.userId, frank.id), eq(oauthUserConsents.clientId, fx.client.id)));
  assert.deepEqual(await read(frank.id), { status: 200, body: { role: "member" } }, "no consent to revoke: revoking link-card consent does not end it");
  // The account-login kill switch, as for an account-mode sign-in (Warden).
  await setAccountLogin(false);
  assert.deepEqual(await read(frank.id), refusal, "switched off: the same refusal");
  await setAccountLogin(true);
  assert.deepEqual(await read(frank.id), { status: 200, body: { role: "member" } }, "back on");
  await db.update(oauthClients).set({ accountLoginSuspendedAt: new Date(), accountLoginSuspendedReason: "test" }).where(eq(oauthClients.id, fx.client.id));
  assert.deepEqual(await read(frank.id), refusal, "the App's account login suspended: the same refusal");
  await db.update(oauthClients).set({ accountLoginSuspendedAt: null, accountLoginSuspendedReason: null }).where(eq(oauthClients.id, fx.client.id));
  await seedBoundGuest({ serverId: fx.server.id, userId: frank.id }, db);
  assert.deepEqual(await read(frank.id), refusal, "a guest: byte for byte the same refusal");
});

test("it ends when the person leaves (a rejoin alone does not bring it back; a new done does) or the App is uninstalled", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const read = await roleReader(app.baseUrl, db, fx);
  const gina = await viewer(db, seed, fx);
  const none = { status: 200, body: { role: null } };
  const known = { status: 200, body: { role: "member" } };
  assert.equal((await execute(app.baseUrl, fx, gina, { status: "done" })).state, "done");
  assert.deepEqual(await read(gina.id), known);

  await removeMember(fx.server.id, gina.id);
  const [ended] = await rows(db, gina.id);
  assert.ok(ended?.endedAt, "the leave ended it (kept, ended: the removal event still names them)");
  await addMember(fx.server.id, gina.id, "member");
  await addHuman(fx.channel.id, gina.id);
  // The leave revoked their link-card consent for this Server; they agree again.
  await db.update(oauthUserConsents).set({ revokedAt: null }).where(and(eq(oauthUserConsents.userId, gina.id), eq(oauthUserConsents.clientId, fx.client.id)));
  assert.deepEqual(await read(gina.id), none, "rejoining alone does not bring it back");
  assert.equal((await execute(app.baseUrl, fx, gina, { status: "done" })).state, "done");
  assert.deepEqual(await read(gina.id), known, "a new successful execute starts it again");
  const [again] = await rows(db, gina.id);
  assert.equal(again?.endedAt, null);

  await db.delete(oauthClientInstalls).where(eq(oauthClientInstalls.id, fx.install.id));
  assert.deepEqual(await rows(db, gina.id), [], "uninstalling deletes it with the installation");
});

test("the person sees the App in their App logins and ends it there (any login mode): the role read stops", async ({ app, db, seed }) => {
  const fx = await cardFixture(db, seed);
  const read = await roleReader(app.baseUrl, db, fx);
  const hana = await viewer(db, seed, fx);
  const logins = async () => {
    const res = await fetch(`${app.baseUrl}/api/me/app-logins`, { headers: hana.headers });
    assert.equal(res.status, 200);
    return await res.json() as Array<Record<string, unknown>>;
  };
  assert.deepEqual(await logins(), [], "no sign-in, no execute: nothing");
  assert.equal((await execute(app.baseUrl, fx, hana, { status: "done" })).state, "done");
  const [first] = await rows(db, hana.id);
  const [appRow] = await db.select({ name: oauthClients.name, logoUrl: oauthClients.logoUrl }).from(oauthClients).where(eq(oauthClients.id, fx.client.id));
  assert.deepEqual(await logins(), [{
    id: fx.client.id, clientId: fx.client.clientId, name: appRow!.name, logoUrl: appRow!.logoUrl, scopes: [], grantedAt: first!.firstExecutedAt.toISOString(), kind: "card",
  }]);

  const revoked = await fetch(`${app.baseUrl}/api/me/app-logins/${encodeURIComponent(fx.client.clientId)}`, { method: "DELETE", headers: hana.headers });
  assert.equal(revoked.status, 204);
  const [ended] = await rows(db, hana.id);
  assert.ok(ended?.endedAt, "ended, as a leave ends it");
  assert.deepEqual(await read(hana.id), { status: 200, body: { role: null } }, "the role read stops");
  assert.deepEqual(await logins(), [], "no longer listed");
  assert.equal((await execute(app.baseUrl, fx, hana, { status: "done" })).state, "done");
  assert.deepEqual(await read(hana.id), { status: 200, body: { role: "member" } }, "a new successful execute starts it again");
});
