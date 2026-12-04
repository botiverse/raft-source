// #proj-apps:#101 (notification design v8 §2.2, §2.4, §2.7): an App's agent
// event carries a title, its Topic's title and state, a relation and a
// category beside its text; they are stored with the event and the wake is
// decided as before. An over-long title is cut, an unknown relation is no
// relation, an undeclared category the default one, a Topic field without
// object.ref ignored: each with a warning, never refused. An App declares its
// categories with its settings; a declared id can only be deprecated.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { oauthClients, servers, thirdPartyAgentEvents, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createOAuthClient, requestAgentAccess } from "../services/oauthService";

const test = createApiTest();

/** Step 3 is told ahead to a waking event without a relation (oauth.agentEventsWakeRules.api.test.ts has its cases). */
const RELATION_MISSING = "relation missing: an event without a relation wakes the agent today, but a coming Raft release will add such events to the agent's inbox without waking it. Send relation (author, assignee, mentioned or review_requested) to keep waking it; see https://docs.raft.build/developers/login-with-raft/#relation-how-the-event-involves-this-agent.";

const STAMP_CATEGORIES = [
  { id: "checks", name: "Checks", description: "A check run finished" },
  { id: "reviews", name: "Reviews", description: "Someone asked for a review" },
  { id: "merged", name: "Merged", description: "A PR merged", inboxOnly: true },
];

async function seed(app: { baseUrl: string }, options: { notificationCategories?: unknown } = {}) {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({
    email: `event-fields-${suffix}@slock.test`,
    name: `event-fields-${suffix}`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Event Fields", `evf-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, `FldBot${suffix.slice(0, 4)}`, { runtime: "external", model: "external" });
  const { client, clientSecret } = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner!.id,
    clientId: `stamp-${suffix}`,
    name: "Stamp",
    returnUrl: "https://stamp.example.test/callback",
    allowedScopes: ["openid", "profile", "agent:notification:write"],
    ...(options.notificationCategories !== undefined ? { notificationCategories: options.notificationCategories } : {}),
  });
  const [row] = await db.select({ slug: servers.slug }).from(servers).where(eq(servers.id, server.id));
  const { request } = await requestAgentAccess({
    clientId: client.id,
    serverSlug: row!.slug,
    agentId: agent.id,
    scopes: ["openid", "profile", "agent:notification:write"],
    initiatedByAgent: true,
  });
  const token = await fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: client.clientId,
      clientSecret,
      grantType: "urn:slock:grant-type:agent_request",
      requestId: request.id,
      resource: `urn:raft:server:${server.id}:agent-inbound`,
    }),
  });
  assert.equal(token.status, 200, await token.clone().text());
  const accessToken = (await token.json() as { access_token: string }).access_token;
  const send = async (body: Record<string, unknown>) => {
    const res = await fetch(`${app.baseUrl}/api/oauth/agent-events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "notification", ...body }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const ownerToken = await tokenForHuman(owner!.email);
  const patch = async (body: unknown) => {
    const res = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${ownerToken}`, "X-Server-Id": server.id, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  return { server, agent, client, send, patch };
}

async function stored(id: string) {
  const [row] = await getDb().select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.id, id));
  return row!;
}

test("title, body, object title and state, relation and category are stored; the answer and the wake are as before", async ({ app }) => {
  const s = await seed(app, { notificationCategories: STAMP_CATEGORIES });
  const res = await s.send({
    title: "Checks failed:\nunit-fast",
    body: "unit-fast failed on 3f4b1fd4. Rerun with stamp checks rerun.",
    relation: "author",
    category: "checks",
    object: { ref: "pr-123", title: "PR #123 fix the login redirect", state: "closed" },
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.status, "queued");
  assert.equal(res.body.delivery, "wake", "closed and the category change nothing yet");
  assert.equal(res.body.warnings, undefined);
  assert.deepEqual(Object.keys(res.body).sort(), ["deduped", "delivery", "expiresAt", "id", "objectRef", "payloadHash", "status"]);
  const row = await stored(res.body.id);
  assert.equal(row.summary, "unit-fast failed on 3f4b1fd4. Rerun with stamp checks rerun.");
  assert.equal(row.title, "Checks failed: unit-fast");
  assert.equal(row.titleTruncated, false);
  assert.equal(row.objectTitle, "PR #123 fix the login redirect");
  assert.equal(row.objectTitleTruncated, false);
  assert.equal(row.objectState, "closed");
  assert.equal(row.relation, "author");
  assert.equal(row.category, "checks");
  assert.equal(row.delivery, "wake");
});

test("summary only: it is the details, and the title is its start, marked as cut when longer", async ({ app }) => {
  const s = await seed(app);
  const short = await s.send({ summary: "PR 15635 merged", object: { ref: "pr-15635" } });
  assert.equal(short.status, 202, JSON.stringify(short.body));
  assert.deepEqual(short.body.warnings, [RELATION_MISSING]);
  const shortRow = await stored(short.body.id);
  assert.deepEqual([shortRow.summary, shortRow.title, shortRow.titleTruncated], ["PR 15635 merged", "PR 15635 merged", false]);
  assert.equal(shortRow.relation, null);
  assert.equal(shortRow.category, null);
  assert.equal(shortRow.objectTitle, null);
  assert.equal(shortRow.objectState, null);

  const long = "a".repeat(70) + " " + "b".repeat(100);
  const longRes = await s.send({ summary: long, object: { ref: "pr-15636" } });
  assert.deepEqual(longRes.body.warnings, [RELATION_MISSING], "a long summary is no mistake: no warning of it");
  const longRow = await stored(longRes.body.id);
  assert.equal(longRow.summary, long);
  assert.equal(longRow.title, long.slice(0, 80));
  assert.equal(longRow.titleTruncated, true);
});

test("title only: the text is the title, kept whole even where the title is cut", async ({ app }) => {
  const s = await seed(app);
  const res = await s.send({ title: "Deploy finished", object: { ref: "deploy-7" } });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const row = await stored(res.body.id);
  assert.deepEqual([row.summary, row.title, row.titleTruncated], ["Deploy finished", "Deploy finished", false]);

  const longTitle = "t".repeat(100);
  const cut = await s.send({ title: longTitle, object: { ref: "deploy-8" } });
  assert.equal(cut.status, 202);
  assert.deepEqual(cut.body.warnings, ["title is longer than 80 characters: it was cut to 80 and marked as cut. Keep the title to what happened; put the details in body.", RELATION_MISSING]);
  const cutRow = await stored(cut.body.id);
  assert.deepEqual([cutRow.summary, cutRow.title, cutRow.titleTruncated], [longTitle, "t".repeat(80), true]);
});

test("body wins over summary, with a warning; an over-long body is refused like summary; nothing at all is refused", async ({ app }) => {
  const s = await seed(app);
  const both = await s.send({ title: "Checks failed", body: "the body", summary: "the summary", object: { ref: "pr-1" } });
  assert.equal(both.status, 202);
  assert.deepEqual(both.body.warnings, ["body and summary were both sent: body was kept and summary ignored. Send body (summary is its older name).", RELATION_MISSING]);
  assert.equal((await stored(both.body.id)).summary, "the body");
  const same = await s.send({ body: "same", summary: "same", object: { ref: "pr-2" } });
  assert.deepEqual(same.body.warnings, [RELATION_MISSING]);

  const tooLong = await s.send({ title: "x", body: "b".repeat(2001), object: { ref: "pr-3" } });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.body.error, /body is too long/);
  const summaryTooLong = await s.send({ summary: "s".repeat(2001), object: { ref: "pr-3" } });
  assert.equal(summaryTooLong.status, 400);
  assert.match(summaryTooLong.body.error, /summary is too long/);
  const none = await s.send({ object: { ref: "pr-4" } });
  assert.equal(none.status, 400);
  assert.match(none.body.error, /summary is required/);
  const wrongType = await s.send({ title: 7, summary: "x" });
  assert.equal(wrongType.status, 400);
  assert.match(wrongType.body.error, /title must be a string/);
  const wrongObjectTitle = await s.send({ summary: "x", object: { ref: "pr-5", title: ["a"] } });
  assert.equal(wrongObjectTitle.status, 400);
  assert.match(wrongObjectTitle.body.error, /object\.title must be a string/);
});

test("an unknown relation is no relation, with a warning; never refused", async ({ app }) => {
  const s = await seed(app);
  const res = await s.send({ summary: "PR 1 opened", relation: "owner", object: { ref: "pr-1" } });
  assert.equal(res.status, 202);
  assert.match(res.body.warnings[0], /^relation unknown: "owner" is not a relation Raft knows, so this event has none; an event without a relation wakes the agent today/);
  assert.equal(res.body.warnings.length, 1);
  assert.equal((await stored(res.body.id)).relation, null);
  // Held in the inbox by what the App sent, step 3 changes nothing for it: the plain warning.
  const held = await s.send({ summary: "PR 1 closed", relation: "owner", object: { ref: "pr-1", state: "closed" } });
  assert.deepEqual(held.body.warnings, ['relation "owner" is not one Raft knows (author, assignee, mentioned, review_requested): the event was treated as having no relation.']);
  // Cut and quoted, as the other fields' values.
  const odd = await s.send({ summary: "PR 1 reopened", relation: `"${"x".repeat(60)}\n`, object: { ref: "pr-1" } });
  assert.ok(odd.body.warnings[0].startsWith(`relation unknown: ${JSON.stringify(`"${"x".repeat(39)}`)} is not a relation Raft knows,`), odd.body.warnings[0]);
  for (const relation of ["author", "assignee", "mentioned", "review_requested"]) {
    const ok = await s.send({ summary: `PR ${relation}`, relation, object: { ref: `pr-${relation}` } });
    assert.equal(ok.body.warnings, undefined);
    assert.equal((await stored(ok.body.id)).relation, relation);
  }
});

test("an undeclared category goes into the default one, with a warning naming the declared; a deprecated one still matches", async ({ app }) => {
  const s = await seed(app, { notificationCategories: STAMP_CATEGORIES });
  const unknown = await s.send({ summary: "PR 1 merged", category: "deploys", object: { ref: "pr-1" } });
  assert.equal(unknown.status, 202);
  assert.deepEqual(unknown.body.warnings, ['category "deploys" is not one this app declares: the event went into its default category. Declared: checks, reviews, merged.', RELATION_MISSING]);
  assert.equal((await stored(unknown.body.id)).category, null);

  const deprecated = await s.patch({ notificationCategories: [STAMP_CATEGORIES[0], STAMP_CATEGORIES[1], { ...STAMP_CATEGORIES[2], deprecated: true }] });
  assert.equal(deprecated.status, 200, JSON.stringify(deprecated.body));
  const merged = await s.send({ summary: "PR 2 merged", category: "merged", object: { ref: "pr-2" } });
  assert.equal(merged.body.warnings, undefined, "inbox only (deprecated or not): step 3 changes nothing for it");
  assert.equal((await stored(merged.body.id)).category, "merged");

  const none = await seed(app);
  const undeclared = await none.send({ summary: "x", category: "checks", object: { ref: "pr-1" } });
  assert.deepEqual(undeclared.body.warnings, ['category "checks" is not one this app declares: the event went into its default category. This app declares no notificationCategories.', RELATION_MISSING]);
});

test("object.title and object.state without object.ref are ignored with a warning (D7); an over-long object.title is cut; an unknown state ignored", async ({ app }) => {
  const s = await seed(app);
  const noRef = await s.send({ summary: "Weekly digest ready", object: { title: "Digest", state: "closed" } });
  assert.equal(noRef.status, 202);
  assert.equal(noRef.body.warnings.length, 3);
  assert.match(noRef.body.warnings[0], /^object\.ref is missing/);
  assert.equal(noRef.body.warnings[1], "object.title and object.state need object.ref: without one the notice goes into the app's catch-all item, which is not a Topic, so they were ignored.");
  assert.equal(noRef.body.warnings[2], RELATION_MISSING, "object.state was ignored, so nothing holds it in the inbox");
  const noRefRow = await stored(noRef.body.id);
  assert.equal(noRefRow.objectTitle, null);
  assert.equal(noRefRow.objectState, null);

  const long = await s.send({ summary: "x", object: { ref: "pr-1", title: "o".repeat(81), state: "open" } });
  assert.deepEqual(long.body.warnings, [
    'object.state "open" is not one Raft knows (only closed): it was ignored.',
    "object.title is longer than 80 characters: it was cut to 80 and marked as cut.",
    RELATION_MISSING,
  ]);
  const longRow = await stored(long.body.id);
  assert.equal(longRow.objectTitle, "o".repeat(80));
  assert.equal(longRow.objectTitleTruncated, true);
  assert.equal(longRow.objectState, null);
});

test("a deduped repeat keeps the first event's fields", async ({ app }) => {
  const s = await seed(app, { notificationCategories: STAMP_CATEGORIES });
  const first = await s.send({ title: "First", body: "one", relation: "assignee", category: "checks", externalEventId: "e-1", object: { ref: "pr-1" } });
  const repeat = await s.send({ title: "Second", body: "two", relation: "mentioned", category: "reviews", externalEventId: "e-1", object: { ref: "pr-1" } });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.id, first.body.id);
  const row = await stored(first.body.id);
  assert.deepEqual([row.title, row.summary, row.relation, row.category], ["First", "one", "assignee", "checks"]);
});

test("categories: declared with the App's settings and shown read-only on it; limits refused; a declared id can only be deprecated", async ({ app }) => {
  const s = await seed(app, { notificationCategories: STAMP_CATEGORIES });
  const [created] = await getDb().select({ notificationCategories: oauthClients.notificationCategories }).from(oauthClients).where(eq(oauthClients.id, s.client.id));
  assert.deepEqual(created!.notificationCategories.map((entry) => [entry.id, entry.inboxOnly, entry.deprecated]), [["checks", false, false], ["reviews", false, false], ["merged", true, false]]);

  const removed = await s.patch({ notificationCategories: [STAMP_CATEGORIES[0], STAMP_CATEGORIES[1]] });
  assert.equal(removed.status, 400);
  assert.equal(removed.body.code, "APP_NOTIFICATION_CATEGORY_REMOVED");
  assert.match(removed.body.error, /keep "merged" in notificationCategories with "deprecated": true/);
  const cleared = await s.patch({ notificationCategories: null });
  assert.equal(cleared.status, 400);
  assert.equal(cleared.body.code, "APP_NOTIFICATION_CATEGORY_REMOVED");

  const tooMany = await s.patch({ notificationCategories: Array.from({ length: 17 }, (_, index) => ({ id: `c${index}`, name: "n", description: "d" })) });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.code, "APP_NOTIFICATION_CATEGORIES_INVALID");
  assert.match(tooMany.body.error, /at most 16/);
  const alwaysWake = await s.patch({ notificationCategories: [...STAMP_CATEGORIES, { id: "urgent", name: "Urgent", description: "d", alwaysWake: true }] });
  assert.equal(alwaysWake.status, 400);
  assert.equal(alwaysWake.body.code, "APP_NOTIFICATION_CATEGORIES_INVALID");
  const badId = await s.patch({ notificationCategories: [...STAMP_CATEGORIES, { id: "Deploys!", name: "Deploys", description: "d" }] });
  assert.equal(badId.status, 400);
  assert.match(badId.body.error, /\[3\]\.id must be 1-32 characters/);

  const deprecated = await s.patch({
    notificationCategories: [STAMP_CATEGORIES[0], { ...STAMP_CATEGORIES[1], name: "Review requests" }, { ...STAMP_CATEGORIES[2], deprecated: true }, { id: "deploys", name: "Deploys", description: "A deploy finished" }],
  });
  assert.equal(deprecated.status, 200, JSON.stringify(deprecated.body));
  assert.deepEqual(deprecated.body.notificationCategories, [
    { id: "checks", name: "Checks", description: "A check run finished", inboxOnly: false, deprecated: false },
    { id: "reviews", name: "Review requests", description: "Someone asked for a review", inboxOnly: false, deprecated: false },
    { id: "merged", name: "Merged", description: "A PR merged", inboxOnly: true, deprecated: true },
    { id: "deploys", name: "Deploys", description: "A deploy finished", inboxOnly: false, deprecated: false },
  ]);
  // A deprecated id stays declared: dropping it later is refused too.
  const dropDeprecated = await s.patch({ notificationCategories: [STAMP_CATEGORIES[0], STAMP_CATEGORIES[1], { id: "deploys", name: "Deploys", description: "A deploy finished" }] });
  assert.equal(dropDeprecated.status, 400);
  assert.equal(dropDeprecated.body.code, "APP_NOTIFICATION_CATEGORY_REMOVED");
  // An edit of anything else leaves the declaration alone.
  const renamed = await s.patch({ description: "Stamp reviews PRs" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.notificationCategories.length, 4);
});
