import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  featureFlagRules, featureFlags, jointChannels, jointChannelServers, messages, serverMembers, servers as serversTable, tasks, userChannelReadCursors, users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import {
  cancelChannelConversionJob, finishOnlineMoveCancel, getChannelConversionJob, runOnlineMoveJob,
} from "./channelConversionService";
import { ONLINE_MOVE_BATCH_INITIAL_ROWS, runOnlineMoveBatch } from "./channelConversionOnlineMover";
import { addHuman, createChannel, getOrCreateThread, recordThreadFollow } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { processNextReadMutation } from "./readMutationSequencer";
import { createServer as createServerService } from "./serverService";
import { createTaskConversationsInTransaction } from "./taskConversationService";
import { startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";

// U4 (channel_conversion_online_move_v1): a read mutation made while an
// online move is half way through leaves, once the move has finished (or a
// cancel has moved everything back), the same stored read state as the same
// mutation in a channel that never moved. Two channels get the same history;
// the moved one is started and one batch moves its newest rows to canonical;
// one new message arrives in both; then, through the routes the clients use,
// mark read (latest; and read-all of the whole server), mark unread (latest),
// or mark unread at a message still in the source (and at one the batch
// already moved). Compared after finish and after cancel: the stored cursor
// (as the message it points at), marked_unread, the unread count and the
// first unread message. The same for a thread of the channel and a task
// conversation of it (their messages split between the local and the
// canonical thread / conversation). Temporary undercount during the move is not checked
// here (U3); only the stored state after it.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Sender = "owner" | "viewer";
type HistoryEntry = { label: string; sender: Sender };
type Mutation = "global_read_all" | "read_latest" | "unread_latest" | "unread_at_source_message" | "unread_at_moved_message";
type Ending = "finish" | "cancel";
type CursorStart = "old" | "caught_up";
/**
 * Which conversation the history is in: the channel itself, a thread of it,
 * or a task conversation of it. The mover pairs all three (onlineMoveMappingSql):
 * a thread's replies are split between the local thread and its canonical
 * thread, a task conversation's between the local and the canonical one.
 */
type ConversationKind = "root" | "thread" | "task";

type Scenario = {
  name: string;
  history: HistoryEntry[];
  /** The label the "old" cursor points at (everything through it read). */
  oldCursorLabel: string;
  /** Who sends the one new message during the move. */
  newSender: Sender;
  /** The message "mark unread at" targets: it must still be in the source after the first batch. */
  unreadAtLabel: string;
  /** The same, for a message the first batch already moved to canonical. */
  unreadAtMovedLabel: string;
};

/** 50 messages, every fifth the viewer's own; the first batch moves the newest 32. */
const MAIN: Scenario = {
  name: "main",
  history: Array.from({ length: ONLINE_MOVE_BATCH_INITIAL_ROWS + 18 }, (_, index) => ({
    label: `m${String(index).padStart(2, "0")}`,
    sender: index % 5 === 4 ? "viewer" as const : "owner" as const,
  })),
  oldCursorLabel: "m15",
  newSender: "owner",
  unreadAtLabel: "m12",
  unreadAtMovedLabel: "m30",
};

/**
 * Cody's case: the viewer's newest batch is all their own; one older message
 * from someone else (u03) is unread and still in the source after the first
 * batch; the message arriving during the move is the viewer's own too.
 */
const CODY: Scenario = {
  name: "cody",
  history: [
    { label: "r00", sender: "owner" }, { label: "r01", sender: "owner" }, { label: "r02", sender: "owner" },
    { label: "u03", sender: "owner" },
    ...Array.from({ length: ONLINE_MOVE_BATCH_INITIAL_ROWS + 4 }, (_, index) => ({ label: `o${String(index + 4).padStart(2, "0")}`, sender: "viewer" as const })),
  ],
  oldCursorLabel: "r02",
  newSender: "viewer",
  unreadAtLabel: "u03",
  unreadAtMovedLabel: "o30",
};

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

async function post(baseUrl: string, token: string, serverId: string, path: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: headers(token, serverId), body: JSON.stringify(body) });
  const text = await res.text();
  assert.ok(res.status === 200 || res.status === 201, `${path}: ${res.status} ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`, name: `${label}${suffix}`, displayName: label,
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function seedServer(prefix: string) {
  const owner = await seedUser(`${prefix}-owner`);
  const viewer = await seedUser(`${prefix}-viewer`);
  const server = await createServerService(`${prefix} host`, `${prefix}-host-${randomUUID().slice(0, 6)}`, owner.id);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: viewer.id, role: "member" });
  await getDb().insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "u4",
  }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  return { owner, viewer, server };
}

type Seeded = Awaited<ReturnType<typeof seedServer>>;

/** A channel with `history` in the conversation of `kind` (the channel, a thread of it the viewer follows, or a task conversation they follow); `scopeId` is the conversation the viewer reads. */
async function seedChannel(s: Seeded, name: string, history: HistoryEntry[], kind: ConversationKind = "root") {
  const channel = await createChannel(s.server.id, `${name}-${randomUUID().slice(0, 6)}`, "u4", "channel");
  await addHuman(channel.id, s.owner.id);
  await addHuman(channel.id, s.viewer.id);
  let scopeId = channel.id;
  if (kind === "thread") {
    const parent = await createMessage(channel.id, "user", s.owner.id, "parent");
    const thread = await getOrCreateThread(parent.id, s.owner.id, "user");
    await recordThreadFollow("user", s.viewer.id, thread.id, parent.id, "manual");
    scopeId = thread.id;
  } else if (kind === "task") {
    const [task] = await getDb().insert(tasks).values({
      channelId: channel.id, taskNumber: 1, title: "u4 task", createdByType: "user", createdById: s.owner.id, ownConversation: true,
    }).returning();
    const created = await createTaskConversationsInTransaction(getDb(), {
      tasks: [{ id: task!.id, channelId: channel.id }],
      storageChannel: { id: channel.id, serverId: s.server.id, type: "channel" },
      initiatingServerId: s.server.id,
      createdByUserId: s.owner.id,
    });
    scopeId = created.get(task!.id)!.canonicalChannelId;
    await recordThreadFollow("user", s.viewer.id, scopeId, null, "manual", { parentTaskId: task!.id });
  }
  for (const entry of history) await createMessage(scopeId, "user", (entry.sender === "owner" ? s.owner : s.viewer).id, entry.label);
  return { channel, scopeId };
}

/** The other side of a conversation's online move: the root's canonical channel, or the canonical thread / task conversation of a local one. */
async function canonicalOf(kind: ConversationKind, scopeId: string, canonicalRootId: string) {
  if (kind === "root") return canonicalRootId;
  const [row] = await getDb().select({ canonicalId: jointChannels.canonicalChannelId }).from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(and(eq(jointChannelServers.localChannelId, scopeId), eq(jointChannelServers.role, "host"), eq(jointChannelServers.status, "active")));
  assert.ok(row, `a canonical ${kind} for ${scopeId}`);
  return row.canonicalId;
}

async function setCursor(userId: string, channelId: string, seq: number) {
  await getDb().insert(userChannelReadCursors).values({ userId, channelId, lastReadSeq: seq, readStateVersion: 1 })
    .onConflictDoUpdate({ target: [userChannelReadCursors.userId, userChannelReadCursors.channelId], set: { lastReadSeq: seq, markedUnread: false } });
}

/** Every message of the conversation wherever it is stored (source, canonical), oldest first. */
async function history(channelIds: string[]) {
  const rows = await getDb().select({ seq: messages.seq, content: messages.content, senderType: messages.senderType, senderId: messages.senderId, messageType: messages.messageType })
    .from(messages).where(inArray(messages.channelId, channelIds)).orderBy(messages.seq);
  return rows.map((row) => ({ ...row, seq: Number(row.seq) }));
}

async function seqOf(channelIds: string[], label: string) {
  const row = (await history(channelIds)).find((message) => message.content === label);
  assert.ok(row, `message ${label}`);
  return row.seq;
}

/** The stored read state, expressed by message labels so two channels compare. */
async function storedState(viewerId: string, scopeId: string, storageIds: string[]) {
  const [cursor] = await getDb().select().from(userChannelReadCursors)
    .where(and(eq(userChannelReadCursors.userId, viewerId), eq(userChannelReadCursors.channelId, scopeId)));
  const lastReadSeq = cursor?.lastReadSeq ?? 0;
  const all = await history(storageIds);
  const label = (message: { content: string | null; messageType: string | null }) => message.messageType === "system" ? `system:${message.content}` : message.content;
  const readThrough = all.filter((message) => message.seq <= lastReadSeq).at(-1);
  const unread = all.filter((message) => message.seq > lastReadSeq && !(message.senderType === "user" && message.senderId === viewerId) && message.messageType !== "system");
  return {
    cursorAt: readThrough ? label(readThrough) : "(none)",
    markedUnread: cursor?.markedUnread ?? false,
    unreadCount: unread.length,
    firstUnread: unread[0] ? label(unread[0]) : null,
  };
}

async function sidebarCount(baseUrl: string, token: string, serverId: string, channelId: string) {
  const res = await fetch(`${baseUrl}/api/channels/unread`, { headers: headers(token, serverId) });
  const body = await res.json() as Record<string, number>;
  return body[channelId] ?? 0;
}

async function applyMutation(baseUrl: string, s: Seeded, token: string, channelId: string, storageIds: string[], mutation: Mutation, scenario: Scenario) {
  if (mutation === "global_read_all") {
    const receipt = await post(baseUrl, token, s.server.id, "/api/read-mutations", { mutationId: randomUUID(), kind: "global_read_all" });
    for (let pass = 0; pass < 20; pass += 1) {
      if (!await processNextReadMutation({ serverId: s.server.id, principalId: s.viewer.id, leaseOwner: `u4-${randomUUID()}` })) break;
    }
    return receipt;
  }
  if (mutation === "read_latest") return post(baseUrl, token, s.server.id, `/api/channels/${channelId}/read-all`);
  if (mutation === "unread_latest") return post(baseUrl, token, s.server.id, `/api/channels/${channelId}/unread`);
  // Mark unread at a message: the read-mutation API (row_unread through the message before it), then the worker.
  const target = mutation === "unread_at_moved_message" ? scenario.unreadAtMovedLabel : scenario.unreadAtLabel;
  const throughSeq = (await seqOf(storageIds, target)) - 1;
  const receipt = await post(baseUrl, token, s.server.id, "/api/read-mutations", { mutationId: randomUUID(), kind: "row_unread", scopeId: channelId, throughSeq });
  for (let pass = 0; pass < 20; pass += 1) {
    const ack = await processNextReadMutation({ serverId: s.server.id, principalId: s.viewer.id, leaseOwner: `u4-${randomUUID()}` });
    if (!ack) break;
  }
  return receipt;
}

async function driveToSettled(jobId: string) {
  for (let pass = 0; pass < 100; pass += 1) {
    const job = await runOnlineMoveJob(jobId, { throttleMs: 0 });
    if (!job || job.status !== "running" || (job.phase !== "online_prepare_threads" && job.phase !== "online_move" && job.phase !== "online_cancel")) return job!;
  }
  throw new Error("online move did not settle");
}

/** Every case's verdict and stored values, also appended to $U4_RESULTS_FILE when set (vitest hides a passing test's stdout). */
function report(line: string) {
  console.log(line);
  if (process.env.U4_RESULTS_FILE) appendFileSync(process.env.U4_RESULTS_FILE, `${line}\n`);
}

// The root channel runs the full matrix. A thread or task conversation runs
// one scenario with one ending: Cody's (the reader's own replies are what the
// canonical half holds, the case that diverged before the conversation pair),
// finished. Each case seeds and moves its own pair, so the matrix is the file's
// CI time.
const BOTH_ENDINGS = ["finish", "cancel"] as const satisfies readonly Ending[];
const MATRIX: Array<{ kind: ConversationKind; scenario: Scenario; endings: readonly Ending[] }> = [
  { kind: "root", scenario: MAIN, endings: BOTH_ENDINGS }, { kind: "root", scenario: CODY, endings: BOTH_ENDINGS },
  { kind: "thread", scenario: CODY, endings: ["finish"] },
  { kind: "task", scenario: CODY, endings: ["finish"] },
];

for (const { kind, scenario, endings } of MATRIX) {
  for (const cursorStart of ["old", "caught_up"] as const satisfies readonly CursorStart[]) {
    for (const mutation of ["read_latest", "global_read_all", "unread_latest", "unread_at_source_message", "unread_at_moved_message"] as const satisfies readonly Mutation[]) {
      for (const ending of endings) {
        const caseName = `${kind === "root" ? "" : `${kind} `}${scenario.name} / cursor ${cursorStart} / ${mutation} / ${ending}`;
        test(`U4 ${caseName}: the stored read state equals the never-moved control's`, async ({ app }) => {
          const s = await seedServer(`u4-${scenario.name}`);
          const movedSeed = await seedChannel(s, "moved", scenario.history, kind);
          const controlSeed = await seedChannel(s, "control", scenario.history, kind);
          // The conversation read (the channel, or its local thread / task conversation).
          const moved = { id: movedSeed.scopeId };
          const control = { id: controlSeed.scopeId };
          const oldCursorMoved = await seqOf([moved.id], scenario.oldCursorLabel);
          await setCursor(s.viewer.id, moved.id, oldCursorMoved);
          await setCursor(s.viewer.id, control.id, await seqOf([control.id], scenario.oldCursorLabel));

          const job = await startOnlineMoveWithThreadsPrepared({ serverId: s.server.id, sourceChannelId: movedSeed.channel.id, createdByUserId: s.owner.id });
          assert.equal(job.phase, "online_move");
          const canonicalId = await canonicalOf(kind, moved.id, job.canonicalChannelId!);
          const pair = [moved.id, canonicalId];

          // Half way: one batch moved the newest rows, the rest are still in the source.
          assert.equal((await runOnlineMoveBatch(job.id)).kind, "moved");
          const inSource = await history([moved.id]);
          const inCanonical = await history([canonicalId]);
          assert.ok(inSource.length > 0 && inCanonical.length > 0, "part moved, part not");
          assert.ok(inSource.some((message) => message.content === scenario.unreadAtLabel), "the mark-unread target is still in the source");
          assert.ok(inCanonical.some((message) => message.content === scenario.unreadAtMovedLabel), "the moved mark-unread target is in canonical");

          // One new message arrives in both (stored in canonical for the moved one).
          const ownerToken = await tokenForHuman(s.owner.email);
          const viewerToken = await tokenForHuman(s.viewer.email);
          const newToken = scenario.newSender === "owner" ? ownerToken : viewerToken;
          await post(app.baseUrl, newToken, s.server.id, "/api/messages", { channelId: moved.id, content: "new" });
          await post(app.baseUrl, newToken, s.server.id, "/api/messages", { channelId: control.id, content: "new" });
          assert.ok((await history([canonicalId])).some((message) => message.content === "new"), "the new message is stored in canonical");

          if (cursorStart === "caught_up") {
            // The viewer had read everything, the new message included.
            await setCursor(s.viewer.id, moved.id, await seqOf(pair, "new"));
            await setCursor(s.viewer.id, control.id, await seqOf([control.id], "new"));
          }

          await applyMutation(app.baseUrl, s, viewerToken, moved.id, pair, mutation, scenario);
          await applyMutation(app.baseUrl, s, viewerToken, control.id, [control.id], mutation, scenario);
          const duringMoved = await storedState(s.viewer.id, moved.id, pair);
          const duringControl = await storedState(s.viewer.id, control.id, [control.id]);

          if (ending === "finish") {
            assert.equal((await driveToSettled(job.id)).phase, "done");
          } else {
            await cancelChannelConversionJob(job.id);
            let result = await runOnlineMoveBatch(job.id);
            for (let pass = 0; pass < 50 && result.kind === "moved"; pass += 1) result = await runOnlineMoveBatch(job.id);
            assert.equal(result.kind, "drained");
            assert.equal(await finishOnlineMoveCancel(job.id), "canceled");
            assert.equal((await getChannelConversionJob(job.id))!.status, "canceled");
          }

          const after = ending === "finish" ? pair : [moved.id];
          const movedState = await storedState(s.viewer.id, moved.id, after);
          const controlState = await storedState(s.viewer.id, control.id, [control.id]);
          const movedSidebar = await sidebarCount(app.baseUrl, viewerToken, s.server.id, moved.id);
          const controlSidebar = await sidebarCount(app.baseUrl, viewerToken, s.server.id, control.id);
          const verdict = JSON.stringify({ ...movedState, sidebar: movedSidebar }) === JSON.stringify({ ...controlState, sidebar: controlSidebar }) ? "PASS" : "DIVERGE";
          const line = `[U4] ${verdict} ${caseName}: moved=${JSON.stringify({ ...movedState, sidebar: movedSidebar })} control=${JSON.stringify({ ...controlState, sidebar: controlSidebar })} during(moved=${JSON.stringify(duringMoved)} control=${JSON.stringify(duringControl)})`;
          report(line);
          assert.deepEqual({ ...movedState, sidebar: movedSidebar }, { ...controlState, sidebar: controlSidebar }, line);
        });
      }
    }
  }
}

test("U4 Cody's case: how many batches the viewer's badge misses the older unread still in the source", async ({ app }) => {
  const s = await seedServer("u4-cody-badge");
  const { channel: moved } = await seedChannel(s, "moved", CODY.history);
  await setCursor(s.viewer.id, moved.id, await seqOf([moved.id], CODY.oldCursorLabel));
  const job = await startOnlineMoveWithThreadsPrepared({ serverId: s.server.id, sourceChannelId: moved.id, createdByUserId: s.owner.id });
  const viewerToken = await tokenForHuman(s.viewer.email);
  const timeline: Array<{ batch: number; badge: number; olderInSource: boolean }> = [];
  const point = async (batch: number) => {
    const olderInSource = (await history([moved.id])).some((message) => message.content === "u03");
    timeline.push({ batch, badge: await sidebarCount(app.baseUrl, viewerToken, s.server.id, moved.id), olderInSource });
  };
  await point(-1);
  for (let batch = 0; batch < 20; batch += 1) {
    const result = await runOnlineMoveBatch(job.id);
    await point(batch);
    if (result.kind !== "moved") break;
  }
  const missing = timeline.filter((entry) => entry.badge === 0);
  const line = `[U4 Cody badge] truth 1 (u03); per batch: ${JSON.stringify(timeline)}; badge missing at ${missing.length} of ${timeline.length} points`;
  report(line);
  assert.equal(timeline.at(-1)!.badge, 1, "exact after the move");
});
