import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import type { Database as Db } from "../db";
import { tokenForHuman } from "../test/integration/credentials";
import { decideActionEndpointReview } from "../test/marketplaceReviewFixture";
import { ALL_CAPABILITIES, cardFixture, clientRequestId, post as postAction, stubApp } from "../test/linkCardActionFixture";
import { createOAuthClient } from "../services/oauthService";
import { integrationAuditEvents, linkCardOperations, oauthAppLinkPreviews, oauthClientInstalls, oauthClients, oauthUserConsents } from "../db/schema";
import {
  __setPreviewHttpForTests,
  __settleAppLinkPreviewRechecksForTests,
  LINK_PREVIEW_PROOF_HARD_TTL_MS,
  recheckAppLinkPreview,
} from "../services/appLinkPreviewService";
import { __resetLinkCardReadBudgetForTests } from "../services/linkCardReadService";

// An App's link-preview registration may name more origins beside `origin`
// (#proj-apps:#159; a domain move: both domains keep their cards). Each one is
// proven like `origin` and held by one App across Raft; adding or removing one
// is not a change in force: no revision move, no review, no re-approval, and
// the action endpoint stays where it is. A card's links stay on the origin of
// the link it previews.
const test = createApiTest();
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
const originalOfficialServer = process.env.RAFT_OFFICIAL_PUBLISHER_SERVER_ID;
beforeEach(() => {
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});
afterEach(async () => {
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  __resetLinkCardReadBudgetForTests();
  for (const [name, value] of [["RAFT_OIDC_SIGNING_PRIVATE_KEY", originalKey], ["RAFT_OFFICIAL_PUBLISHER_SERVER_ID", originalOfficialServer]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

type Seed = ReturnType<typeof createSeed>;
const card = { version: 1, title: "Private PR", card: { root: "status", elements: { status: { type: "Badge", props: { text: "Approved" } } } } };
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000);

/** A connected viewer and an installed App `key`, with a message linking each of `links`. Not registered yet. */
async function connectedApp(db: Db, seed: Seed, key: string, links: string[]) {
  const owner = await seed.human(); const server = await seed.server({ owner }); const channel = await seed.channel({ server, members: [owner] });
  const message = await seed.message({ channel, author: owner, content: `See ${links.join(" and ")}` });
  const { client, clientSecret } = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, clientId: key, name: key });
  await db.insert(oauthClientInstalls).values({ clientId: client.id, serverId: server.id, installedByUserId: owner.id }).onConflictDoNothing();
  const headers = { Authorization: `Bearer ${await tokenForHuman(owner.email)}`, "X-Server-Id": server.id };
  const basic = { Authorization: "Basic " + Buffer.from(`${client.clientId}:${clientSecret}`).toString("base64"), "Content-Type": "application/json" };
  const consent = () => db.insert(oauthUserConsents).values({ serverId: server.id, userId: owner.id, clientId: client.id, scopes: ["openid", "profile"] });
  return { owner, server, channel, message, client, clientSecret, headers, basic, consent };
}

const row = async (db: Db, clientId: string) => (await db.select().from(oauthAppLinkPreviews).where(eq(oauthAppLinkPreviews.clientId, clientId)))[0];
async function linkPreviewAudits(db: Db, clientId: string) {
  return (await db.select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, clientId), eq(integrationAuditEvents.eventType, "app.updated")))
    .orderBy(integrationAuditEvents.createdAt)).map((event) => ({ metadata: event.metadata as Record<string, unknown>, correlationId: event.correlationId }));
}
const put = (baseUrl: string, basic: Record<string, string>, body: unknown) => fetch(`${baseUrl}/api/oauth/link-preview`, { method: "PUT", headers: basic, body: JSON.stringify(body) });
const previews = async (baseUrl: string, fx: { message: { id: string }; headers: Record<string, string> }) =>
  (await (await fetch(`${baseUrl}/api/messages/${fx.message.id}/app-link-previews`, { headers: fx.headers })).json()) as { previews: { url: string }[]; prompts: { url: string }[] };

test("every origin is proven at registration and stored sorted; one that doesn't prove refuses the whole PUT, naming it; the schema's limits", async ({ app, db, seed }) => {
  const origin = "https://old.example.test";
  const fx = await connectedApp(db, seed, "multi-register", [`${origin}/pr/1`]);
  const fetched: string[] = [];
  let failing: string | null = null;
  __setPreviewHttpForTests(async (url, body) => {
    if (body) return card;
    fetched.push(url);
    if (failing && url.startsWith(failing)) return { client_id: "someone-else" };
    return { client_id: fx.client.clientId };
  });
  const registration = { origin, endpoint: `${origin}/callback`, paths: ["/pr"], additional_origins: ["https://new.example.test", "https://b.example.test"] };
  const created = await put(app.baseUrl, fx.basic, registration);
  assert.equal(created.status, 200, await created.clone().text());
  assert.deepEqual(fetched.sort(), ["https://b.example.test", "https://new.example.test", origin].map((each) => `${each}/.well-known/raft-link-preview.json`));
  const saved = (await created.json()).registration;
  assert.deepEqual(saved.additionalOrigins, ["https://b.example.test", "https://new.example.test"], "sorted");
  assert.equal(saved.proofFailedOrigin, null);
  // The readback gives them too.
  assert.deepEqual((await (await fetch(`${app.baseUrl}/api/oauth/link-preview`, { headers: fx.basic })).json()).registration.additionalOrigins, ["https://b.example.test", "https://new.example.test"]);

  // An additional origin whose file names another App: 400 naming it, nothing changes.
  failing = "https://c.example.test";
  const refused = await put(app.baseUrl, fx.basic, { ...registration, additional_origins: ["https://c.example.test"] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "Domain ownership proof did not match this App: https://c.example.test" });
  assert.deepEqual((await row(db, fx.client.id))!.additionalOrigins, ["https://b.example.test", "https://new.example.test"]);
  failing = null;
  // One that can't be fetched: also 400, naming it.
  __setPreviewHttpForTests(async (url, body) => {
    if (body) return card;
    if (url.startsWith("https://down.example.test")) throw new Error("Preview timeout");
    return { client_id: fx.client.clientId };
  });
  const down = await put(app.baseUrl, fx.basic, { ...registration, additional_origins: ["https://down.example.test"] });
  assert.equal(down.status, 400);
  assert.deepEqual(await down.json(), { error: "Domain ownership proof could not be fetched: https://down.example.test" });

  for (const additional_origins of [
    ["https://a.example.test", "https://b.example.test", "https://c.example.test", "https://d.example.test"], // more than three
    ["https://a.example.test", "https://a.example.test"], // repeated
    [origin], // the origin itself
    ["https://a.example.test/"], ["http://a.example.test"], ["https://a.example.test:8443"], ["https://a.example.test/path"], [""], // not an HTTPS origin
  ]) {
    assert.equal((await put(app.baseUrl, fx.basic, { ...registration, additional_origins })).status, 400, JSON.stringify(additional_origins));
  }
  assert.equal((await put(app.baseUrl, fx.basic, { ...registration, additional_origins: null })).status, 400, "not nullable: leave it out");
  // The callback and the action endpoint stay on the origin.
  assert.equal((await put(app.baseUrl, fx.basic, { ...registration, endpoint: "https://new.example.test/callback" })).status, 400);
  assert.equal((await put(app.baseUrl, fx.basic, { ...registration, action_endpoint: "https://new.example.test/actions" })).status, 400);
});

test("a link on an additional origin is prompted and previewed like one on the origin; adding and removing one keeps the revision", async ({ app, db, seed }) => {
  const origin = "https://vault-old.example.test";
  const added = "https://vault-new.example.test";
  const fx = await connectedApp(db, seed, "multi-match", [`${origin}/pr/1`, `${added}/pr/2`, `${added}/private`]);
  const called: string[] = [];
  __setPreviewHttpForTests(async (_url, body) => {
    if (!body) return { client_id: fx.client.clientId };
    called.push((JSON.parse(body) as { url: string }).url);
    return card;
  });
  const base = { origin, endpoint: `${origin}/callback`, paths: ["/pr"] };
  assert.equal((await put(app.baseUrl, fx.basic, base)).status, 200);
  const first = (await row(db, fx.client.id))!;
  assert.deepEqual(first.additionalOrigins, []);
  // Not consented: one prompt for the App, on its first link.
  assert.deepEqual((await previews(app.baseUrl, fx)).prompts.map((prompt) => prompt.url), [`${origin}/pr/1`]);
  await fx.consent();
  assert.deepEqual((await previews(app.baseUrl, fx)).previews.map((preview) => preview.url), [`${origin}/pr/1`], "the new domain isn't registered yet");

  assert.equal((await put(app.baseUrl, fx.basic, { ...base, additional_origins: [added] })).status, 200);
  const withAdded = (await row(db, fx.client.id))!;
  assert.equal(withAdded.revision, first.revision, "adding an origin is not a change in force");
  assert.deepEqual(withAdded.additionalOrigins, [added]);
  assert.deepEqual((await linkPreviewAudits(db, fx.client.id)).length, 2, "audited, as any change of the registration");
  called.length = 0;
  assert.deepEqual((await previews(app.baseUrl, fx)).previews.map((preview) => preview.url), [`${origin}/pr/1`, `${added}/pr/2`], "paths apply on every origin");
  assert.deepEqual(called.sort(), [`${added}/pr/2`, `${origin}/pr/1`], "one callback each, to the one endpoint");

  // A PUT replaces: leaving the list out removes it, again without a revision move.
  assert.equal((await put(app.baseUrl, fx.basic, base)).status, 200);
  const removed = (await row(db, fx.client.id))!;
  assert.equal(removed.revision, first.revision);
  assert.deepEqual(removed.additionalOrigins, []);
  assert.deepEqual((await previews(app.baseUrl, fx)).previews.map((preview) => preview.url), [`${origin}/pr/1`]);
  // A repeat (same set, another order) is no change: no audit.
  assert.equal((await put(app.baseUrl, fx.basic, { ...base, additional_origins: [added, "https://vault-z.example.test"] })).status, 200);
  const audits = (await linkPreviewAudits(db, fx.client.id)).length;
  assert.equal((await put(app.baseUrl, fx.basic, { ...base, additional_origins: ["https://vault-z.example.test", added] })).status, 200);
  assert.equal((await linkPreviewAudits(db, fx.client.id)).length, audits);
});

test("adding an origin to a published App changes nothing in force: the reviewed action endpoint stays, nothing waits for review, the revision stays", async ({ app, db, seed }) => {
  const origin = "https://published.example.test";
  const fx = await connectedApp(db, seed, "multi-published", [`${origin}/pr/1`]);
  await db.update(oauthClients).set({ appType: "third_party_global", publishStatus: "published" }).where(eq(oauthClients.id, fx.client.id));
  __setPreviewHttpForTests(async () => ({ client_id: fx.client.clientId }));
  const reviewer = await seed.human();
  const base = { origin, endpoint: `${origin}/preview`, paths: ["/pr"], action_endpoint: `${origin}/actions` };
  assert.equal((await put(app.baseUrl, fx.basic, base)).status, 200);
  await decideActionEndpointReview({ clientId: fx.client.id, reviewerUserId: reviewer.id, decision: "approve", expectedActionEndpoint: `${origin}/actions` });
  const reviewed = (await row(db, fx.client.id))!;
  assert.equal(reviewed.actionEndpoint, `${origin}/actions`);
  const requests = async () => (await db.select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.clientId, fx.client.id), eq(integrationAuditEvents.eventType, "app.action_endpoint_requested")))).length;
  const requested = await requests();

  assert.equal((await put(app.baseUrl, fx.basic, { ...base, additional_origins: ["https://published-new.example.test"] })).status, 200);
  const after = (await row(db, fx.client.id))!;
  assert.equal(after.revision, reviewed.revision);
  assert.equal(after.actionEndpoint, `${origin}/actions`, "still in force");
  assert.equal(after.pendingActionEndpoint, null, "nothing waits for review");
  assert.equal(await requests(), requested, "no review requested");
  // Its admins' read shows them, after the origin.
  const state = await (await fetch(`${app.baseUrl}/api/integrations/clients/${fx.client.id}/action-endpoint`, { headers: fx.headers })).json();
  assert.equal(state.origin, origin);
  assert.deepEqual(state.additional_origins, ["https://published-new.example.test"]);
  assert.equal(state.action_endpoint, `${origin}/actions`);
});

test("takeover: proving another App's additional origin removes only that origin; naming another App's origin as an additional one takes its registration", async ({ app, db, seed }) => {
  const holderOrigin = "https://holder.example.test";
  const shared = "https://shared.example.test";
  const holder = await connectedApp(db, seed, "multi-holder", [`${holderOrigin}/pr/1`, `${shared}/pr/2`]);
  const next = await connectedApp(db, seed, "multi-next", [`${shared}/pr/3`]);
  // Each file names whoever the test says holds it now.
  const owners = new Map<string, string>([[holderOrigin, holder.client.clientId], [shared, holder.client.clientId], ["https://next.example.test", next.client.clientId]]);
  __setPreviewHttpForTests(async (url, body) => body ? card : { client_id: owners.get(new URL(url).origin) });
  assert.equal((await put(app.baseUrl, holder.basic, { origin: holderOrigin, endpoint: `${holderOrigin}/callback`, paths: ["/pr"], additional_origins: [shared] })).status, 200);
  const before = (await row(db, holder.client.id))!;
  await holder.consent(); await next.consent();
  assert.equal((await previews(app.baseUrl, holder)).previews.length, 2);

  // `shared` moves to the next App: its file names it now.
  owners.set(shared, next.client.clientId);
  const taken = await put(app.baseUrl, next.basic, { origin: shared, endpoint: `${shared}/callback`, paths: ["/pr"] });
  assert.equal(taken.status, 200, await taken.clone().text());
  const after = (await row(db, holder.client.id))!;
  assert.deepEqual(after.additionalOrigins, [], "only that origin left the holder");
  assert.equal(after.revision, before.revision, "its own origin still proves: no revision move");
  assert.equal(after.origin, holderOrigin);
  const lost = (await linkPreviewAudits(db, holder.client.id)).at(-1)!;
  const won = (await linkPreviewAudits(db, next.client.id)).at(-1)!;
  assert.deepEqual(lost.metadata, { changedFields: ["linkPreview"], clientKey: "multi-holder", linkPreview: "origin_taken_over", origin: shared });
  assert.deepEqual(won.metadata, { changedFields: ["linkPreview"], clientKey: "multi-next", takeover: true });
  assert.ok(lost.correlationId); assert.equal(lost.correlationId, won.correlationId);
  assert.deepEqual((await previews(app.baseUrl, holder)).previews.map((preview) => preview.url), [`${holderOrigin}/pr/1`]);
  assert.deepEqual((await previews(app.baseUrl, next)).previews.map((preview) => preview.url), [`${shared}/pr/3`]);

  // The next App also names the holder's origin, as an additional one: the holder's whole registration goes, as for an origin.
  owners.set(holderOrigin, next.client.clientId);
  assert.equal((await put(app.baseUrl, next.basic, { origin: shared, endpoint: `${shared}/callback`, paths: ["/pr"], additional_origins: [holderOrigin] })).status, 200);
  assert.equal(await row(db, holder.client.id), undefined);
  assert.equal((await linkPreviewAudits(db, holder.client.id)).at(-1)!.metadata.linkPreview, "taken_over");
  // Nothing else can claim it: the holder's proof doesn't name it any more.
  assert.equal((await put(app.baseUrl, holder.basic, { origin: holderOrigin, endpoint: `${holderOrigin}/callback`, paths: ["/pr"] })).status, 400);
});

test("recheck: an additional origin that names another App is dropped, not suspended; one that can't be fetched is named, then suspends at HARD_TTL", async ({ db, seed }) => {
  const origin = "https://recheck.example.test";
  const fx = await connectedApp(db, seed, "multi-recheck", [`${origin}/pr/1`]);
  await db.insert(oauthAppLinkPreviews).values({ clientId: fx.client.id, origin, endpoint: `${origin}/callback`, paths: ["/pr"],
    additionalOrigins: ["https://gone.example.test", "https://kept.example.test"], verifiedAt: hoursAgo(25), lastCheckedAt: hoursAgo(25) });
  const before = (await row(db, fx.client.id))!;
  let down = false;
  __setPreviewHttpForTests(async (url) => {
    const at = new URL(url).origin;
    if (at === "https://gone.example.test") return { client_id: "the-domains-new-owner" };
    if (down && at === "https://kept.example.test") throw new Error("Preview timeout");
    return { client_id: fx.client.clientId };
  });
  assert.deepEqual(await recheckAppLinkPreview(fx.client.id), { proof: "match", suspensionChanged: false });
  let current = (await row(db, fx.client.id))!;
  assert.deepEqual(current.additionalOrigins, ["https://kept.example.test"]);
  assert.equal(current.suspendedAt, null);
  assert.equal(current.revision, before.revision);
  assert.ok(current.verifiedAt.getTime() > hoursAgo(1).getTime(), "every origin left proved");
  assert.deepEqual((await linkPreviewAudits(db, fx.client.id)).at(-1)!.metadata,
    { changedFields: ["linkPreview"], clientKey: "multi-recheck", linkPreview: "origin_removed", reason: "proof_mismatch", origin: "https://gone.example.test" });

  // Unavailable: still serving, the readback names the origin.
  down = true;
  await db.update(oauthAppLinkPreviews).set({ lastCheckedAt: hoursAgo(1), verifiedAt: hoursAgo(25) }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  assert.deepEqual(await recheckAppLinkPreview(fx.client.id), { proof: "unavailable", suspensionChanged: false });
  current = (await row(db, fx.client.id))!;
  assert.equal(current.suspendedAt, null);
  assert.equal(current.proofFailedOrigin, "https://kept.example.test");
  assert.ok(current.verifiedAt.getTime() < hoursAgo(24).getTime(), "verified_at is left alone");
  // Past HARD_TTL: suspended, naming it.
  await db.update(oauthAppLinkPreviews).set({ lastCheckedAt: hoursAgo(1), verifiedAt: new Date(Date.now() - LINK_PREVIEW_PROOF_HARD_TTL_MS - 60_000) }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  assert.deepEqual(await recheckAppLinkPreview(fx.client.id), { proof: "unavailable", suspensionChanged: true });
  current = (await row(db, fx.client.id))!;
  assert.equal(current.suspendedReason, "proof_unavailable");
  assert.equal(current.proofFailedOrigin, "https://kept.example.test");
  assert.notEqual(current.revision, before.revision);
  assert.deepEqual((await linkPreviewAudits(db, fx.client.id)).at(-1)!.metadata,
    { changedFields: ["linkPreview"], clientKey: "multi-recheck", linkPreview: "suspended", reason: "proof_unavailable", origin: "https://kept.example.test" });
  // It proves again: resumed, nothing named.
  down = false;
  await db.update(oauthAppLinkPreviews).set({ lastCheckedAt: hoursAgo(1) }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  assert.deepEqual(await recheckAppLinkPreview(fx.client.id), { proof: "match", suspensionChanged: true });
  current = (await row(db, fx.client.id))!;
  assert.equal(current.suspendedAt, null); assert.equal(current.proofFailedOrigin, null);

  // Only a mismatch on the origin itself suspends at once.
  __setPreviewHttpForTests(async (url) => ({ client_id: new URL(url).origin === origin ? "the-domains-new-owner" : fx.client.clientId }));
  await db.update(oauthAppLinkPreviews).set({ lastCheckedAt: hoursAgo(1) }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  assert.deepEqual(await recheckAppLinkPreview(fx.client.id), { proof: "mismatch", suspensionChanged: true });
  current = (await row(db, fx.client.id))!;
  assert.equal(current.suspendedReason, "proof_mismatch"); assert.equal(current.proofFailedOrigin, origin);
  assert.deepEqual(current.additionalOrigins, ["https://kept.example.test"]);
});

test("an origin held as one App's origin and another's additional origin is the first App's, every time; the recheck drops the other entry", async ({ app, db, seed }) => {
  const contested = "https://contested.example.test";
  const primary = await connectedApp(db, seed, "multi-primary", [`${contested}/pr/1`]);
  const other = await connectedApp(db, seed, "multi-other", [`${contested}/pr/2`, "https://other.example.test/pr/3"]);
  await primary.consent(); await other.consent();
  // As a replica on the old code (which checks origins only) could leave it during a deploy.
  await db.insert(oauthAppLinkPreviews).values({ clientId: primary.client.id, origin: contested, endpoint: `${contested}/callback`, paths: ["/pr"] });
  await db.insert(oauthAppLinkPreviews).values({ clientId: other.client.id, origin: "https://other.example.test", endpoint: "https://other.example.test/callback", paths: ["/pr"],
    additionalOrigins: [contested] });
  const callbacks: string[] = [];
  __setPreviewHttpForTests(async (url, body) => {
    if (!body) return { client_id: new URL(url).origin === contested ? primary.client.clientId : other.client.clientId };
    callbacks.push(url); return card;
  });
  assert.deepEqual((await previews(app.baseUrl, primary)).previews.map((preview) => preview.url), [`${contested}/pr/1`]);
  assert.deepEqual((await previews(app.baseUrl, other)).previews.map((preview) => preview.url), ["https://other.example.test/pr/3"], "not the other App's, even where only it is installed");
  assert.deepEqual(callbacks.sort(), [`${contested}/callback`, "https://other.example.test/callback"], "the contested link went to its origin's holder only");

  await db.update(oauthAppLinkPreviews).set({ lastCheckedAt: null }).where(eq(oauthAppLinkPreviews.clientId, other.client.id));
  assert.deepEqual(await recheckAppLinkPreview(other.client.id), { proof: "match", suspensionChanged: false });
  assert.deepEqual((await row(db, other.client.id))!.additionalOrigins, []);
  assert.deepEqual((await linkPreviewAudits(db, other.client.id)).at(-1)!.metadata,
    { changedFields: ["linkPreview"], clientKey: "multi-other", linkPreview: "origin_removed", reason: "origin_elsewhere", origin: contested });
});

test("a card for a link on an additional origin: its links stay on that origin, execute goes to the one action endpoint, and a handle stops once the origin is removed", async ({ app, db, seed }) => {
  const added = `https://cards-added-${randomUUID().slice(0, 8)}.example.test`;
  const fx = await cardFixture(db, seed, { content: () => `please approve ${added}/pr/1` });
  await db.update(oauthAppLinkPreviews).set({ additionalOrigins: [added] }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  const approve = { type: "Button", props: { label: "Approve", action: { kind: "execute", action_id: "approve", undoWindowMs: 5000 } } };
  let navigateTo = added;
  const calls = stubApp((call) => call.url.endsWith("/callback")
    ? JSON.stringify({ version: 2, display: "card", title: "PR #1", card_revision: "cr-1", business_revision: "br-1",
      card: { root: "root", elements: { root: { type: "Stack", props: {}, children: ["approve", "open"] }, approve,
        open: { type: "Button", props: { label: "Open", variant: "ghost", action: { kind: "navigate", url: `${navigateTo}/pr/1` } } } } } })
    : JSON.stringify({ status: "accepted", code: "APPROVED" }));
  const read = async () => {
    const response = await fetch(`${app.baseUrl}/api/messages/${fx.message.id}/link-cards/read`, {
      method: "POST", headers: fx.headers, body: JSON.stringify({ view_instance_id: randomUUID(), capabilities: ALL_CAPABILITIES, locale: "zh-CN" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { items: { url: string; kind: string; actions?: { handle: string }[] }[] }).items;
  };
  const [item] = await read();
  assert.equal(item?.url, `${added}/pr/1`); assert.equal(item?.kind, "v2");
  assert.equal(calls.filter((call) => call.url.endsWith("/callback"))[0]?.url, `${fx.origin}/callback`, "the one callback, on the origin");
  // A card for that link navigating to the App's other origin is the plain link: its clients check the link's own origin.
  navigateTo = fx.origin;
  assert.deepEqual(await read(), []);
  navigateTo = added;

  const handle = (await read())[0]!.actions![0]!.handle;
  const executed = await postAction(app.baseUrl, "execute", fx, { client_request_id: clientRequestId(), handle });
  assert.equal(executed.status, 200, JSON.stringify(executed.body));
  const [operation] = await db.select().from(linkCardOperations);
  assert.equal(operation?.actionOrigin, fx.origin, "execute went to the action endpoint, on the origin");
  assert.ok(calls.some((call) => call.url === fx.actionEndpoint));

  // The origin removed (no revision move): an outstanding handle for its link stops at the live check.
  const stale = (await read())[0]!.actions![0]!.handle;
  await db.update(oauthAppLinkPreviews).set({ additionalOrigins: [] }).where(eq(oauthAppLinkPreviews.clientId, fx.client.id));
  assert.equal((await row(db, fx.client.id))!.revision, fx.registration.revision);
  const sent = calls.length;
  const refused = await postAction(app.baseUrl, "execute", fx, { client_request_id: clientRequestId(), handle: stale });
  assert.notEqual(refused.status, 200, JSON.stringify(refused.body));
  assert.equal(calls.length, sent, "the App is not called");
  assert.deepEqual(await read(), []);
});
