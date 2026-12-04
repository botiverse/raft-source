/**
 * Add from a mention re-checks the target under its transaction's locks, as
 * channelService.addHuman does: the pre-transaction checks (the target still a
 * server member / live agent, row.targetIsGuest) can be stale by the time the
 * membership is written. The seam (setBeforeMentionActionTransactionForTest)
 * lands a removal from the server, a demotion to Guest or an agent deletion in
 * that gap: nothing is written, and the result is the one the pre-transaction
 * check gives for the same state.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq, isNotNull } from "drizzle-orm";
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { Database } from "../db";
import {
  agents,
  channelAgents,
  channelHumans,
  channels,
  featureFlags,
  jointChannelAdmissions,
  messageMentions,
  messages,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import {
  broadcastAndDeliver,
  drainSenderReadReceiptsForTests,
  getSenderPendingMentionActions,
  __resetMessageServiceDepsForTests,
} from "./messageService";
import { executeMentionActionId, setBeforeMentionActionTransactionForTest } from "./mentionActionService";
import { withChannelDelivery } from "../test/orchestratorStub";
import { connected } from "../test/jointHumanMembershipScenarios";
import { createMessage } from "./messageService";
import { getOrCreateThread } from "./channelService";

afterEach(async () => {
  setBeforeMentionActionTransactionForTest(null);
  __resetMessageServiceDepsForTests();
  await drainSenderReadReceiptsForTests();
});

function createIo() {
  return {
    to() {
      return { emit() {} };
    },
    in() {
      return { in() { return { socketsJoin() {} }; }, socketsJoin() {} };
    },
  } as any;
}

async function setFlag(db: Database, on: boolean) {
  const [existing] = await db.select({ key: featureFlags.key }).from(featureFlags).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  if (existing) await db.update(featureFlags).set({ defaultEnabled: on }).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  else await db.insert(featureFlags).values({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "mtr", defaultEnabled: on });
}

async function user(db: Database, name: string) {
  const [row] = await db.insert(users).values({
    email: `${name.toLowerCase()}@test.com`, name, passwordHash: "x", emailVerified: true,
  }).returning();
  return row!;
}

/** #open (public) and #secret (private), the owner in both; Carol, Erin and Outbot in neither. */
async function seed(db: Database) {
  const owner = await user(db, "Owner");
  const carol = await user(db, "Carol");
  const erin = await user(db, "Erin");
  const [server] = await db.insert(servers).values({ name: "S", slug: "s", ownerId: owner.id }).returning();
  const [open] = await db.insert(channels).values({ serverId: server!.id, name: "open", type: "channel" }).returning();
  const [secret] = await db.insert(channels).values({ serverId: server!.id, name: "secret", type: "private" }).returning();
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: owner.id, role: "owner" },
    { serverId: server!.id, userId: carol.id, role: "member" },
    { serverId: server!.id, userId: erin.id, role: "member" },
  ]);
  const [outbot] = await db.insert(agents).values({
    serverId: server!.id, name: "Outbot", status: "active", model: "sonnet", runtime: "claude", executionMode: "byoc",
  }).returning();
  await db.insert(channelHumans).values([
    { channelId: open!.id, userId: owner.id },
    { channelId: secret!.id, userId: owner.id },
  ]);
  return { server: server!, open: open!, secret: secret!, owner, carol, erin, outbot: outbot! };
}

async function pendingFor(channelId: string, sender: { id: string; name: string }, content: string) {
  const sent = await broadcastAndDeliver(createIo(), withChannelDelivery({ deliverMessage: async () => undefined }) as any, {
    channelId,
    senderType: "user",
    senderId: sender.id,
    senderName: sender.name,
    content,
  });
  return getSenderPendingMentionActions(sent);
}

/** Add with `race` landing between the pre-transaction checks and the transaction. */
async function addRacing(resolutionId: string, serverId: string, actorId: string, race: () => Promise<unknown>) {
  const notices: string[] = [];
  setBeforeMentionActionTransactionForTest(async () => { await race(); });
  try {
    const result = await executeMentionActionId(resolutionId, serverId, "user", actorId, "add", {
      onMembershipNotice: (notice) => notices.push(notice.message.id),
    });
    return { status: result.status, reason: result.reason, notices };
  } finally {
    setBeforeMentionActionTransactionForTest(null);
  }
}

async function assertNothingWritten(db: Database, channelId: string, resolutionId: string, target: { type: "user" | "agent"; id: string }) {
  const humans = await db.select().from(channelHumans).where(and(eq(channelHumans.channelId, channelId), eq(channelHumans.userId, target.id)));
  const agentRows = await db.select().from(channelAgents).where(and(eq(channelAgents.channelId, channelId), eq(channelAgents.agentId, target.id)));
  assert.deepEqual([...humans, ...agentRows], [], "no membership row");
  const [mention] = await db.select().from(messageMentions).where(eq(messageMentions.id, resolutionId));
  assert.equal(mention?.notifiedAt, null, "the mention stays unresolved");
  assert.equal(mention?.notifiedAction, null);
  const notices = await db.select().from(messages).where(and(eq(messages.channelId, channelId), isNotNull(messages.systemSubtype)));
  assert.deepEqual(notices, [], "no membership notice");
}

for (const surface of ["open", "secret"] as const) {
  test(`${surface}: a target removed from the server before the add's transaction is not added (target_unavailable)`, async ({ db }) => {
    const s = await seed(db);
    await setFlag(db, true);
    const channel = s[surface];
    const pending = await pendingFor(channel.id, s.owner, "hey @Carol");
    const carol = pending.find((p) => p.targetHandle === "Carol")!;
    assert.ok(carol.availableActions.includes("add"));
    const result = await addRacing(carol.resolutionId, s.server.id, s.owner.id, () => db.delete(serverMembers)
      .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.carol.id))));
    assert.deepEqual(result, { status: "stale", reason: "target_unavailable", notices: [] });
    await assertNothingWritten(db, channel.id, carol.resolutionId, { type: "user", id: s.carol.id });
  });

  test(`${surface}: a target made a Guest of another channel before the add's transaction is not added (add_not_allowed_for_surface)`, async ({ db }) => {
    const s = await seed(db);
    await setFlag(db, true);
    const channel = s[surface];
    const elsewhere = surface === "open" ? s.secret : s.open;
    const pending = await pendingFor(channel.id, s.owner, "hey @Carol");
    const carol = pending.find((p) => p.targetHandle === "Carol")!;
    const result = await addRacing(carol.resolutionId, s.server.id, s.owner.id, () => db.update(serverMembers)
      .set({ role: "guest", guestChannelId: elsewhere.id })
      .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.carol.id))));
    assert.deepEqual(result, { status: "no_permission", reason: "add_not_allowed_for_surface", notices: [] });
    await assertNothingWritten(db, channel.id, carol.resolutionId, { type: "user", id: s.carol.id });
  });

  test(`${surface}: an agent deleted before the add's transaction is not added (target_unavailable)`, async ({ db }) => {
    const s = await seed(db);
    await setFlag(db, true);
    const channel = s[surface];
    const pending = await pendingFor(channel.id, s.owner, "hey @Outbot");
    const outbot = pending.find((p) => p.targetHandle === "Outbot")!;
    const result = await addRacing(outbot.resolutionId, s.server.id, s.owner.id, () => db.update(agents)
      .set({ deletedAt: new Date() }).where(eq(agents.id, s.outbot.id)));
    assert.deepEqual(result, { status: "stale", reason: "target_unavailable", notices: [] });
    await assertNothingWritten(db, channel.id, outbot.resolutionId, { type: "agent", id: s.outbot.id });
  });
}

test("open: a target made a Guest bound to this channel itself is still added (the Guest rule, not a blanket refusal)", async ({ db }) => {
  const s = await seed(db);
  await setFlag(db, true);
  const pending = await pendingFor(s.open.id, s.owner, "hey @Carol @Erin");
  const carol = pending.find((p) => p.targetHandle === "Carol")!;
  const erin = pending.find((p) => p.targetHandle === "Erin")!;
  const result = await addRacing(carol.resolutionId, s.server.id, s.owner.id, () => db.update(serverMembers)
    .set({ role: "guest", guestChannelId: s.open.id })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.carol.id))));
  assert.equal(result.status, "delivered", JSON.stringify(result));
  const [member] = await db.select().from(channelHumans).where(and(eq(channelHumans.channelId, s.open.id), eq(channelHumans.userId, s.carol.id)));
  assert.ok(member, "Carol, a Guest of #open, joined #open");
  // Control: with nothing racing, a member is added as before.
  const plain = await addRacing(erin.resolutionId, s.server.id, s.owner.id, async () => undefined);
  assert.equal(plain.status, "delivered");
});

test("secret: a target made a Guest bound to #secret itself is not added (a private channel never takes a Guest from a mention)", async ({ db }) => {
  const s = await seed(db);
  await setFlag(db, true);
  const pending = await pendingFor(s.secret.id, s.owner, "hey @Carol");
  const carol = pending.find((p) => p.targetHandle === "Carol")!;
  const result = await addRacing(carol.resolutionId, s.server.id, s.owner.id, () => db.update(serverMembers)
    .set({ role: "guest", guestChannelId: s.secret.id })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.carol.id))));
  assert.deepEqual(result, { status: "no_permission", reason: "add_not_allowed_for_surface", notices: [] });
  await assertNothingWritten(db, s.secret.id, carol.resolutionId, { type: "user", id: s.carol.id });
});

test("open thread: a target made a Guest bound to #open is not added from a thread under it", async ({ db }) => {
  const s = await seed(db);
  await setFlag(db, true);
  const parent = await createMessage(s.open.id, "user", s.owner.id, "thread parent");
  const thread = await getOrCreateThread(parent.id, s.owner.id, "user");
  const pending = await pendingFor(thread.id, s.owner, "hey @Carol");
  const carol = pending.find((p) => p.targetHandle === "Carol")!;
  assert.ok(carol.availableActions.includes("add"), JSON.stringify(pending));
  const result = await addRacing(carol.resolutionId, s.server.id, s.owner.id, () => db.update(serverMembers)
    .set({ role: "guest", guestChannelId: s.open.id })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.carol.id))));
  assert.deepEqual(result, { status: "no_permission", reason: "add_not_allowed_for_surface", notices: [] });
  await assertNothingWritten(db, s.open.id, carol.resolutionId, { type: "user", id: s.carol.id });
});

test("joint copy: a target removed from the adder's server before the add's transaction is not added, no admission", async ({ db, seed: seeds }) => {
  const x = await connected({ db, seed: seeds });
  const outsider = await seeds.human();
  await db.insert(serverMembers).values([
    { serverId: x.a.id, userId: outsider.id, role: "member" },
    { serverId: x.b.id, userId: outsider.id, role: "member" },
  ]);
  await setFlag(db, true);
  const hostCopyId = x.joint.channel.id;
  const pending = await pendingFor(hostCopyId, x.owner, `hey @${outsider.name}`);
  const person = pending.find((p) => p.targetType === "user")!;
  assert.ok(person?.availableActions.includes("add"), JSON.stringify(pending));
  const result = await addRacing(person.resolutionId, x.a.id, x.owner.id, () => db.delete(serverMembers)
    .where(and(eq(serverMembers.serverId, x.a.id), eq(serverMembers.userId, outsider.id))));
  assert.deepEqual(result, { status: "stale", reason: "target_unavailable", notices: [] });
  await assertNothingWritten(db, hostCopyId, person.resolutionId, { type: "user", id: outsider.id });
  assert.deepEqual(await db.select().from(jointChannelAdmissions).where(eq(jointChannelAdmissions.userId, outsider.id)), [], "no joint admission");
});
