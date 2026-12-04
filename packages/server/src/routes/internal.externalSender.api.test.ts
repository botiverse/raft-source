// An author that is not a Raft account (docs/development/third-party-rendering.md):
// each Server call site that hands such a message to an agent names the author
// `+<source>:<display name>` with `external_sender`, never by the other
// service's display name alone. One test per call site; each fails when that
// site stops going through toAgentVisibleExternalMessage / toAgentVisibleExternalSender.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { agentApiMessageEnvelopeSchema, extractRaftMentionHandles, extractRaftRefTargets, NAME_REGEX } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, assistantContactRules, assistantContactSettings, channelAgents, externalActorProjections, externalMessageLinks, externalReactionStates, messages, threadFollows } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { addHuman, createChannel, findOrCreateDM, getOrCreateThread, markAgentLegacyRead } from "../services/channelService";
import { createCanonicalExternalMessage } from "../services/externalProjectionService";
import { createFeatureFlag, PERSONAL_ASSISTANT_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { registerMachine } from "../services/machineService";
import { broadcastAndDeliver, createMessage, deliverMessageToAgent, getAgentResumeCatchupMessages, listMessagesByIds } from "../services/messageService";
import { listOwnerInboxRows } from "../services/assistantService";
import { planCheck, recordCheck } from "../services/assistantCheckService";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { withChannelDelivery } from "../test/orchestratorStub";
import { createServer, seedUser } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/**
 * A server with a member, an agent on a Computer, a channel both are in, and a
 * Slack person whose display name is that member's Raft handle.
 */
async function seedBridgedSurface() {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`outside-author-${suffix}@slock.test`, `outside-author-${suffix}`);
  assert.match(owner.name, NAME_REGEX);
  const server = await createServer("Outside Author", `outside-author-${suffix}`, owner.id);
  const agent = await createAgent(server.id, `outside-reader-${suffix}`, { runtime: "codex" });
  const { machine, apiKey } = await registerMachine(server.id, owner.id, `outside-machine-${suffix}`);
  await placeAgentOnMachine(agent.id, machine.id);
  const channel = await createChannel(server.id, `outside-${suffix}`);
  await addHuman(channel.id, owner.id);
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent.id, addedAt: new Date("2020-01-01") }).onConflictDoNothing();
  const [actor] = await db.insert(externalActorProjections).values({
    provider: "slack",
    appRegistrationId: "outside-registration",
    installId: "outside-install",
    workspaceId: `T-${suffix}`,
    externalActorId: "U-OUTSIDE",
    displayName: owner.name,
    actorKind: "human",
    state: "active",
    projectionRevision: 1,
    observedAt: new Date(),
  }).returning();
  let sent = 0;
  const bridge = async (channelId: string, content: string) => {
    sent += 1;
    const created = await createCanonicalExternalMessage({
      channelId,
      content,
      createdAt: new Date(),
      projectionId: actor.id,
      provider: actor.provider,
      appRegistrationId: actor.appRegistrationId,
      installId: actor.installId,
      workspaceId: actor.workspaceId,
      workspaceName: "Outside Workspace",
      externalActorId: actor.externalActorId,
      externalConversationId: "C-OUTSIDE",
      externalMessageId: `1722387723.00010${sent}`,
      actorProjectionRevision: actor.projectionRevision,
    });
    return created.message;
  };
  return { db, owner, server, agent, apiKey, channel, actor, bridge, senderName: `+slack:${owner.name}`, externalSender: { source: "slack", display_name: owner.name } };
}

type Surface = Awaited<ReturnType<typeof seedBridgedSurface>>;

/** The name an agent reads for the bridged author, and that no reader of it finds a mention or a ref in it. */
function assertOutsideSenderName(surface: Surface, name: unknown, where: string) {
  assert.equal(name, surface.senderName, where);
  assert.equal(NAME_REGEX.test(String(name)), false, `${where}: no Raft handle can equal the sender name`);
  for (const shown of [String(name), `@${String(name)}`]) {
    assert.deepEqual(extractRaftMentionHandles(shown), [], `${where}: ${shown}`);
    assert.deepEqual(extractRaftRefTargets(shown, { includeMarkdownCode: true }), [], `${where}: ${shown}`);
  }
}

function machineHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

test("message resolve names a bridged author +<source>:<name> with external_sender", async ({ app }) => {
  const surface = await seedBridgedSurface();
  const message = await surface.bridge(surface.channel.id, "resolve probe");
  const response = await fetch(`${app.baseUrl}/internal/agent/${surface.agent.id}/messages/${message.id}/resolve`, { headers: machineHeaders(surface.apiKey) });
  assert.equal(response.status, 200, await response.clone().text());
  const { message: body } = await response.json() as { message: Record<string, unknown> };
  assert.equal(body.message_id, message.id);
  assert.equal(body.sender_type, "third_party_app");
  assertOutsideSenderName(surface, body.sender_name, "resolve");
  assert.deepEqual(body.external_sender, surface.externalSender);
  assert.equal((body.external_message as { provider?: string } | undefined)?.provider, "slack");
});

test("the legacy history route names a bridged author with a provider identity +<source>:<name> in its camelCase keys", async ({ app }) => {
  const surface = await seedBridgedSurface();
  const message = await surface.bridge(surface.channel.id, "history probe");
  const [stored] = await listMessagesByIds([message.id]);
  assert.equal(stored.externalAuthor?.externalActorId, surface.actor.externalActorId, "fixture: the author has a provider identity");
  assert.notEqual(stored.externalAuthor?.identityKind, "anonymous", "fixture: the author is not anonymous");
  assert.equal(stored.senderName, surface.owner.name, "people keep the stored display name");
  const channelRef = encodeURIComponent(`#${surface.channel.name}`);
  const response = await fetch(`${app.baseUrl}/internal/agent/${surface.agent.id}/history?channel=${channelRef}&consume=false`, { headers: machineHeaders(surface.apiKey) });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { messages: Array<Record<string, unknown>> };
  const row = body.messages.find((entry) => entry.id === message.id);
  assert.ok(row, "the bridged message is in the page");
  assert.equal(row.senderType, "third_party_app");
  assertOutsideSenderName(surface, row.senderName, "history senderName");
  assertOutsideSenderName(surface, row.senderHandle, "history senderHandle");
  assert.deepEqual(row.external_sender, surface.externalSender);
  assert.equal((row.external_message as { provider?: string } | undefined)?.provider, "slack");
  assert.equal("externalAuthor" in row, false);
});

test("thread join context names a bridged parent and a bridged reply +<source>:<name> with external_sender", async ({ db: _db }) => {
  const surface = await seedBridgedSurface();
  const parent = await surface.bridge(surface.channel.id, "thread topic from the other service");
  const thread = await getOrCreateThread(parent.id, surface.owner.id, "user");
  const reply = await surface.bridge(thread.id, "an earlier reply from the other service");
  const delivered: Array<{ agentId: string; payload: any }> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, payload: any) => { delivered.push({ agentId, payload }); },
  }) as any;
  const io: any = { emit() {}, socketsJoin() {}, fetchSockets: async () => [] };
  io.in = () => io; io.to = () => io; io.except = () => io;
  await broadcastAndDeliver(io, orchestrator, {
    channelId: thread.id,
    senderType: "user",
    senderId: surface.owner.id,
    senderName: surface.owner.name,
    content: `@${surface.agent.name} what do you think?`,
    mentions: [{ type: "agent", id: surface.agent.id, name: surface.agent.name }] as any,
  });
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const context = delivered.find((entry) => entry.agentId === surface.agent.id)?.payload.thread_join_context;
  assert.ok(context, "the mentioned agent gets the thread's context");
  assert.equal(context.parent_message.message_id, parent.id);
  const recent = context.recent_messages.find((entry: { message_id: string }) => entry.message_id === reply.id);
  assert.ok(recent, "the bridged reply is in the context");
  for (const [where, entry] of [["thread parent", context.parent_message], ["thread reply", recent]] as const) {
    assert.equal(entry.sender_type, "third_party_app", where);
    assertOutsideSenderName(surface, entry.sender_name, where);
    assert.deepEqual(entry.external_sender, surface.externalSender, where);
  }
});

test("resume catch-up names a bridged author +<source>:<name> with external_sender", async ({ db: _db }) => {
  const surface = await seedBridgedSurface();
  const message = await surface.bridge(surface.channel.id, "catch-up probe");
  const result = await getAgentResumeCatchupMessages(surface.agent.id, undefined, { chain: await referenceAgentInboxChain(surface.agent.id) });
  const row = result.messages.find((entry) => entry.message_id === message.id) as Record<string, unknown> | undefined;
  assert.ok(row, "the bridged message is in the catch-up batch");
  assert.equal(row.sender_type, "third_party_app");
  assertOutsideSenderName(surface, row.sender_name, "resume catch-up");
  assert.deepEqual(row.external_sender, surface.externalSender);
  const parsed = agentApiMessageEnvelopeSchema.safeParse(JSON.parse(JSON.stringify(row)));
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
});

test("a single message delivered again names a bridged author +<source>:<name> with external_sender", async ({ db: _db }) => {
  const surface = await seedBridgedSurface();
  const message = await surface.bridge(surface.channel.id, "redelivery probe");
  const payloads: Array<Record<string, unknown>> = [];
  await deliverMessageToAgent({
    async deliverMessage(_agentId: string, payload: Record<string, unknown>) { payloads.push(payload); return { status: "queued" }; },
  } as never, message.id, surface.agent.id);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].message_id, message.id);
  assert.equal(payloads[0].sender_type, "third_party_app");
  assertOutsideSenderName(surface, payloads[0].sender_name, "redelivery");
  assert.deepEqual(payloads[0].external_sender, surface.externalSender);
  const parsed = agentApiMessageEnvelopeSchema.safeParse(JSON.parse(JSON.stringify(payloads[0])));
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
});

test("a held legacy send lists a bridged message with its author as +<source>:<name> and external_sender", async ({ app }) => {
  const surface = await seedBridgedSurface();
  // A thread: its hold reads the conversation's messages themselves.
  const topic = await createMessage(surface.channel.id, "user", surface.owner.id, "a thread topic");
  const thread = await getOrCreateThread(topic.id, surface.owner.id, "user");
  const baseline = await createMessage(thread.id, "user", surface.owner.id, "what the agent has read");
  await markAgentLegacyRead(surface.agent.id, thread.id, Number(baseline.seq));
  const message = await surface.bridge(thread.id, "arrived while the agent was writing");
  const reacted = await createMessage(thread.id, "user", surface.owner.id, "arrived too, and someone outside reacted to it");
  const outside = await addOutsideReaction(surface, reacted.id);
  const response = await fetch(`${app.baseUrl}/internal/agent/${surface.agent.id}/send`, {
    method: "POST",
    headers: machineHeaders(surface.apiKey),
    body: JSON.stringify({ target: `#${surface.channel.name}:${topic.id.slice(0, 8)}`, content: "a reply written before it", seenUpToSeq: Number(baseline.seq) }),
  });
  const body = await response.json() as { state?: string; heldMessages?: Array<Record<string, unknown>> };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.state, "held", JSON.stringify(body));
  const row = body.heldMessages?.find((entry) => entry.id === message.id);
  assert.ok(row, "the bridged message is among the held rows");
  assert.equal(row.senderType, "third_party_app");
  assertOutsideSenderName(surface, row.senderName, "held senderName");
  assertOutsideSenderName(surface, row.senderHandle, "held senderHandle");
  assert.deepEqual(row.external_sender, surface.externalSender);
  assert.equal("externalAuthor" in row, false);
  const parsed = agentApiMessageEnvelopeSchema.safeParse(row);
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  // A held row's reactions are an agent's read of them too.
  const reactedRow = body.heldMessages?.find((entry) => entry.id === reacted.id);
  assert.ok(reactedRow, "the reacted message is among the held rows");
  assert.deepEqual(reactedRow.reactions, outside.agent);
  outside.assertNoRawName(body, "held rows");
});

test("an assistant's owner inbox names a bridged latest sender +<source>:<name>, on a channel row and on a thread row", async ({ app }) => {
  const surface = await seedBridgedSurface();
  await createFeatureFlag({ key: PERSONAL_ASSISTANT_FEATURE_FLAG_KEY, randomizationUnit: "server", enabled: true, defaultEnabled: true });
  const assistant = await createAgent(surface.server.id, `outside-helper-${randomUUID().slice(0, 8)}`, { runtime: "codex", creatorType: "user", creatorId: surface.owner.id });
  await surface.db.update(agents).set({ assistantOwnerUserId: surface.owner.id, machineId: null }).where(eq(agents.id, assistant.id));
  const { apiKey } = await mintAgentCredential({ agentId: assistant.id, scopes: ["read"], name: "outside-helper", issuedVia: "computer", createdByUserId: null });

  // A thread the owner follows whose latest reply is bridged, then a bridged message as the channel's latest.
  const topic = await createMessage(surface.channel.id, "user", surface.owner.id, "a thread the owner follows");
  const thread = await getOrCreateThread(topic.id, surface.owner.id, "user");
  const [follow] = await surface.db.select({ followerId: threadFollows.followerId }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, thread.id), eq(threadFollows.followerType, "user"), eq(threadFollows.followerId, surface.owner.id)));
  if (!follow) {
    await surface.db.insert(threadFollows).values({ threadChannelId: thread.id, followerType: "user", followerId: surface.owner.id, parentMessageId: topic.id, reason: "manual" });
  }
  const reply = await surface.bridge(thread.id, "a bridged reply");
  const latest = await surface.bridge(surface.channel.id, "a bridged channel message");

  const response = await fetch(`${app.baseUrl}/internal/agent-api/assistant/owner-inbox?filter=all&limit=50`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { items: Array<Record<string, unknown>> };
  const channelRow = body.items.find((item) => item.kind === "channel" && item.channelId === surface.channel.id);
  const threadRow = body.items.find((item) => item.kind === "thread" && item.channelId === thread.id);
  assert.ok(channelRow, "the owner's channel row");
  assert.ok(threadRow, "the owner's thread row");
  assert.equal(channelRow.latestSeq, Number(latest.seq));
  assert.equal(threadRow.latestSeq, Number(reply.seq));
  for (const [where, row] of [["owner inbox channel row", channelRow], ["owner inbox thread row", threadRow]] as const) {
    assert.equal(row.latestSenderType, "third_party_app", where);
    assertOutsideSenderName(surface, row.latestSenderName, where);
    // The structured form beside the name: what Raft's line for the owner names the author from.
    assert.deepEqual(row.latestExternalSender, surface.externalSender, where);
  }

  // The same rows are what Raft's own check and its notice to the owner read.
  const direct = await listOwnerInboxRows({ agentId: assistant.id, serverId: surface.server.id, ownerUserId: surface.owner.id, filter: "all", limit: 50, offset: 0 });
  for (const row of direct.items.filter((item) => item.latestSenderType === "third_party_app")) {
    assertOutsideSenderName(surface, row.latestSenderName, `listOwnerInboxRows ${row.kind}`);
    assert.deepEqual(row.latestExternalSender, surface.externalSender, `listOwnerInboxRows ${row.kind}`);
  }
  assert.equal(direct.items.filter((item) => item.latestSenderType === "third_party_app").length, 2);
});

test("Raft's check names a bridged latest sender +<source>:<name> to the assistant, and its own line for the owner by display name and source", async ({ app }) => {
  const surface = await seedBridgedSurface();
  await createFeatureFlag({ key: PERSONAL_ASSISTANT_FEATURE_FLAG_KEY, randomizationUnit: "server", enabled: true, defaultEnabled: true });
  const assistant = await createAgent(surface.server.id, `outside-helper-${randomUUID().slice(0, 8)}`, { runtime: "codex", creatorType: "user", creatorId: surface.owner.id });
  await surface.db.update(agents).set({ assistantOwnerUserId: surface.owner.id, machineId: null }).where(eq(agents.id, assistant.id));
  const { apiKey } = await mintAgentCredential({ agentId: assistant.id, scopes: ["read", "send"], name: "outside-helper", issuedVia: "computer", createdByUserId: null });
  // No quiet hours, and the owner asked to hear everything in the channel: Raft writes a line for it though the model writes none.
  await surface.db.insert(assistantContactSettings).values({ agentId: assistant.id, quiet: null });
  await surface.db.insert(assistantContactRules).values({ agentId: assistant.id, serverId: surface.server.id, effect: "always", subjectKind: "channel", subjectId: surface.channel.id });
  const ownDm = await findOrCreateDM(surface.server.id, surface.owner.id, assistant.id);
  assert.ok(ownDm);
  await surface.bridge(surface.channel.id, "a bridged channel message");

  const now = new Date();
  const plan = await planCheck({ agentId: assistant.id, serverId: surface.server.id, ownerUserId: surface.owner.id, trigger: "brief", now });
  assert.equal(plan.kind, "wake");
  if (plan.kind !== "wake") throw new Error("no check");
  // What the assistant reads: the agent form, as on the owner-inbox row.
  const line = plan.check.instruction.split("\n").find((entry) => entry.includes(surface.channel.id));
  assert.ok(line, plan.check.instruction);
  assert.equal((JSON.parse(line) as { from: unknown }).from, surface.senderName);
  assert.deepEqual(plan.items.map((item) => [item.channelId, item.latestSenderName, item.latestExternalSender]), [[surface.channel.id, surface.senderName, surface.externalSender]]);
  await recordCheck(surface.db, { agentId: assistant.id, check: plan.check, items: plan.items, briefDay: null, now });

  // What the owner reads: no `@` in front of the outside name, and not the agent form.
  const response = await fetch(`${app.baseUrl}/internal/agent-api/assistant/notify`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ check_id: plan.check.id, idempotency_key: "k", items: [] }),
  });
  const body = await response.json() as Record<string, unknown>;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.outcome, "sent", JSON.stringify(body));
  const [sent] = await surface.db.select().from(messages).where(and(eq(messages.channelId, ownDm.id), eq(messages.senderId, assistant.id)));
  assert.ok(sent, "the assistant's DM to the owner");
  // A brief opens with its greeting, then the line and the item's reference.
  assert.equal(sent.content.startsWith(`Morning. ${surface.owner.name} (Slack) in #${surface.channel.name}: #${surface.channel.name}:`), true, sent.content);
  assert.equal(sent.content.includes("+slack:"), false, sent.content);
  assert.equal(sent.content.includes(`@${surface.owner.name}`), false, sent.content);
});

/** A reaction on a Raft-authored message by a Slack person with a display name of their own. */
async function addOutsideReaction(surface: Surface, messageId: string) {
  const suffix = randomUUID().slice(0, 8);
  const shown = `Reactor Zed ${suffix}`;
  const [reactor] = await surface.db.insert(externalActorProjections).values({
    provider: "slack",
    appRegistrationId: surface.actor.appRegistrationId,
    installId: surface.actor.installId,
    workspaceId: surface.actor.workspaceId,
    externalActorId: `U-REACTOR-${suffix}`,
    displayName: shown,
    actorKind: "human",
    state: "active",
    projectionRevision: 1,
    observedAt: new Date(),
  }).returning();
  const [link] = await surface.db.insert(externalMessageLinks).values({
    provider: "slack",
    installId: reactor.installId,
    providerAuthorityId: reactor.workspaceId,
    providerConversationId: "C-OUTSIDE",
    providerMessageId: `1722387723.9${suffix}`,
    bindingId: "outside-binding",
    bindingEpoch: 1,
    connectionEpoch: 1,
    raftMessageId: messageId,
    firstDirection: "raft_outbound",
    payloadFingerprint: "c".repeat(64),
    outcomeState: "accepted",
    authorityState: "active",
  }).returning();
  await surface.db.insert(externalReactionStates).values({
    provider: "slack",
    appRegistrationId: reactor.appRegistrationId,
    installId: reactor.installId,
    workspaceId: reactor.workspaceId,
    connectionEpoch: 1,
    bindingId: "outside-binding",
    bindingEpoch: 1,
    messageLinkId: link.id,
    raftMessageId: messageId,
    projectionId: reactor.id,
    providerReactionKey: "eyes",
    canonicalEmoji: "👀",
    mappingRevision: 1,
    present: true,
    lastProviderEventId: `EvOutsideReaction-${suffix}`,
    lastEventAt: new Date(),
    lastEventSequence: 1,
  });
  const cleaned = `+slack:${shown}`;
  const externalSender = { source: "slack", display_name: shown };
  return {
    shown,
    /** The stored summary: what people read. */
    stored: [{ emoji: "👀", count: 1, reactorIds: [reactor.id], reactorNames: [shown] }],
    /** The same entry as an agent reads it. */
    agent: [{ emoji: "👀", count: 1, reactorIds: [reactor.id], reactorNames: [cleaned], reactors: [{ name: cleaned, kind: "external", external_sender: externalSender }] }],
    cleaned,
    /** The display name is nowhere in what the agent receives but in the two cleaned forms. */
    assertNoRawName(envelope: unknown, where: string) {
      const json = JSON.stringify(envelope);
      assert.ok(json.includes(cleaned), `${where}: the reactor is named`);
      const rest = json.split(cleaned).join("").split(JSON.stringify(externalSender)).join("");
      assert.equal(rest.includes(shown), false, `${where}: ${json}`);
      assert.equal(rest.includes("Reactor Zed"), false, `${where}: ${json}`);
    },
  };
}

test("an outside reactor is named +<source>:<name> on the older history route and in the reaction add and remove responses; the row people read keeps the display name", async ({ app }) => {
  const surface = await seedBridgedSurface();
  const message = await createMessage(surface.channel.id, "user", surface.owner.id, "reacted to from the other service");
  const outside = await addOutsideReaction(surface, message.id);

  // People: the stored row, as before.
  const [stored] = await listMessagesByIds([message.id]);
  assert.deepEqual(stored.reactions, outside.stored);

  const channelRef = encodeURIComponent(`#${surface.channel.name}`);
  const history = await fetch(`${app.baseUrl}/internal/agent/${surface.agent.id}/history?channel=${channelRef}&consume=false`, { headers: machineHeaders(surface.apiKey) });
  assert.equal(history.status, 200, await history.clone().text());
  const historyBody = await history.json() as { messages: Array<{ id: string; reactions?: unknown }> };
  const row = historyBody.messages.find((entry) => entry.id === message.id);
  assert.ok(row, "the message is in the page");
  assert.deepEqual(row.reactions, outside.agent);
  outside.assertNoRawName(historyBody, "history");

  // The agent's own reaction returns the message with every reactor; taking it back, with those left.
  const react = (method: "POST" | "DELETE") => fetch(`${app.baseUrl}/internal/agent/${surface.agent.id}/messages/${message.id}/reactions`, {
    method, headers: machineHeaders(surface.apiKey), body: JSON.stringify({ emoji: "👀" }),
  });
  const added = await react("POST");
  assert.equal(added.status, 200, await added.clone().text());
  const addedBody = await added.json() as { reactions: Array<{ count: number; reactorNames: string[]; reactors: unknown[] }> };
  assert.equal(addedBody.reactions.length, 1);
  assert.equal(addedBody.reactions[0]!.count, 2);
  assert.equal(addedBody.reactions[0]!.reactorNames.includes(outside.cleaned), true, JSON.stringify(addedBody.reactions));
  assert.deepEqual(addedBody.reactions[0]!.reactors.find((entry) => (entry as { kind: string }).kind === "external"), outside.agent[0]!.reactors[0]);
  outside.assertNoRawName(addedBody, "reaction add");
  const removed = await react("DELETE");
  assert.equal(removed.status, 200, await removed.clone().text());
  const removedBody = await removed.json() as { reactions: unknown };
  assert.deepEqual(removedBody.reactions, outside.agent);
  outside.assertNoRawName(removedBody, "reaction remove");
});
