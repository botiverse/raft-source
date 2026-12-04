// #proj-apps:#101 (RFC 081 §15.5, §15.6, §15.9, D24-D26): the platform wake
// rules on POST /api/oauth/agent-events, behind app_notification_wake_rules_v0.
// Off: an event's `delivery` decides, as before, and the shadow step-3 result
// is still recorded. On: the a-f table decides from the agent's follow and
// mute choices (set through POST /inbox/app-follow and /inbox/app-mute), the
// App's categories and the event's relation and state; the answer says only
// wake or inbox. An event in an unfollowed Topic stays queued, unlisted, and
// expires as usual. Wakes past the agent's choices are capped at 20 an hour.
// Step 3 is told ahead: a new event step 3 would take out of the wakes for
// lack of a relation is warned, with the wake as before.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, vi } from "vitest";

import { APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY, BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agentAppNotificationChoices, featureFlagRules, oauthClientKeyAliases, servers, thirdPartyAgentEvents, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createOAuthClient, requestAgentAccess } from "../services/oauthService";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "../services/featureFlagService";
import { INBOX_ITEMS_LAUNCH_AT_ENV, listAgentAppItemGroups } from "../services/agentInboxItems";
import { __resetInboxItemsLaunchWarningsForTests, inboxItemsLaunch } from "../services/inboxItemsLaunch";
import { recordAgentCliInboxItems, resetAgentCliInboxItemsCacheForTests } from "../services/agentCliInboxItems";
import { mintAgentCredential } from "../services/agentCredentialService";
import {
  APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS,
  loadAppWakeChoices,
  pruneLapsedAppTopicChoices,
  setAppTopicChoice,
} from "../services/agentAppNotificationChoices";
import { appEventRelationWarningsTotal, appEventWakeDecisionsTotal } from "../metrics";

const test = createApiTest();

beforeEach(() => {
  __resetInboxItemsLaunchWarningsForTests();
  resetAgentCliInboxItemsCacheForTests();
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const CATEGORIES = [
  { id: "checks", name: "Checks", description: "A check run finished" },
  { id: "reviews", name: "Reviews", description: "Someone asked for a review" },
  { id: "merged", name: "Merged", description: "A PR merged", inboxOnly: true },
];

async function itemsOn() {
  try {
    await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  } catch {
    // Already created in this database by an earlier test.
  }
}

/** The wake rules on for one server, the way Feature Flag Admin does (the migration seeds the flag default off). */
async function wakeRulesOn(serverId: string) {
  await getDb().insert(featureFlagRules).values({
    flagKey: APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function seed(app: { baseUrl: string }, options: { rules: boolean }) {
  await itemsOn();
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({
    email: `wake-rules-${suffix}@slock.test`,
    name: `wake-rules-${suffix}`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Wake Rules", `wkr-${suffix}`, owner!.id);
  if (options.rules) await wakeRulesOn(server.id);
  const agent = await createAgent(server.id, `WkBot${suffix.slice(0, 4)}`, { runtime: "external", model: "external" });
  const appKey = `stamp-${suffix}`;
  const { client, clientSecret } = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner!.id,
    clientId: appKey,
    name: "Stamp",
    returnUrl: "https://stamp.example.test/callback",
    allowedScopes: ["openid", "profile", "agent:notification:write"],
    notificationCategories: CATEGORIES,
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
      body: JSON.stringify({ kind: "notification", summary: "PR update", ...body }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const { apiKey } = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks", "channels"],
    name: `wake-rules-${suffix}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  const agentApi = async (path: string, body: unknown) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const follow = (target: string, following: boolean) => agentApi("inbox/app-follow", { target, following });
  const mute = (body: { target: string; category?: string; muted: boolean }) => agentApi("inbox/app-mute", body);
  // The agent's CLI lists app inbox items, so `inbox` outcomes are kept.
  await recordAgentCliInboxItems(agent.id, null, true);
  const listedTargets = async () => (await listAgentAppItemGroups({ agentId: agent.id, launch: inboxItemsLaunch()! }))
    .map((group) => group[0]!.event.objectRef ?? "(catch-all)");
  return { server, agent, client, appKey, send, follow, mute, listedTargets };
}

async function stored(id: string) {
  const [row] = await getDb().select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.id, id));
  return row!;
}

async function topicState(agentId: string, clientId: string, objectRef: string) {
  return (await loadAppWakeChoices({ agentId, clientId, objectRef })).topic;
}

async function decisionsCounted(labels: Record<string, string>): Promise<number> {
  const metric = await appEventWakeDecisionsTotal.get();
  return metric.values
    .filter((value) => Object.entries(labels).every(([key, wanted]) => (value.labels as Record<string, string | number | undefined>)[key] === wanted))
    .reduce((sum, value) => sum + value.value, 0);
}

test("flag off: delivery decides as before, an unfollow changes nothing, and the shadow step-3 result is recorded for every event", async ({ app }) => {
  const s = await seed(app, { rules: false });
  const before = await decisionsCounted({ flag: "off", shadow_rule: "f", shadow_outcome: "inbox" });
  const plain = await s.send({ object: { ref: "pr-1" } });
  assert.equal(plain.status, 202);
  assert.equal(plain.body.delivery, "wake");
  let row = await stored(plain.body.id);
  assert.equal(row.wakeRule, null, "no rule decided");
  assert.deepEqual([row.shadowWakeOutcome, row.shadowWakeRule], ["inbox", "f"], "step 3 would keep it in the inbox");
  assert.equal(await decisionsCounted({ flag: "off", shadow_rule: "f", shadow_outcome: "inbox" }), before + 1);

  // Stored, but nothing reads it while the flag is off.
  const unfollowed = await s.follow(`app:${s.appKey}/pr-1`, false);
  assert.equal(unfollowed.status, 200, JSON.stringify(unfollowed.body));
  assert.deepEqual(unfollowed.body, { ok: true, target: `app:${s.appKey}/pr-1`, following: false, changed: true, applied: false }, "stored, not applied while off");
  const after = await s.send({ object: { ref: "pr-1" }, relation: "author" });
  assert.equal(after.body.delivery, "wake");
  row = await stored(after.body.id);
  assert.equal(row.wakeRule, null);
  assert.deepEqual([row.shadowWakeOutcome, row.shadowWakeRule], ["hidden", "a"]);
  assert.equal(row.wakeFollow, null, "no follow written while off");
  assert.deepEqual(await s.listedTargets(), ["pr-1"], "an unfollowed Topic is still listed while off");

  const inbox = await s.send({ object: { ref: "pr-2" }, delivery: "inbox" });
  assert.equal(inbox.body.delivery, "inbox");
  assert.equal((await stored(inbox.body.id)).shadowWakeRule, "d");
  const merged = await s.send({ object: { ref: "pr-3" }, category: "merged" });
  assert.equal(merged.body.delivery, "wake", "an inbox-only category changes nothing while off");
  assert.deepEqual([(await stored(merged.body.id)).shadowWakeOutcome, (await stored(merged.body.id)).shadowWakeRule], ["inbox", "d"]);
});

test("flag on: f wakes as delivery says until step 3; a relation wakes (e) and follows the Topic; a followed Topic wakes without one", async ({ app }) => {
  const s = await seed(app, { rules: true });
  const plain = await s.send({ object: { ref: "pr-1" } });
  assert.equal(plain.body.delivery, "wake");
  const plainRow = await stored(plain.body.id);
  assert.deepEqual([plainRow.wakeRule, plainRow.shadowWakeOutcome, plainRow.shadowWakeRule], ["f", "inbox", "f"]);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-1"), null, "no relation: no follow");

  const authored = await s.send({ object: { ref: "pr-2" }, relation: "author" });
  assert.equal(authored.body.delivery, "wake");
  assert.equal(authored.body.warnings, undefined);
  const authoredRow = await stored(authored.body.id);
  assert.deepEqual([authoredRow.wakeRule, authoredRow.wakeFollow, authoredRow.wakePierced], ["e", "auto", false]);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-2"), "followed");

  const later = await s.send({ object: { ref: "pr-2" } });
  const laterRow = await stored(later.body.id);
  assert.deepEqual([laterRow.wakeRule, laterRow.shadowWakeOutcome, laterRow.shadowWakeRule], ["e", "wake", "e"], "followed: wakes at step 3 too");
});

test("flag on: mentioned first on a Topic wakes (b) and follows it, as a mention follows a Raft thread, so a later update without a relation wakes by e (Tenny, Sage)", async ({ app }) => {
  const s = await seed(app, { rules: true });
  const mentioned = await s.send({ object: { ref: "pr-7" }, relation: "mentioned" });
  assert.equal(mentioned.body.delivery, "wake");
  const mentionedRow = await stored(mentioned.body.id);
  assert.deepEqual([mentionedRow.wakeRule, mentionedRow.wakeFollow, mentionedRow.wakePierced], ["b", "auto", true]);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-7"), "followed");

  const later = await s.send({ object: { ref: "pr-7" } });
  const laterRow = await stored(later.body.id);
  assert.deepEqual([laterRow.wakeRule, laterRow.shadowWakeOutcome, laterRow.shadowWakeRule], ["e", "wake", "e"]);
});

test("app-follow and app-mute resolve an App's old key through its aliases, as every lookup by key does, and answer with the current key", async ({ app }) => {
  const s = await seed(app, { rules: true });
  await s.send({ object: { ref: "pr-1" } });
  const oldKey = `old-${s.appKey}`;
  await getDb().insert(oauthClientKeyAliases).values({ key: oldKey, clientId: s.client.id, sourceServerId: s.server.id });
  const followed = await s.follow(`app:${oldKey}/pr-1`, false);
  assert.equal(followed.status, 200, JSON.stringify(followed.body));
  assert.equal(followed.body.target, `app:${s.appKey}/pr-1`);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-1"), "unfollowed");
  const muted = await s.mute({ target: `app:${oldKey}`, muted: true });
  assert.equal(muted.status, 200, JSON.stringify(muted.body));
});

test("flag on: d keeps an inbox-only category, closed and delivery inbox in the inbox, except review_requested and assignee", async ({ app }) => {
  const s = await seed(app, { rules: true });
  for (const [ref, body] of [
    ["pr-1", { category: "merged" }],
    ["pr-2", { object: { ref: "pr-2", state: "closed" } }],
    ["pr-3", { delivery: "inbox" }],
    ["pr-4", { category: "merged", relation: "author" }],
  ] as const) {
    const res = await s.send({ object: { ref }, ...body });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(res.body.delivery, "inbox", ref);
    assert.equal(res.body.warnings, undefined, "an inbox outcome is not explained");
    const row = await stored(res.body.id);
    assert.equal(row.wakeRule, "d", ref);
    assert.equal(row.status, "queued");
  }
  const review = await s.send({ object: { ref: "pr-5", state: "closed" }, relation: "review_requested" });
  assert.equal(review.body.delivery, "wake");
  const reviewRow = await stored(review.body.id);
  assert.deepEqual([reviewRow.wakeRule, reviewRow.wakePierced], ["e", true], "past the App's declaration: counted by the cap");
  const assigned = await s.send({ object: { ref: "pr-6" }, delivery: "inbox", relation: "assignee" });
  assert.equal(assigned.body.delivery, "wake");
  assert.equal((await stored(assigned.body.id)).wakeRule, "e");
  assert.deepEqual((await s.listedTargets()).sort(), ["pr-1", "pr-2", "pr-3", "pr-4", "pr-5", "pr-6"], "every inbox outcome is listed");
  // A closed object doesn't hold back its author: e wakes, now and at step 3, and the cap doesn't count it.
  const authored = await s.send({ object: { ref: "pr-7", state: "closed" }, relation: "author" });
  assert.equal(authored.body.delivery, "wake");
  const authoredRow = await stored(authored.body.id);
  assert.deepEqual(
    [authoredRow.wakeRule, authoredRow.wakePierced, authoredRow.shadowWakeOutcome, authoredRow.shadowWakeRule],
    ["e", false, "wake", "e"],
  );
});

test("flag on: an App or category mute keeps events in the inbox, followed Topics included; only mentioned gets through", async ({ app }) => {
  const s = await seed(app, { rules: true });
  await s.send({ object: { ref: "pr-1" }, relation: "author" });
  const unknown = await s.mute({ target: `app:${s.appKey}`, category: "deploys", muted: true });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, "APP_NOTIFICATION_CATEGORY_UNKNOWN");
  assert.match(unknown.body.error, /its categories are checks, reviews, merged/);
  assert.equal(unknown.body.suggestedNextAction, `raft inbox mute --target "app:${s.appKey}" --category checks`);

  const category = await s.mute({ target: `app:${s.appKey}`, category: "checks", muted: true });
  assert.deepEqual(category.body, { ok: true, target: `app:${s.appKey}`, category: "checks", muted: true, changed: true, applied: true });
  assert.equal((await s.mute({ target: `app:${s.appKey}`, category: "checks", muted: true })).body.changed, false);
  const checks = await s.send({ object: { ref: "pr-1" }, category: "checks", relation: "assignee" });
  assert.equal(checks.body.delivery, "inbox");
  assert.equal((await stored(checks.body.id)).wakeRule, "c");
  const reviews = await s.send({ object: { ref: "pr-1" }, category: "reviews" });
  assert.equal(reviews.body.delivery, "wake", "another category of a followed Topic still wakes");

  assert.equal((await s.mute({ target: `app:${s.appKey}`, muted: true })).body.changed, true);
  const followed = await s.send({ object: { ref: "pr-1" } });
  assert.equal(followed.body.delivery, "inbox", "an App mute holds in a followed Topic");
  assert.equal((await stored(followed.body.id)).wakeRule, "c");
  const mentioned = await s.send({ object: { ref: "pr-2" }, relation: "mentioned" });
  assert.equal(mentioned.body.delivery, "wake");
  assert.deepEqual([(await stored(mentioned.body.id)).wakeRule, (await stored(mentioned.body.id)).wakePierced], ["b", true]);

  assert.equal((await s.mute({ target: `app:${s.appKey}`, muted: false })).body.changed, true);
  const unmuted = await s.send({ object: { ref: "pr-1" } });
  assert.equal(unmuted.body.delivery, "wake");
});

test("flag on: rule a hides an unfollowed Topic: the event stays queued, unlisted and never pushed (D18), and the answer is a plain inbox", async ({ app }) => {
  const s = await seed(app, { rules: true });
  await s.send({ object: { ref: "pr-1" }, relation: "author" });
  await s.send({ object: { ref: "pr-2" } });
  assert.equal((await s.follow(`app:${s.appKey}/pr-1`, false)).body.changed, true);
  assert.deepEqual(await s.listedTargets(), ["pr-2"], "the unfollowed Topic leaves the list");

  const hidden = await s.send({ object: { ref: "pr-1" }, relation: "author", externalEventId: "hidden-1" });
  assert.equal(hidden.status, 202);
  assert.deepEqual(Object.keys(hidden.body).sort(), ["deduped", "delivery", "expiresAt", "id", "objectRef", "payloadHash", "status"]);
  assert.equal(hidden.body.delivery, "inbox", "the App is told inbox, never that the agent unfollowed");
  assert.equal(hidden.body.status, "queued");
  const row = await stored(hidden.body.id);
  assert.equal(row.status, "queued", "not delivered, not suppressed");
  assert.equal(row.deliveredAt, null);
  assert.equal(row.consumedVia, null);
  assert.ok(row.wakeCoalescedAt instanceof Date, "never pushed");
  assert.deepEqual([row.wakeRule, row.wakeFollow], ["a", null]);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-1"), "unfollowed", "author never follows it again");
  assert.deepEqual(await s.listedTargets(), ["pr-2"]);
  const repeat = await s.send({ object: { ref: "pr-1" }, relation: "author", externalEventId: "hidden-1" });
  assert.equal(repeat.body.deduped, true);
  assert.equal(repeat.body.delivery, "inbox");
});

test("flag on: App muted and Topic unfollowed, an assignee event follows it again and lists it again, but only into the inbox (Tenny); mentioned wakes", async ({ app }) => {
  const s = await seed(app, { rules: true });
  await s.send({ object: { ref: "pr-1" }, delivery: "inbox" });
  await s.follow(`app:${s.appKey}/pr-1`, false);
  await s.mute({ target: `app:${s.appKey}`, muted: true });
  assert.deepEqual(await s.listedTargets(), []);

  const assigned = await s.send({ object: { ref: "pr-1" }, relation: "assignee" });
  assert.equal(assigned.body.delivery, "inbox", "following again never wakes by itself");
  assert.equal(assigned.body.warnings, undefined);
  const row = await stored(assigned.body.id);
  assert.deepEqual([row.wakeRule, row.wakeFollow, row.wakePierced], ["c", "refollow", false]);
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-1"), "followed");
  assert.deepEqual(await s.listedTargets(), ["pr-1"], "listed again");

  await s.send({ object: { ref: "pr-2" }, delivery: "inbox" });
  await s.follow(`app:${s.appKey}/pr-2`, false);
  const mentioned = await s.send({ object: { ref: "pr-2" }, relation: "mentioned" });
  assert.equal(mentioned.body.delivery, "wake");
  const mentionedRow = await stored(mentioned.body.id);
  assert.deepEqual([mentionedRow.wakeRule, mentionedRow.wakeFollow, mentionedRow.wakePierced], ["b", "refollow", true]);
});

test("flag on: Topic unfollowed, App not muted, 21 assignee events in an hour: 20 wake, the 21st goes to the inbox and the App is warned", async ({ app }) => {
  const s = await seed(app, { rules: true });
  const outcomes: string[] = [];
  let last: { body: any } | null = null;
  for (let index = 0; index < 21; index += 1) {
    const ref = `pr-${index}`;
    await s.send({ object: { ref }, delivery: "inbox", category: "checks" });
    assert.equal((await s.follow(`app:${s.appKey}/${ref}`, false)).status, 200);
    last = await s.send({ object: { ref }, relation: "assignee", category: "checks" });
    outcomes.push(last.body.delivery);
    if (index < 20) assert.equal(last.body.warnings, undefined);
  }
  assert.deepEqual(outcomes, [...Array(20).fill("wake"), "inbox"]);
  assert.equal(last!.body.warnings.length, 1);
  assert.match(last!.body.warnings[0], /^wake capped: this app has woken this agent 20 times in the last hour/);
  const capped = await stored(last!.body.id);
  assert.deepEqual([capped.wakeRule, capped.wakeFollow, capped.wakePierced], ["e", "refollow", false]);
  const pierced = await getDb().select({ id: thirdPartyAgentEvents.id }).from(thirdPartyAgentEvents)
    .where(and(eq(thirdPartyAgentEvents.agentId, s.agent.id), eq(thirdPartyAgentEvents.wakePierced, true)));
  assert.equal(pierced.length, 20, "only actual wakes count");
  // A plain relation wake in a Topic never unfollowed does not count, so it still wakes.
  const plain = await s.send({ object: { ref: "pr-new" }, relation: "assignee" });
  assert.equal(plain.body.delivery, "wake");
});

test("app-follow and app-mute: a bare app:<app> is no Topic, a Topic is not muted, an App that never wrote to the agent is unknown", async ({ app }) => {
  const s = await seed(app, { rules: true });
  const none = await s.follow(`app:${s.appKey}/pr-1`, false);
  assert.equal(none.status, 404, "no notices from it yet");
  assert.equal(none.body.suggestedNextAction, "raft inbox check");
  await s.send({ object: { ref: "pr-1" } });
  const bare = await s.follow(`app:${s.appKey}`, false);
  assert.equal(bare.status, 400);
  assert.equal(bare.body.code, "APP_TOPIC_REQUIRED");
  assert.equal(bare.body.suggestedNextAction, `raft inbox mute --target "app:${s.appKey}"`);
  const unknownTopic = await s.follow(`app:${s.appKey}/pr-9`, false);
  assert.equal(unknownTopic.status, 404);
  assert.equal(unknownTopic.body.suggestedNextAction, "raft inbox check");
  const topicMute = await s.mute({ target: `app:${s.appKey}/pr-1`, muted: true });
  assert.equal(topicMute.status, 400);
  assert.equal(topicMute.body.code, "APP_MUTE_WHOLE_APP");
  const system = await s.mute({ target: "app:system.artifacts", muted: true });
  assert.equal(system.status, 400);
  assert.equal(system.body.code, "APP_CHOICE_UNSUPPORTED");
  const systemTopicMute = await s.mute({ target: "app:system.artifacts/pt_00000000-0000-4000-8000-000000000001", muted: true });
  assert.equal(systemTopicMute.status, 400);
  assert.equal(systemTopicMute.body.code, "APP_MUTE_WHOLE_APP");
  const otherSystem = await s.follow("app:system.reminder/12345678", false);
  assert.equal(otherSystem.status, 400);
  assert.equal(otherSystem.body.code, "APP_CHOICE_UNSUPPORTED");
  const other = await s.mute({ target: "app:nobody-wrote", muted: true });
  assert.equal(other.status, 404);
  assert.equal(other.body.suggestedNextAction, "raft inbox check");
  const conversation = await s.follow("#general", true);
  assert.equal(conversation.status, 400);
  assert.equal(conversation.body.code, "INVALID_TARGET");
  assert.equal(conversation.body.suggestedNextAction, "raft inbox check");

  assert.equal((await s.follow(`app:${s.appKey}/pr-1`, true)).body.changed, true);
  assert.equal((await s.follow(`app:${s.appKey}/pr-1`, true)).body.changed, false);
  assert.equal((await s.mute({ target: `app:${s.appKey}`, muted: false })).body.changed, false);
});

test("a Topic choice lapses 30 days after its last event expires: it reads as absent, a reused ref is a new Topic, and the sweep deletes it", async ({ app }) => {
  const s = await seed(app, { rules: true });
  const now = new Date();
  const longAgo = new Date(now.getTime() - APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS - 60_000);
  await setAppTopicChoice({ agentId: s.agent.id, clientId: s.client.id, objectRef: "pr-old", state: "unfollowed", topicExpiresAt: longAgo });
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-old"), null);
  const reused = await s.send({ object: { ref: "pr-old" }, relation: "author" });
  assert.equal(reused.body.delivery, "wake", "a new Topic, not an unfollowed one");
  assert.equal((await stored(reused.body.id)).wakeFollow, "auto");
  assert.equal(await topicState(s.agent.id, s.client.id, "pr-old"), "followed");

  await setAppTopicChoice({ agentId: s.agent.id, clientId: s.client.id, objectRef: "pr-gone", state: "unfollowed", topicExpiresAt: longAgo });
  // An event about a Topic keeps its row alive for 30 more days past its expiry.
  await s.send({ object: { ref: "pr-1" } });
  await s.follow(`app:${s.appKey}/pr-1`, false);
  await s.send({ object: { ref: "pr-1" }, ttlSeconds: 3600 });
  assert.ok(await pruneLapsedAppTopicChoices() >= 1);
  const left = await getDb().select({ objectRef: agentAppNotificationChoices.objectRef }).from(agentAppNotificationChoices)
    .where(eq(agentAppNotificationChoices.agentId, s.agent.id));
  assert.deepEqual(left.map((row) => row.objectRef).sort(), ["pr-1", "pr-old"]);
});

const RELATION_DOCS = "https://docs.raft.build/developers/login-with-raft/#relation-how-the-event-involves-this-agent";
const RELATION_MISSING = `relation missing: an event without a relation wakes the agent today, but a coming Raft release will add such events to the agent's inbox without waking it. Send relation (author, assignee, mentioned or review_requested) to keep waking it; see ${RELATION_DOCS}.`;
const RELATION_UNKNOWN_OWNER = `relation unknown: "owner" is not a relation Raft knows, so this event has none; an event without a relation wakes the agent today, but a coming Raft release will add such events to the agent's inbox without waking it. Send relation (author, assignee, mentioned or review_requested) to keep waking it; see ${RELATION_DOCS}.`;

async function relationWarningsCounted(code: string): Promise<number> {
  const metric = await appEventRelationWarningsTotal.get();
  return metric.values.filter((value) => value.labels.code === code).reduce((sum, value) => sum + value.value, 0);
}

for (const rules of [false, true]) {
  test(`flag ${rules ? "on" : "off"}: step 3 is told ahead to a new waking event without a known relation, delivered as before; a relation, a hold by what the App sent or a repeat is not warned`, async ({ app }) => {
    const traceSink = new MemoryTraceSink();
    app.app.set("serverTracer", new BasicTracer({ sink: traceSink }));
    const s = await seed(app, { rules });
    const lastSpanWarning = () => traceSink.getAllSpans().filter((span) => span.name === "server.oauth.agent_event.ingest").at(-1)?.attrs?.relation_warning;
    const [missingBefore, unknownBefore] = [await relationWarningsCounted("relation_missing"), await relationWarningsCounted("relation_unknown")];

    const missing = await s.send({ object: { ref: "pr-1" }, externalEventId: "e-1" });
    assert.deepEqual([missing.status, missing.body.status, missing.body.delivery], [202, "queued", "wake"], "woken as before");
    assert.deepEqual(missing.body.warnings, [RELATION_MISSING]);
    const missingRow = await stored(missing.body.id);
    assert.deepEqual([missingRow.wakeRule, missingRow.shadowWakeRule, missingRow.delivery], [rules ? "f" : null, "f", "wake"]);
    assert.equal(lastSpanWarning(), "relation_missing");

    const unknown = await s.send({ object: { ref: "pr-2" }, relation: "owner" });
    assert.deepEqual([unknown.status, unknown.body.delivery], [202, "wake"]);
    assert.deepEqual(unknown.body.warnings, [RELATION_UNKNOWN_OWNER], "replaces the plain unknown-relation warning");
    assert.equal(lastSpanWarning(), "relation_unknown");
    assert.deepEqual([await relationWarningsCounted("relation_missing"), await relationWarningsCounted("relation_unknown")], [missingBefore + 1, unknownBefore + 1]);

    const known = await s.send({ object: { ref: "pr-3" }, relation: "author" });
    assert.deepEqual([known.body.delivery, known.body.warnings], ["wake", undefined]);
    assert.equal(lastSpanWarning(), "none");

    // Held at d by what the App sent: step 3 changes nothing, so no warning
    // (an unknown relation keeps its plain warning).
    for (const body of [{ delivery: "inbox" }, { category: "merged" }, { object: { ref: "pr-4", state: "closed" } }, { delivery: "inbox", relation: "owner" }]) {
      const held = await s.send({ object: { ref: "pr-4" }, ...body });
      assert.equal(held.status, 202, JSON.stringify(held.body));
      assert.deepEqual(held.body.warnings, "relation" in body ? ['relation "owner" is not one Raft knows (author, assignee, mentioned, review_requested): the event was treated as having no relation.'] : undefined, JSON.stringify(body));
      assert.equal(lastSpanWarning(), "none");
    }

    const repeat = await s.send({ object: { ref: "pr-1" }, externalEventId: "e-1" });
    assert.deepEqual([repeat.status, repeat.body.deduped, repeat.body.warnings], [200, true, undefined], "a repeat was told already");
  });
}

test("flag on: the step-3 warning reads only what the App sent: a muted App's event without a relation is warned the same, its inbox outcome unexplained", async ({ app }) => {
  const s = await seed(app, { rules: true });
  await s.send({ object: { ref: "pr-1" }, relation: "author" });
  await s.mute({ target: `app:${s.appKey}`, muted: true });
  const res = await s.send({ object: { ref: "pr-1" } });
  assert.equal(res.body.delivery, "inbox");
  assert.deepEqual(res.body.warnings, [RELATION_MISSING]);
  assert.equal((await stored(res.body.id)).wakeRule, "c");
});
