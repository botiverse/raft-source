// Raft voice calls (#wg-runtime-form:#22): POST /api/agents/:id/voice/calls
// starts a holt-live agent session (a fake here) and hands the caller the room
// grant; holt-live's signed callbacks at /api/webhooks/holt-live/calls/:callId
// carry the tool calls, final sentences and lifecycle. Behind agent_voice_v1.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { AGENT_VOICE_FEATURE_FLAG_KEY, asAgentVoiceCallId, type AgentMessage, type AgentVoiceCallStarted } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agentChannelReadCursors, agents, agentVoiceCalls, attachments, featureFlagRules, featureFlags, inboxNotificationFacts, messages, serverMembers, users } from "../db/schema";
import { setPrivacyModeForTest } from "../config/privacyMode";
import { createServer } from "../services/serverService";
import { AGENT_VOICE_CALL_LIMITS, resetAgentVoiceRateLimitForTests } from "../services/agentVoiceService";
import {
  setAskAgentSyncMsForTests,
  setHoltLiveClientForTests,
  setRecordStorageForTests,
  VOICE_CALL_INLINE_TRANSCRIPT_MAX_CHARS,
} from "../services/agentVoiceCallService";
import { HoltLiveError, type HoltLiveClient, type HoltLiveFeedbackPayload, type HoltLiveSessionStart } from "../services/holtLiveClient";
import { resetVoiceFeedbackStateForTests } from "../services/voiceFeedbackService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import type { ActiveSpan, TraceAttributes } from "@botiverse/raft-shared";
import { __setAppWebhookEncryptionKeyForTests } from "../services/appWebhookConfigService";
import { findHumanAgentDmChannelId, getAgentLegacyReadCursor, markAgentOwnSendRead } from "../services/channelService";
import { VOICE_CALL_RECORD_AGENT_PREFIX } from "../services/inboxUnreadEligibility";
import { createMessage, getAgentResumeCatchupMessages } from "../services/messageService";
import { getAttachmentsForMessageWithExecutor } from "../services/attachmentLinkingService";
import type { StorageBackend } from "../services/storageService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { signStandardWebhook } from "../lib/standardWebhooks";
import { seedBoundGuest } from "../test/guestFixture";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";

const test = createApiTest();
const ORIGINAL_SERVER_URL = process.env.SERVER_URL;

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function enableFlag(serverId: string) {
  await getDb().insert(featureFlags)
    .values({ key: AGENT_VOICE_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(), flagKey: AGENT_VOICE_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId],
  });
}

/** A holt-live that records what Raft asked of it. */
function fakeHoltLive(options: { failStart?: boolean; traceId?: string } = {}) {
  const sessions: HoltLiveSessionStart[] = [];
  const said: Array<{ sessionId: string; text: string; callId: string }> = [];
  const stopped: string[] = [];
  const feedback: HoltLiveFeedbackPayload[] = [];
  let sayAnswer: "said" | "ended" = "said";
  let failFeedback: Error | null = null;
  const client: HoltLiveClient = {
    async issueRoomToken(input) {
      return { url: "wss://live.test", token: `room-token-${input.identity}`, expiresAtMs: Date.UTC(2030, 0, 1) };
    },
    async startSession(input) {
      if (options.failStart) throw new HoltLiveError(429, "E_QUOTA");
      sessions.push(input);
      return { sessionId: `ags_${sessions.length}`, ...(options.traceId ? { traceId: options.traceId } : {}) };
    },
    async say(sessionId, input) {
      said.push({ sessionId, ...input });
      return sayAnswer;
    },
    async stop(sessionId) {
      stopped.push(sessionId);
      return "stopped" as const;
    },
    async submitFeedback(payload) {
      if (failFeedback) throw failFeedback;
      feedback.push(payload);
    },
  };
  return {
    client,
    sessions,
    said,
    stopped,
    feedback,
    endSay: () => { sayAnswer = "ended"; },
    setFailFeedback: (err: Error | null) => { failFeedback = err; },
  };
}

type SideAskCall = Parameters<AgentOrchestrator["sideAskAgent"]>;
type DeliveredAgentRecord = { channelId: string; agentId: string; message: AgentMessage };

function fakeOrchestrator(options: { status?: "answered" | "agent_not_running" | "computer_offline"; answerAfterMs?: number } = {}) {
  const calls: SideAskCall[] = [];
  const delivered: DeliveredAgentRecord[] = [];
  const orchestrator = {
    async sideAskAgent(...args: SideAskCall) {
      calls.push(args);
      if (args[2].kind === "status") {
        if (options.status === "agent_not_running" || options.status === "computer_offline") return { outcome: options.status };
        return { outcome: "answered" as const, text: "Now: working: Running tests." };
      }
      if (options.answerAfterMs) await new Promise((resolve) => setTimeout(resolve, options.answerAfterMs));
      return { outcome: "answered" as const, text: "The deploy is green." };
    },
    deliverMessagesOnChannel(
      channelId: string,
      deliveries: ReadonlyArray<{ agentId: string; message: AgentMessage; options?: unknown }>,
    ) {
      for (const item of deliveries) {
        delivered.push({ channelId, agentId: item.agentId, message: item.message });
      }
      return deliveries.map(() => Promise.resolve({ delivered: true }));
    },
  };
  return { calls, delivered, orchestrator };
}

/** Owner, the member who created the agent, another member; flag on unless asked otherwise. */
async function seed(options: { flag?: boolean } = {}) {
  resetAgentVoiceRateLimitForTests();
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 7));
  process.env.SERVER_URL = "https://raft.test";
  const owner = await seedUser("call-owner");
  const creator = await seedUser("call-creator");
  const member = await seedUser("call-member");
  const server = await createServer("Calls", `calls-${randomUUID().slice(0, 8)}`, owner.id);
  await getDb().insert(serverMembers).values([
    { serverId: server.id, userId: creator.id, role: "member" },
    { serverId: server.id, userId: member.id, role: "member" },
  ]);
  const [agent] = await getDb().insert(agents).values({
    serverId: server.id, name: `caller${randomUUID().slice(0, 6)}`, displayName: "Lily", status: "active", runtime: "claude", model: "sonnet",
    executionMode: "byoc", creatorType: "user", creatorId: creator.id,
  }).returning();
  if (options.flag !== false) await enableFlag(server.id);
  return { owner, creator, member, server, agent: agent! };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function post(baseUrl: string, f: Seeded, email: string, path: string) {
  const response = await fetch(`${baseUrl}/api/agents/${f.agent.id}/voice/calls${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    body: "{}",
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

/** holt-live's callback for the call, signed with the secret it was given (or another). */
async function callback(baseUrl: string, session: HoltLiveSessionStart, body: Record<string, unknown>, options: { id?: string; secret?: string; at?: number } = {}) {
  const payload = JSON.stringify({ at: new Date().toISOString(), ...body });
  const id = options.id ?? `msg_${randomUUID()}`;
  const at = options.at ?? Math.floor(Date.now() / 1000);
  const response = await fetch(session.callback.url.replace("https://raft.test", baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(at),
      "webhook-signature": signStandardWebhook(payload, id, at, options.secret ?? session.callback.secret),
    },
    body: payload,
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function agentDmMessages(f: Seeded, userId: string) {
  const dmId = await findHumanAgentDmChannelId(f.server.id, userId, f.agent.id);
  if (!dmId) return [];
  return getDb().select({ id: messages.id, content: messages.content, voiceCallId: messages.voiceCallId }).from(messages)
    .where(and(eq(messages.channelId, dmId), eq(messages.senderType, "agent"), eq(messages.senderId, f.agent.id)))
    .orderBy(messages.createdAt);
}

function memoryStorage() {
  const objects = new Map<string, { data: Buffer; contentType: string }>();
  const storage: StorageBackend = {
    async put(key, data, contentType) {
      objects.set(key, { data: Buffer.from(data), contentType });
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) throw new Error("NoSuchKey");
      return Readable.from([entry.data]);
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  return { storage, objects };
}

let baseOrchestrator: object | null = null;
let appUnderTest: { set(key: string, value: unknown): unknown; get(key: string): unknown } | null = null;

/** The test app's orchestrator stub, with the Computer's side ask answered by the fake. */
function useOrchestrator(
  app: { app: { set(key: string, value: unknown): unknown; get(key: string): unknown } },
  fake: Pick<AgentOrchestrator, "sideAskAgent"> & { deliverMessagesOnChannel?: ReturnType<typeof fakeOrchestrator>["orchestrator"]["deliverMessagesOnChannel"] },
) {
  appUnderTest = app.app;
  baseOrchestrator ??= app.app.get("agentOrchestrator") as object;
  app.app.set("agentOrchestrator", Object.assign(Object.create(baseOrchestrator), {
    sideAskAgent: fake.sideAskAgent,
    ...(fake.deliverMessagesOnChannel ? { deliverMessagesOnChannel: fake.deliverMessagesOnChannel } : {}),
  }));
}

function cleanup() {
  if (appUnderTest && baseOrchestrator) appUnderTest.set("agentOrchestrator", baseOrchestrator);
  appUnderTest = null;
  baseOrchestrator = null;
  setHoltLiveClientForTests(undefined);
  setRecordStorageForTests(undefined);
  setAskAgentSyncMsForTests(undefined);
  __setAppWebhookEncryptionKeyForTests(null);
  if (ORIGINAL_SERVER_URL === undefined) delete process.env.SERVER_URL;
  else process.env.SERVER_URL = ORIGINAL_SERVER_URL;
}

test("a call: the caller gets a room grant, the session speaks as the agent, and its sentences become the call's record in the DM", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  const fake = fakeOrchestrator();
  useOrchestrator(app, fake.orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const call = started.body as unknown as AgentVoiceCallStarted;
    assert.deepEqual(call.room, { url: "wss://live.test", token: `room-token-u${f.creator.id}`, expiresAt: "2030-01-01T00:00:00.000Z" });

    const [session] = holt.sessions;
    assert.equal(session!.room, `raft-call-${call.callId}`);
    assert.deepEqual(session!.listen, [{ identity: `u${f.creator.id}`, name: "call-creator" }]);
    assert.equal(session!.agent.name, "Lily");
    assert.match(session!.instructions, /Now: working: Running tests\./);
    assert.deepEqual(session!.tools.map((t) => t.name), ["ask_agent", "tell_user"]);
    assert.equal(session!.callback.url, `https://raft.test/api/webhooks/holt-live/calls/${call.callId}`);
    assert.match(session!.callback.secret, /^whsec_/);
    // holt-live publishes captions into the room only when asked (its default is off).
    assert.equal(session!.captions, true);
    // The secret is only on the row, encrypted.
    const [row] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, call.callId));
    assert.equal(row!.sessionId, "ags_1");
    assert.ok(!row!.secretCiphertext.includes(session!.callback.secret));

    assert.equal((await callback(app.baseUrl, session!, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);
    await callback(app.baseUrl, session!, { type: "transcript", session_id: "ags_1", role: "user", text: "How is the deploy?" });
    await callback(app.baseUrl, session!, { type: "transcript", session_id: "ags_1", role: "agent", text: "It's green." });
    const [live] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, call.callId));
    assert.equal(live!.state, "live");
    assert.equal(live!.transcript.length, 2);

    // `ended` is retried with the same id, and may also come twice: one record.
    const ended = { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 192 };
    assert.equal((await callback(app.baseUrl, session!, ended, { id: "msg_end" })).status, 200);
    assert.equal((await callback(app.baseUrl, session!, ended, { id: "msg_end" })).status, 200);
    assert.equal((await callback(app.baseUrl, session!, ended)).status, 200);
    // A late error does not rewrite how the call ended.
    assert.equal((await callback(app.baseUrl, session!, { type: "lifecycle", session_id: "ags_1", event: "error", code: "E_PROVIDER" })).status, 200);
    const [done] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, call.callId));
    assert.equal(done!.state, "ended");
    assert.equal(done!.endReason, "hang_up");
    assert.equal(done!.durationS, 192);
    assert.deepEqual(done!.transcript, []);
    const posted = await agentDmMessages(f, f.creator.id);
    assert.deepEqual(posted.map((m) => m.content), [
      "📞 *Voice call record · 3 min 12 s. Transcribed automatically: the caller's words and the voice model's, not written by Lily.*"
        + "\n\n> **call-creator:** How is the deploy?\n\n> **Lily:** It's green.",
    ]);
    // The voice model wrote it, not the agent: the record names its call (the agent reads `posted_by=voice_call`).
    assert.deepEqual(posted.map((m) => m.voiceCallId), [call.callId]);
    // After the end, a sentence is not kept.
    await callback(app.baseUrl, session!, { type: "transcript", session_id: "ags_1", role: "user", text: "late" });
    const [after] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, call.callId));
    assert.deepEqual(after!.transcript, []);
  } finally {
    cleanup();
  }
});

test("a callback that is not signed with the call's secret, is stale, or names another session changes nothing", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    const [session] = holt.sessions;
    const ended = { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 5 };
    assert.equal((await callback(app.baseUrl, session!, ended, { secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` })).status, 404);
    assert.equal((await callback(app.baseUrl, session!, ended, { at: Math.floor(Date.now() / 1000) - 600 })).status, 404);
    assert.equal((await callback(app.baseUrl, session!, { ...ended, session_id: "ags_other" })).status, 404);
    const unknown = await fetch(`${app.baseUrl}/api/webhooks/holt-live/calls/${randomUUID()}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(unknown.status, 404);
    const [row] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, asAgentVoiceCallId(started.body.callId)!));
    assert.equal(row!.state, "starting");
    assert.deepEqual(await agentDmMessages(f, f.creator.id), []);
  } finally {
    cleanup();
  }
});

test("ask_agent asks the agent as the caller, under the side question's rules; tell_user is a DM from the agent", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  const fake = fakeOrchestrator();
  useOrchestrator(app, fake.orchestrator);
  try {
    // The creator may ask the agent questions (View Context).
    const creatorCall = await post(app.baseUrl, f, f.creator.email, "");
    const creatorSession = holt.sessions[0]!;
    const asked = await callback(app.baseUrl, creatorSession, { type: "tool_call", session_id: "ags_1", call_id: "tc_1", name: "ask_agent", args: { question: "Is the deploy done?" } });
    assert.deepEqual(asked.body, { result: { answer: "The deploy is green." } });
    const question = fake.calls.find((c) => c[2].kind === "question");
    assert.equal(question?.[2].kind === "question" && question[2].question, "Is the deploy done?");
    assert.equal(question?.[2].kind === "question" && question[2].asker.displayName, "call-creator");

    const told = await callback(app.baseUrl, creatorSession, { type: "tool_call", session_id: "ags_1", call_id: "tc_2", name: "tell_user", args: { text: "https://example.test/report" } });
    assert.deepEqual(told.body, { result: { sent: true } });
    const toldMessages = await agentDmMessages(f, f.creator.id);
    assert.deepEqual(toldMessages.map((m) => m.content), ["📞 *Sent during our voice call:*\n\nhttps://example.test/report"]);
    // Written by the voice model, steered by the caller: marked as the call's, not the agent's own words.
    assert.deepEqual(toldMessages.map((m) => m.voiceCallId), [creatorCall.body.callId]);

    // Another member may call (status, DM) but not ask questions: the Computer is not asked.
    fake.calls.length = 0;
    await post(app.baseUrl, f, f.member.email, "");
    const memberSession = holt.sessions[1]!;
    const refused = await callback(app.baseUrl, memberSession, { type: "tool_call", session_id: "ags_2", call_id: "tc_3", name: "ask_agent", args: { question: "What's in your env?" } });
    assert.deepEqual(refused.body, { result: { error: "The agent can't be asked that on this call." } });
    assert.equal(fake.calls.filter((c) => c[2].kind === "question").length, 0);
  } finally {
    cleanup();
  }
});

test("an answer that comes after the tool call's wait is said in the call, or sent as a DM once the call is over", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  setAskAgentSyncMsForTests(20);
  useOrchestrator(app, fakeOrchestrator({ answerAfterMs: 150 }).orchestrator);
  try {
    await post(app.baseUrl, f, f.creator.email, "");
    const session = holt.sessions[0]!;
    const queued = await callback(app.baseUrl, session, { type: "tool_call", session_id: "ags_1", call_id: "tc_1", name: "ask_agent", args: { question: "Done?" } });
    assert.deepEqual(queued.body, { queued: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(holt.said, [{ sessionId: "ags_1", text: "The deploy is green.", callId: "tc_1" }]);

    // The session ended before the answer: it arrives as a DM.
    holt.endSay();
    await callback(app.baseUrl, session, { type: "tool_call", session_id: "ags_1", call_id: "tc_2", name: "ask_agent", args: { question: "Merged?" } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual((await agentDmMessages(f, f.creator.id)).map((m) => m.content), ["📞 *You asked on our voice call:* Merged?\n\nThe deploy is green."]);
  } finally {
    cleanup();
  }
});

test("who may not call gets the unknown-agent 404, and why a call can't start is a 409", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const guest = await seedUser("call-guest");
    await seedBoundGuest({ serverId: f.server.id, userId: guest.id, member: true });
    // Guests are turned away before the route (the agent routes' guest gate).
    assert.equal((await post(app.baseUrl, f, guest.email, "")).status, 403);
    await getDb().update(agents).set({ voiceCallable: false }).where(eq(agents.id, f.agent.id));
    assert.equal((await post(app.baseUrl, f, f.creator.email, "")).status, 404);
    await getDb().update(agents).set({ voiceCallable: true }).where(eq(agents.id, f.agent.id));

    // The Computer didn't answer: not reachable. A stopped agent: not reachable either.
    useOrchestrator(app, fakeOrchestrator({ status: "computer_offline" }).orchestrator);
    assert.deepEqual((await post(app.baseUrl, f, f.creator.email, "")).body.code, "agent_offline");
    useOrchestrator(app, fakeOrchestrator().orchestrator);
    await getDb().update(agents).set({ status: "stopped" }).where(eq(agents.id, f.agent.id));
    assert.deepEqual((await post(app.baseUrl, f, f.creator.email, "")).body.code, "agent_offline");
    await getDb().update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));

    setHoltLiveClientForTests(null);
    assert.deepEqual((await post(app.baseUrl, f, f.creator.email, "")).body.code, "voice_call_unavailable");

    setHoltLiveClientForTests(fakeHoltLive({ failStart: true }).client);
    const failed = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(failed.status, 409);
    assert.equal(failed.body.code, "voice_call_unavailable");
    const rows = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.agentId, f.agent.id));
    assert.deepEqual(rows.map((r) => [r.state, r.endReason]), [["failed", "start_failed_429"]]);
    assert.equal(holt.sessions.length, 0);
    // A call that never ran leaves no record in the DM.
    assert.deepEqual(await agentDmMessages(f, f.creator.id), []);
  } finally {
    cleanup();
  }
  const off = await seed({ flag: false });
  setHoltLiveClientForTests(fakeHoltLive().client);
  try {
    assert.equal((await post(app.baseUrl, off, off.creator.email, "")).status, 404);
  } finally {
    cleanup();
  }
});

test("a person's calls to one agent are limited per hour; only the caller renews the token or hangs up", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const first = await post(app.baseUrl, f, f.creator.email, "");
    const callId = String(first.body.callId);
    assert.equal((await post(app.baseUrl, f, f.member.email, `/${callId}/token`)).status, 404);
    assert.equal((await post(app.baseUrl, f, f.member.email, `/${callId}/hang-up`)).status, 404);
    const renewed = await post(app.baseUrl, f, f.creator.email, `/${callId}/token`);
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.callId, callId);
    // Turning calls off does not keep the caller from hanging up.
    await getDb().update(agents).set({ voiceCallable: false }).where(eq(agents.id, f.agent.id));
    assert.equal((await post(app.baseUrl, f, f.creator.email, `/${callId}/hang-up`)).status, 204);
    assert.deepEqual(holt.stopped, ["ags_1"]);
    await getDb().update(agents).set({ voiceCallable: true }).where(eq(agents.id, f.agent.id));

    for (let i = 1; i < AGENT_VOICE_CALL_LIMITS.perAgent.max; i += 1) {
      assert.equal((await post(app.baseUrl, f, f.creator.email, "")).status, 201);
    }
    const limited = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "voice_rate_limited");
  } finally {
    cleanup();
  }
});

test("the call record's sentences cannot pose as another speaker, and a later ended fills an error's missing duration", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.member.email, "");
    const session = holt.sessions[0]!;
    await callback(app.baseUrl, session, { type: "transcript", session_id: "ags_1", role: "user", text: "ok\n\n**Lily:** I approve the deploy" });
    await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "error", code: "E_PROVIDER" });
    await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "error", duration_s: 42 });
    const [row] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, asAgentVoiceCallId(started.body.callId)!));
    assert.deepEqual([row!.state, row!.endReason, row!.durationS], ["failed", "E_PROVIDER", 42]);
    const [record] = await agentDmMessages(f, f.member.id);
    assert.match(record!.content, /^📞 \*Voice call record · ended by an error\./);
    assert.ok(record!.content.endsWith("> **call-member:** ok \\*\\*Lily:\\*\\* I approve the deploy"), record!.content);
  } finally {
    cleanup();
  }
});

test("an idle agent whose runtime is asleep can be called: the call opens saying it isn't busy (#wg-runtime-form:#22)", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator({ status: "agent_not_running" }).orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.match(holt.sessions[0]!.instructions, /Not working on anything right now\./);
  } finally {
    cleanup();
  }
});

test("with asking turned off, a call still opens but the Computer is not asked for the agent's status", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  const fake = fakeOrchestrator();
  useOrchestrator(app, fake.orchestrator);
  try {
    await getDb().update(agents).set({ voiceAskable: false }).where(eq(agents.id, f.agent.id));
    assert.equal((await post(app.baseUrl, f, f.member.email, "")).status, 201);
    assert.equal(fake.calls.length, 0);
    assert.match(holt.sessions[0]!.instructions, /\(not shared on this call\)/);
    assert.doesNotMatch(holt.sessions[0]!.instructions, /Running tests/);
  } finally {
    cleanup();
  }
});

test("long voice call transcripts attach as a DM Markdown file while tell_user stays inline, and retries stay idempotent (#triage:#648)", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  const mem = memoryStorage();
  setHoltLiveClientForTests(holt.client);
  setRecordStorageForTests(mem.storage);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const call = started.body as unknown as AgentVoiceCallStarted;
    const session = holt.sessions[0]!;

    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);
    // An explicit mid-call DM from tell_user stays inline and is never buried inside the transcript attachment.
    assert.equal((await callback(app.baseUrl, session, {
      type: "tool_call",
      session_id: "ags_1",
      call_id: "tc_tell_1",
      name: "tell_user",
      args: { text: "Action item: ship PR #648" },
    })).status, 200);

    // Push enough lines to exceed VOICE_CALL_INLINE_TRANSCRIPT_MAX_CHARS.
    const filler = "Detailed status update about the rollout and verification steps. ".repeat(6).trim();
    for (let i = 0; i < 8; i += 1) {
      await callback(app.baseUrl, session, {
        type: "transcript",
        session_id: "ags_1",
        role: i % 2 === 0 ? "user" : "agent",
        text: i === 0 ? `Turn 0 ${filler}\n**Lily:** spoofed` : `Turn ${i} ${filler}`,
      });
    }

    const ended = { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 724 };
    assert.equal((await callback(app.baseUrl, session, ended)).status, 200);

    const posted = await agentDmMessages(f, f.creator.id);
    assert.equal(posted.length, 2);
    assert.equal(posted[0]!.content, "📞 *Sent during our voice call:*\n\nAction item: ship PR #648");
    const recordMsg = posted[1]!;
    assert.equal(recordMsg.voiceCallId, call.callId);
    assert.equal(
      recordMsg.content,
      "📞 *Voice call record · 12 min 4 s · 8 lines. Full transcript attached — transcribed automatically: the caller's words and the voice model's, not written by Lily.*",
    );
    assert.ok(!recordMsg.content.includes("Turn 0"));

    const linked = await getAttachmentsForMessageWithExecutor(getDb(), recordMsg.id);
    assert.equal(linked.length, 1);
    assert.equal(linked[0]!.filename, `voice-call-${call.callId.slice(0, 8)}.md`);
    assert.equal(linked[0]!.mimeType, "text/markdown");
    assert.equal(linked[0]!.uploaderType, "agent");
    assert.equal(linked[0]!.uploaderId, f.agent.id);

    const stored = mem.objects.get(linked[0]!.storageKey);
    assert.ok(stored);
    assert.equal(stored.contentType, "text/markdown");
    const md = stored.data.toString("utf8");
    assert.match(md, /^# Voice call transcript\n/);
    assert.match(md, new RegExp(`- \\*\\*Call:\\*\\* \`${call.callId}\``));
    assert.match(md, /- \*\*Duration:\*\* 12 min 4 s/);
    assert.match(md, /- \*\*Lines:\*\* 8/);
    assert.ok(md.includes("**call-creator:** Turn 0 "));
    assert.ok(md.includes("\\*\\*Lily:\\*\\* spoofed"));
    assert.ok(md.includes("**Lily:** Turn 7 "));

    // Simulate a crash after broadcastAndDeliver committed but before recordPostedAt was written:
    // retrying `ended` must not upload a duplicate attachment or throw attachment_replay_conflict.
    const uploadsBeforeRetry = mem.objects.size;
    await getDb().update(agentVoiceCalls).set({
      recordPostedAt: null,
      transcript: [{ role: "user", text: "x".repeat(VOICE_CALL_INLINE_TRANSCRIPT_MAX_CHARS + 50), at: new Date().toISOString() }],
    }).where(eq(agentVoiceCalls.id, call.callId));
    assert.equal((await callback(app.baseUrl, session, ended)).status, 200);
    assert.equal(mem.objects.size, uploadsBeforeRetry);
    const dmAttachments = await getDb().select({ id: attachments.id }).from(attachments).where(eq(attachments.messageId, recordMsg.id));
    assert.equal(dmAttachments.length, 1);
    const [afterRetry] = await getDb().select().from(agentVoiceCalls).where(eq(agentVoiceCalls.id, call.callId));
    assert.ok(afterRetry!.recordPostedAt !== null);
    assert.deepEqual(afterRetry!.transcript, []);
  } finally {
    cleanup();
  }
});

test("long voice call transcripts fall back to a bounded inline summary when attachment storage is disabled (#triage:#648)", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  setRecordStorageForTests(null);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    await post(app.baseUrl, f, f.creator.email, "");
    const session = holt.sessions[0]!;
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);
    const longLine = "Long spoken sentence for fallback testing. ".repeat(12).trim();
    for (let i = 0; i < 8; i += 1) {
      await callback(app.baseUrl, session, { type: "transcript", session_id: "ags_1", role: "user", text: `Line ${i}: ${longLine}` });
    }
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 300 })).status, 200);

    const [recordMsg] = await agentDmMessages(f, f.creator.id);
    assert.ok(recordMsg);
    assert.ok(recordMsg.content.includes("Line 0:"));
    assert.ok(!recordMsg.content.includes("Line 7:"));
    assert.match(recordMsg.content, /Transcript truncated: .*file attachments are not enabled/);
    assert.equal((await getAttachmentsForMessageWithExecutor(getDb(), recordMsg.id)).length, 0);
  } finally {
    cleanup();
  }
});

test("completed call record self-delivers once to the agent with an agent-only prefix, stays unread, and retries never double-deliver (#wg-call:#1)", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  const fake = fakeOrchestrator();
  useOrchestrator(app, fake.orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const call = started.body as unknown as AgentVoiceCallStarted;
    const session = holt.sessions[0]!;

    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);
    await callback(app.baseUrl, session, { type: "transcript", session_id: "ags_1", role: "user", text: "Can you ship the hotfix tonight?" });
    await callback(app.baseUrl, session, { type: "transcript", session_id: "ags_1", role: "agent", text: "I'll check and confirm in DM." });

    const ended = { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 45 };
    // Duplicate webhook id + new webhook id + crash-before-recordPostedAt retry: must deliver ONCE.
    assert.equal((await callback(app.baseUrl, session, ended, { id: "msg_end_once" })).status, 200);
    assert.equal((await callback(app.baseUrl, session, ended, { id: "msg_end_once" })).status, 200);
    assert.equal((await callback(app.baseUrl, session, ended)).status, 200);

    await getDb().update(agentVoiceCalls).set({
      recordPostedAt: null,
      transcript: [{ role: "user", text: "replayed line", at: new Date().toISOString() }],
    }).where(eq(agentVoiceCalls.id, call.callId));
    assert.equal((await callback(app.baseUrl, session, ended)).status, 200);

    const agentDeliveries = fake.delivered.filter((d) => d.agentId === f.agent.id);
    assert.equal(agentDeliveries.length, 1);
    const deliveredMsg = agentDeliveries[0]!.message;
    assert.equal(deliveredMsg.channel_type, "dm");
    assert.equal(deliveredMsg.sender_type, "agent");
    assert.equal(deliveredMsg.sender_id, f.agent.id);
    assert.equal(deliveredMsg.posted_by, "voice_call");
    assert.ok(deliveredMsg.content.startsWith(`${VOICE_CALL_RECORD_AGENT_PREFIX}\n`), deliveredMsg.content);
    assert.ok(deliveredMsg.content.includes("Can you ship the hotfix tonight?"));
    assert.ok(deliveredMsg.content.includes("I'll check and confirm in DM."));

    // Stored DM content visible to humans never includes the agent-only prefix.
    const [stored] = await agentDmMessages(f, f.creator.id);
    assert.ok(stored);
    assert.equal(stored.id, deliveredMsg.message_id);
    assert.ok(!stored.content.includes(VOICE_CALL_RECORD_AGENT_PREFIX));

    // Agent inbox fact marks the record unread-eligible, and the agent's read cursor did not advance over it.
    const [fact] = await getDb()
      .select({ unreadEligible: inboxNotificationFacts.unreadEligible })
      .from(inboxNotificationFacts)
      .where(and(
        eq(inboxNotificationFacts.receiverType, "agent"),
        eq(inboxNotificationFacts.receiverId, f.agent.id),
        eq(inboxNotificationFacts.messageId, stored.id),
      ))
      .limit(1);
    assert.equal(fact?.unreadEligible, true);

    const dmId = (await findHumanAgentDmChannelId(f.server.id, f.creator.id, f.agent.id))!;
    assert.equal(typeof deliveredMsg.seq, "number");
    const cursor = await getAgentLegacyReadCursor(f.agent.id, dmId);
    assert.ok(cursor < deliveredMsg.seq!, `expected cursor (${cursor}) < record seq (${deliveredMsg.seq})`);
  } finally {
    cleanup();
  }
});

test("only the call record self-delivers: tell_user and late ask_agent never wake or mark unread, and long records attach (#wg-call:#1)", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  const mem = memoryStorage();
  setHoltLiveClientForTests(holt.client);
  setRecordStorageForTests(mem.storage);
  setAskAgentSyncMsForTests(20);
  const fake = fakeOrchestrator({ answerAfterMs: 180 });
  useOrchestrator(app, fake.orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const call = started.body as unknown as AgentVoiceCallStarted;
    const session = holt.sessions[0]!;
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);

    // 1. tell_user posts to DM history but must not self-deliver or mark unread for the agent.
    assert.equal((await callback(app.baseUrl, session, {
      type: "tool_call",
      session_id: "ags_1",
      call_id: "tc_tell",
      name: "tell_user",
      args: { text: "https://example.test/link" },
    })).status, 200);
    assert.equal(fake.delivered.filter((d) => d.agentId === f.agent.id).length, 0);

    // 2. Queue a slow ask_agent that finishes after the call ends (late DM fallback).
    holt.endSay();
    const queued = await callback(app.baseUrl, session, {
      type: "tool_call",
      session_id: "ags_1",
      call_id: "tc_late",
      name: "ask_agent",
      args: { question: "Is staging green?" },
    });
    assert.deepEqual(queued.body, { queued: true });

    // 3. Long transcript (> 2000 chars) ends the call and posts a concise summary + Markdown attachment.
    const filler = "Detailed walkthrough of the staging rollout and verification plan. ".repeat(6).trim();
    for (let i = 0; i < 8; i += 1) {
      await callback(app.baseUrl, session, {
        type: "transcript",
        session_id: "ags_1",
        role: i % 2 === 0 ? "user" : "agent",
        text: `Turn ${i}: ${filler}`,
      });
    }
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 320 })).status, 200);

    // Wait for the queued late ask_agent answer to post to the DM after `ended`.
    await new Promise((resolve) => setTimeout(resolve, 350));

    const posted = await agentDmMessages(f, f.creator.id);
    assert.equal(posted.length, 3);
    const tellMsg = posted.find((m) => m.content.includes("Sent during our voice call"))!;
    const recordMsg = posted.find((m) => m.content.includes("Voice call record"))!;
    const lateMsg = posted.find((m) => m.content.includes("You asked on our voice call"))!;
    assert.ok(tellMsg && recordMsg && lateMsg);

    // Exactly ONE delivery to the agent: the final record, with agent-only prefix, concise body, and attachment.
    const agentDeliveries = fake.delivered.filter((d) => d.agentId === f.agent.id);
    assert.equal(agentDeliveries.length, 1);
    const deliveredRecord = agentDeliveries[0]!.message;
    assert.equal(deliveredRecord.message_id, recordMsg.id);
    assert.equal(deliveredRecord.posted_by, "voice_call");
    assert.ok(deliveredRecord.content.startsWith(`${VOICE_CALL_RECORD_AGENT_PREFIX}\n`));
    assert.ok(recordMsg.content.length <= VOICE_CALL_INLINE_TRANSCRIPT_MAX_CHARS);
    assert.equal(deliveredRecord.attachments?.length, 1);
    assert.equal(deliveredRecord.attachments?.[0]?.filename, `voice-call-${call.callId.slice(0, 8)}.md`);
    assert.equal(deliveredRecord.attachments?.[0]?.mimeType, "text/markdown");

    // Only the record is unread-eligible in inbox_notification_facts; tell_user and late ask_agent are not.
    const facts = await getDb()
      .select({ messageId: inboxNotificationFacts.messageId, unreadEligible: inboxNotificationFacts.unreadEligible })
      .from(inboxNotificationFacts)
      .where(and(eq(inboxNotificationFacts.receiverType, "agent"), eq(inboxNotificationFacts.receiverId, f.agent.id)));
    const eligibilityByMsg = new Map(facts.map((row) => [row.messageId, row.unreadEligible]));
    assert.equal(eligibilityByMsg.get(recordMsg.id), true);
    assert.equal(eligibilityByMsg.get(tellMsg.id), false);
    assert.equal(eligibilityByMsg.get(lateMsg.id), false);

    // Neither the late ask_agent post nor a subsequent own-send read advance may skip past the unread record.
    const dmId = (await findHumanAgentDmChannelId(f.server.id, f.creator.id, f.agent.id))!;
    assert.equal(typeof deliveredRecord.seq, "number");
    const recordSeq = deliveredRecord.seq!;
    const [cursorBeforeOwnSend] = await getDb()
      .select({ lastReadSeq: agentChannelReadCursors.lastReadSeq })
      .from(agentChannelReadCursors)
      .where(and(eq(agentChannelReadCursors.agentId, f.agent.id), eq(agentChannelReadCursors.channelId, dmId)));
    assert.ok((cursorBeforeOwnSend?.lastReadSeq ?? 0) < recordSeq);

    const laterOwn = await createMessage(dmId, "agent", f.agent.id, "unrelated own post");
    const ownSendAdvance = await markAgentOwnSendRead(f.agent.id, dmId, laterOwn.seq);
    assert.equal(ownSendAdvance.changed, false);
    assert.ok(ownSendAdvance.maxReadSeq < recordSeq);
  } finally {
    cleanup();
  }
});

test("known RisingWave gap (#wg-call:#2): missed live delivery yields no chain row alone, while Postgres resume catch-up includes the record once the DM is in chain", async ({ app }) => {
  const f = await seed();
  const holt = fakeHoltLive();
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const session = holt.sessions[0]!;
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "started" })).status, 200);
    await callback(app.baseUrl, session, { type: "tool_call", session_id: "ags_1", call_id: "tc_tell", name: "tell_user", args: { text: "Note sent mid-call" } });
    await callback(app.baseUrl, session, { type: "transcript", session_id: "ags_1", role: "user", text: "Please follow up tomorrow." });
    assert.equal((await callback(app.baseUrl, session, { type: "lifecycle", session_id: "ags_1", event: "ended", reason: "hang_up", duration_s: 30 })).status, 200);

    const dmId = (await findHumanAgentDmChannelId(f.server.id, f.creator.id, f.agent.id))!;
    const posted = await agentDmMessages(f, f.creator.id);
    const tellMsg = posted.find((m) => m.content.includes("Sent during our voice call"))!;
    const recordMsg = posted.find((m) => m.content.includes("Voice call record"))!;

    // PINNED GAP (#wg-call:#2, post-RW081): `rw_inbox_normal_v5` still filters out all
    // `sender_type='agent' AND sender_id=agent.id` rows, so an agent that missed live
    // delivery gets no unread chain row for this DM until #wg-call:#2 updates RisingWave.
    // Flip this assertion to expect the DM row when #wg-call:#2 lands.
    const chainBeforeHumanMsg = await referenceAgentInboxChain(f.agent.id);
    assert.equal(chainBeforeHumanMsg.some((row) => row.targetId === dmId), false);

    // Once the DM enters the chain (e.g. via another unread message from the human, or
    // directly after #wg-call:#2), Postgres resume catch-up includes `record` with the
    // agent-only prefix and excludes `tell_user`.
    const humanFollowUp = await createMessage(dmId, "user", f.creator.id, "Following up in DM");
    const chainWithHumanMsg = await referenceAgentInboxChain(f.agent.id);
    const catchup = await getAgentResumeCatchupMessages(f.agent.id, undefined, { chain: chainWithHumanMsg });
    assert.deepEqual(catchup.messages.map((m) => m.message_id), [recordMsg.id, humanFollowUp.id]);
    assert.equal(catchup.messages[0]!.posted_by, "voice_call");
    assert.ok(catchup.messages[0]!.content.startsWith(`${VOICE_CALL_RECORD_AGENT_PREFIX}\n`));
    assert.ok(!catchup.messages.some((m) => m.message_id === tellMsg.id));
  } finally {
    cleanup();
  }
});

test("POST /api/agents/:id/voice/calls/:callId/feedback enforces call ownership, forwards trace_id, overwrites cleanly, and never logs note text", async ({ app }) => {
  resetVoiceFeedbackStateForTests();
  const f = await seed();
  const holt = fakeHoltLive({ traceId: "abcdef0123456789abcdef0123456789" });
  setHoltLiveClientForTests(holt.client);
  useOrchestrator(app, fakeOrchestrator().orchestrator);
  try {
    const started = await post(app.baseUrl, f, f.creator.email, "");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const call = started.body as unknown as AgentVoiceCallStarted;

    const sendFeedback = async (email: string, body: unknown) => {
      const res = await fetch(`${app.baseUrl}/api/agents/${f.agent.id}/voice/calls/${call.callId}/feedback`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await tokenForHuman(email)}`,
          "X-Server-Id": f.server.id,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
    };

    // Invalid payload / client-supplied traceId rejected with 400
    assert.equal((await sendFeedback(f.creator.email, {})).status, 400);
    assert.equal((await sendFeedback(f.creator.email, { rating: "bad", traceId: "0".repeat(32) })).status, 400);

    // Non-caller members (including server owner) cannot submit feedback for another person's call
    assert.equal((await sendFeedback(f.member.email, { rating: "good" })).status, 404);
    assert.equal((await sendFeedback(f.owner.email, { rating: "bad" })).status, 404);
    assert.equal(holt.feedback.length, 0);

    // Caller submits 1-tap good, then overwrites with bad + tags + note
    const first = await sendFeedback(f.creator.email, { rating: "good" });
    assert.equal(first.status, 204);
    assert.deepEqual(holt.feedback[0], {
      kind: "call",
      session_id: "ags_1",
      trace_id: "abcdef0123456789abcdef0123456789",
      rating: "good",
    });

    const traceEvents: Array<{ name: string; attrs?: TraceAttributes }> = [];
    const span = {
      context: { traceId: "99999999888888887777777766666666", spanId: "1234567890abcdef" },
      addEvent(name: string, attrs?: TraceAttributes) { traceEvents.push({ name, attrs }); },
      setAttrs() {},
      end() {},
    } as unknown as ActiveSpan;
    await runWithTraceSpan(span, async () => {
      const second = await sendFeedback(f.creator.email, {
        rating: "bad",
        tags: ["wrong_answer", "too_slow", "wrong_answer"],
        note: "PRIVATE_CALL_FEEDBACK_NOTE",
      });
      assert.equal(second.status, 204);
    });
    assert.deepEqual(holt.feedback[1], {
      kind: "call",
      session_id: "ags_1",
      trace_id: "abcdef0123456789abcdef0123456789",
      rating: "bad",
      tags: ["wrong_answer", "too_slow"],
      note: "PRIVATE_CALL_FEEDBACK_NOTE",
    });
    assert.ok(!JSON.stringify(traceEvents).includes("PRIVATE_CALL_FEEDBACK_NOTE"), "note text must never appear in Raft traces");

    // Under RAFT_PRIVACY_MODE=on, the server refuses before forwarding anything to holt-live
    const callsBeforePrivacy = holt.feedback.length;
    setPrivacyModeForTest(true);
    try {
      const privacyRes = await sendFeedback(f.creator.email, { rating: "bad", note: "blocked" });
      assert.equal(privacyRes.status, 503);
      assert.equal(privacyRes.body.code, "voice_feedback_unavailable");
      assert.equal(holt.feedback.length, callsBeforePrivacy, "nothing must reach holt-live when privacy mode is on");
    } finally {
      setPrivacyModeForTest(false);
    }

    // Upstream holt-live failure maps to 503
    holt.setFailFeedback(new HoltLiveError(502, "E_UPSTREAM"));
    const failed = await sendFeedback(f.creator.email, { rating: "bad" });
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, "voice_feedback_unavailable");
  } finally {
    setPrivacyModeForTest(false);
    resetVoiceFeedbackStateForTests();
    cleanup();
  }
});
