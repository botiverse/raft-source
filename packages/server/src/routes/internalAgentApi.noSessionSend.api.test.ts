// #154: a send a `raft proc` job makes while its agent has no session (the
// daemon proxy's X-Raft-No-Session) is posted but reads nothing as seen: no
// freshness or card hold, no gate event, the agent's read position unmoved,
// and the post is no send-hold baseline, so the next session's send is still
// held for what the agent never saw. The header is read only on a Computer's
// runner key; while the server sees the agent with a live launch, the request
// is refused with a retryable 409, never served as an ordinary one.
// Reverse-verified: drop `!noSession &&` from shouldRunSendFreshness and the
// first send is held; drop the noSession read skip in messageService and the
// last test's read position moves; drop the noSessionPostMark and the next send is not
// held (the own post is its baseline); drop the live-launch refusal and the
// live-launch test's send is sent; drop the `issuedVia === "computer"` check
// and a person's key with the header is not held.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, onTestFinished } from "vitest";
import { NO_SESSION_LAUNCH_LIVE_CODE, RAFT_NO_SESSION_HEADER } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { eq } from "drizzle-orm";
import { attestedSendEvents, messages, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, getAgentLegacyReadCursor, markAgentLegacyRead } from "../services/channelService";
import { __resetMessageServiceDepsForTests, createMessage } from "../services/messageService";
import { mintAgentCredential, revokeAgentCredential } from "../services/agentCredentialService";
import { AgentOrchestrator } from "../services/agentOrchestrator";
import { messagePostOriginOf } from "../services/messagePostOrigin";
import { recordInboxNotificationFacts } from "../services/inboxNotificationService";
import * as attestedSendService from "../services/attestedSendService";

const test = createApiTest();

const originalAttestedSendMode = process.env.SLOCK_ATTESTED_SEND_MODE;
beforeEach(() => {
  process.env.SLOCK_ATTESTED_SEND_MODE = "force";
});
afterEach(() => {
  attestedSendService.__resetAttestedSendStateForTest();
  __resetMessageServiceDepsForTests();
  if (originalAttestedSendMode === undefined) delete process.env.SLOCK_ATTESTED_SEND_MODE;
  else process.env.SLOCK_ATTESTED_SEND_MODE = originalAttestedSendMode;
});

async function seed() {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `no-session-${suffix}@slock.test`,
    name: `no-session-${suffix}`,
    displayName: "No Session Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
  }).returning();
  const server = await createServer("No Session Test", `no-session-${suffix}`, owner.id);
  const agent = await createAgent(server.id, "NoSessionBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "no-session-room");
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent.id);
  const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read"], name: "no-session-test", issuedVia: "computer", createdByUserId: null });
  return { serverId: server.id, channelId: channel.id, channelName: channel.name, agentId: agent.id, agentName: agent.name, ownerId: owner.id, apiKey: minted.apiKey, credentialId: minted.credentialId };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

async function humanMessage(fixture: Fixture, content: string) {
  const message = await createMessage(fixture.channelId, "user", fixture.ownerId, content);
  await recordInboxNotificationFacts([{
    receiverType: "agent",
    receiverId: fixture.agentId,
    serverId: fixture.serverId,
    kind: "channel",
    sourceChannelId: fixture.channelId,
    messageId: message.id,
    messageSeq: message.seq,
    activityAt: message.createdAt,
    personalMention: false,
    unreadEligible: true,
  }]);
  return message;
}

async function send(baseUrl: string, fixture: Fixture, body: Record<string, unknown>, noSession: boolean, apiKey = fixture.apiKey) {
  const res = await fetch(`${baseUrl}/internal/agent-api/v2/send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-Agent-Launch-Id": "launch-ended-1",
      ...(noSession ? { [RAFT_NO_SESSION_HEADER]: "1" } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

const gateEvents = async () => (await getDb().select().from(attestedSendEvents)).filter((event) => event.eventType === "gate_triggered");
const heldIds = (body: any) => (body.heldMessages ?? []).map((message: { id: string }) => message.id);

test("a no-session send goes out over unread messages, moves no read position, and the next session's send is still held for them", async ({ app }) => {
  const fixture = await seed();
  const seen = await humanMessage(fixture, "read by the session");
  const unread = await humanMessage(fixture, "arrived after the session ended");
  const cursorBefore = await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId);
  const gatesBefore = (await gateEvents()).length;

  // The job's CLI still carries the ended session's seen fields: ignored.
  const dormant = await send(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "build finished",
    seenUpToSeq: seen.seq,
    seenCards: { channel: null },
  }, true);
  assert.equal(dormant.status, 200, JSON.stringify(dormant.body));
  assert.equal(dormant.body.state, "sent", "no freshness or card hold");
  assert.equal(dormant.body.channelCard, undefined, "no unseen context shown");
  assert.equal(await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId), cursorBefore, "the agent's read position did not move");
  assert.equal((await gateEvents()).length, gatesBefore, "no gate event");
  const [stored] = await getDb().select().from(messages).where(eq(messages.id, dormant.body.messageId));
  assert.deepEqual(messagePostOriginOf(stored?.sentByWorkerLaunchId), { kind: "no_session", launchId: "launch-ended-1" }, "no send-hold baseline");

  // The next session (no header) has not seen the unread message: still held for it.
  const next = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "next session", seenUpToSeq: seen.seq }, false);
  assert.equal(next.body.state, "held", JSON.stringify(next.body));
  assert.deepEqual(heldIds(next.body), [unread.id], "the job's post counts as nothing seen");
});

/**
 * A real orchestrator's cache of the agent, as its own updates leave it (no
 * stub of the decision); `install` puts its agentHasLiveLaunch and
 * cachedAgentHandle into the test app's orchestrator.
 */
function orchestratorCache() {
  const orchestrator = new AgentOrchestrator();
  const internals = orchestrator as unknown as {
    getCachedAgent(agentId: string): Promise<unknown>;
    updateCache(agentId: string, updates: Record<string, unknown>): void;
    agentStateCache: Map<string, unknown>;
  };
  return {
    orchestrator,
    async set(agentId: string, updates: Record<string, unknown>) {
      await internals.getCachedAgent(agentId);
      internals.updateCache(agentId, { status: "active", ...updates });
    },
    forget(agentId: string) {
      internals.agentStateCache.delete(agentId);
    },
    install(app: { get(name: string): unknown }) {
      const stub = app.get("agentOrchestrator") as Pick<AgentOrchestrator, "agentHasLiveLaunch" | "cachedAgentHandle">;
      const original = { agentHasLiveLaunch: stub.agentHasLiveLaunch, cachedAgentHandle: stub.cachedAgentHandle };
      stub.agentHasLiveLaunch = orchestrator.agentHasLiveLaunch.bind(orchestrator);
      stub.cachedAgentHandle = orchestrator.cachedAgentHandle.bind(orchestrator);
      return (): void => { Object.assign(stub, original); };
    },
  };
}

test("agentHasLiveLaunch reads this replica's cache: unknown and idle are no live launch; starting, in a turn, or another launch expected are", async ({ app: _app }) => {
  // `app`: the fixture's database, which seed() writes to.
  const fixture = await seed();
  const cache = orchestratorCache();
  cache.forget(fixture.agentId);
  assert.equal(cache.orchestrator.agentHasLiveLaunch(fixture.agentId, "launch-ended-1"), false, "an agent this replica doesn't know");
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["idle, the ended launch expected", { runtimeState: "running_idle", expectedLaunchId: "launch-ended-1" }, false],
    ["not running", { runtimeState: "not_running", expectedLaunchId: "launch-next" }, false],
    ["starting", { runtimeState: "starting", expectedLaunchId: "launch-ended-1" }, true],
    ["in a turn", { runtimeState: "working", expectedLaunchId: "launch-ended-1" }, true],
    ["thinking", { runtimeState: "thinking", expectedLaunchId: "launch-ended-1" }, true],
    ["another launch expected", { runtimeState: "running_idle", expectedLaunchId: "launch-next" }, true],
  ];
  for (const [label, state, live] of cases) {
    await cache.set(fixture.agentId, state);
    assert.equal(cache.orchestrator.agentHasLiveLaunch(fixture.agentId, "launch-ended-1"), live, label);
  }
  await cache.set(fixture.agentId, { status: "stopped", runtimeState: "working" });
  assert.equal(cache.orchestrator.agentHasLiveLaunch(fixture.agentId, "launch-ended-1"), false, "a stopped agent");
});

test("the header while the server sees a live launch: refused with a retryable 409, never sent as an ordinary send", async ({ app }) => {
  const fixture = await seed();
  const seen = await humanMessage(fixture, "seen");
  await humanMessage(fixture, "not seen");
  const cursorBefore = await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId);
  const cache = orchestratorCache();
  onTestFinished(cache.install(app.app));
  await cache.set(fixture.agentId, { runtimeState: "working", expectedLaunchId: "launch-next" });
  const refused = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "from the job", seenUpToSeq: seen.seq }, true);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, NO_SESSION_LAUNCH_LIVE_CODE);
  assert.equal(refused.body.error, `@${fixture.agentName} has a session again; send the same request again in a few seconds.`);
  assert.equal(refused.body.heldMessages, undefined, "no unseen messages shown");
  assert.equal(await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId), cursorBefore);
  const posted = await getDb().select().from(messages).where(eq(messages.channelId, fixture.channelId));
  assert.equal(posted.some((message) => message.content === "from the job"), false, "nothing posted");

  // The cache says the agent is idle on the ended launch again: honored.
  await cache.set(fixture.agentId, { runtimeState: "running_idle", expectedLaunchId: "launch-ended-1" });
  const sent = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "from the job", seenUpToSeq: seen.seq }, true);
  assert.equal(sent.body.state, "sent", JSON.stringify(sent.body));
});

test("the header on a key not issued to a Computer (a person's) is ignored: an ordinary send, held for what the agent hasn't seen", async ({ app }) => {
  const fixture = await seed();
  const seen = await humanMessage(fixture, "seen");
  const unread = await humanMessage(fixture, "not seen");
  const personal = await mintAgentCredential({ agentId: fixture.agentId, scopes: ["send", "read"], name: "laptop", issuedVia: "human", createdByUserId: fixture.ownerId });
  const held = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "forged", seenUpToSeq: seen.seq }, true, personal.apiKey);
  assert.equal(held.body.state, "held", JSON.stringify(held.body));
  assert.deepEqual(heldIds(held.body), [unread.id]);
});

test("a revoked dormant key (revoked at the handover, or by a person's reset) is refused by the Server with a code the daemon ends the dormancy on", async ({ app }) => {
  const fixture = await seed();
  const before = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "from the job" }, true);
  assert.equal(before.body.state, "sent", JSON.stringify(before.body));
  assert.equal(await revokeAgentCredential({ credentialId: fixture.credentialId, reason: "no_session_ended" }), true);
  const refused = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "late" }, true);
  assert.equal(refused.status, 401, JSON.stringify(refused.body));
  // The daemon proxy's reset handling (agentCredentialProxy.ts) acts on both.
  assert.ok(["agent_credential_revoked", "agent_credential_unknown"].includes(refused.body.code), refused.body.code);
});

test("with nothing unread, a no-session send still moves no read position (not even past its own message); an ordinary one does", async ({ app }) => {
  const fixture = await seed();
  const read = await humanMessage(fixture, "read");
  await markAgentLegacyRead(fixture.agentId, fixture.channelId, read.seq);
  const dormant = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "from the job" }, true);
  assert.equal(dormant.body.state, "sent", JSON.stringify(dormant.body));
  assert.equal(await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId), read.seq);
  const live = await send(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "from the session", seenUpToSeq: dormant.body.messageSeq }, false);
  assert.equal(live.body.state, "sent", JSON.stringify(live.body));
  assert.equal(await getAgentLegacyReadCursor(fixture.agentId, fixture.channelId), live.body.messageSeq, "the control: an ordinary send moves it");
});
