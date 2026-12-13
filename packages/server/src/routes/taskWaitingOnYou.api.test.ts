/**
 * "Waiting on you" on a task's single Activity row (services/taskWaitingOnYou.ts,
 * docs/contracts/notifications.md §1.6): a person's `kind: "task"` row of
 * GET /channels/inbox and an agent's task row of `raft inbox check` carry
 * `waiting` while the task waits on that reader, only where
 * task_waiting_on_you_v0 is on for the reader's server.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { INBOX_ITEMS_CAPABILITY, RAFT_CLIENT_CAPABILITIES_HEADER, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { vi } from "vitest";
import { and, desc, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  channelConversionJobs,
  channels,
  featureFlagRules,
  featureFlags,
  jointChannels,
  jointChannelServers,
  serverMembers,
  servers,
  taskEvents,
  tasks,
  users,
} from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { INBOX_ITEMS_LAUNCH_AT_ENV } from "../services/agentInboxItems";
import { createAgent, deleteAgent } from "../services/agentService";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "../services/featureFlagService";
import { __resetInboxItemsLaunchWarningsForTests } from "../services/inboxItemsLaunch";
import { __testRisingWaveInbox, addAgent, addHuman, createChannel, type AgentInboxChainRow } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import { taskWaitingForReader } from "../services/taskWaitingOnYou";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/** The test app's address (each test sets it from its `app` fixture). */
let baseUrl = "";

afterEach(() => {
  __testRisingWaveInbox.reset();
  vi.unstubAllEnvs();
});

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 6)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  return user!;
}

async function flagOn(serverId: string) {
  const db = getDb();
  await db.insert(featureFlags).values({ key: TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

async function fixture(slug: string, opts: { flag?: boolean } = {}) {
  const db = getDb();
  const owner = await seedUser(`${slug}-owner`);
  const member = await seedUser(`${slug}-member`);
  const other = await seedUser(`${slug}-other`);
  const server = await createServer(`Waiting ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: other.id, role: "member" },
  ]);
  const channel = await createChannel(server.id, `${slug}-room`);
  for (const user of [owner, member, other]) await addHuman(channel.id, user.id);
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  if (opts.flag !== false) await flagOn(server.id);
  return {
    owner, member, other, agent, server, channel,
    tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email), other: await tokenForHuman(other.email) },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A task whose conversation every one of the three people has posted in, so each has its Activity row. */
async function discussedTask(f: Fixture, title: string) {
  const { tasks: [task] } = await createTasks(f.channel.id, "user", f.owner.id, [{ title }], { initiatingServerId: f.server.id });
  const conversationId = (await ensureTaskConversation(task!.id, { initiatingServerId: f.server.id }))!.conversation.canonicalChannelId;
  for (const user of [f.owner, f.member, f.other]) await createMessage(conversationId, "user", user.id, `${user.displayName} on ${title}`);
  return { task: task!, conversationId };
}

async function assign(f: Fixture, token: string, taskId: string, assignee: { type: "user" | "agent"; id: string } | null, reason?: string) {
  const res = await fetch(`${baseUrl}/api/tasks/${taskId}/assignee`, {
    method: "PATCH",
    headers: headers(token, f.server.id),
    body: JSON.stringify({ assignee, ...(reason ? { reason } : {}) }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

async function taskRow(f: Fixture, token: string, conversationId: string) {
  const res = await fetch(`${baseUrl}/api/channels/inbox?filter=all&limit=50`, { headers: headers(token, f.server.id) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { items: any[] };
  return body.items.find((item) => item.threadChannelId === conversationId);
}

async function latestAssignmentAt(taskId: string, assigneeId: string): Promise<string> {
  const rows = await getDb().select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.eventType, "assignee_changed")))
    .orderBy(desc(taskEvents.seq));
  const row = rows.find((event) => (event.payload as { assigneeId?: string }).assigneeId === assigneeId);
  assert.ok(row, "an assignment event to the assignee");
  return row.createdAt.toISOString();
}

test("assigned by someone else: the assignee's row carries waiting (assignedBy, reason, since); the assigner's and a bystander's do not", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("by-other");
  const { task, conversationId } = await discussedTask(f, "review the copy");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "needs your eyes on the pricing table");

  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.ok(row, "the member has the task's one Activity row");
  assert.equal(row.kind, "task");
  assert.deepEqual(row.waiting, {
    since: await latestAssignmentAt(task.id, f.member.id),
    via: "assign",
    assignedBy: { type: "user", id: f.owner.id, name: f.owner.displayName },
    reason: "needs your eyes on the pricing table",
  });
  const rows = (await (await fetch(`${baseUrl}/api/channels/inbox?filter=all&limit=50`, { headers: headers(f.tokens.member, f.server.id) })).json() as { items: any[] }).items;
  assert.equal(rows.filter((item) => item.taskId === task.id).length, 1, "waiting is on the task's one row, not a row of its own");

  assert.equal((await taskRow(f, f.tokens.owner, conversationId))?.waiting, undefined, "the assigner is not waited on");
  assert.equal((await taskRow(f, f.tokens.other, conversationId))?.waiting, undefined, "a bystander is not waited on");
});

test("self-claim: waiting with assignedBy null; the creator of an unassigned task is not waited on", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("self");
  const unassigned = await discussedTask(f, "nobody holds this");
  const ownerRow = await taskRow(f, f.tokens.owner, unassigned.conversationId);
  assert.ok(ownerRow, "the creator has the row");
  assert.equal(ownerRow.waiting, undefined, "created but held by nobody: not waiting");

  const { task, conversationId } = await discussedTask(f, "I'll take it");
  const res = await fetch(`${baseUrl}/api/tasks/${task.id}/claim`, { method: "PATCH", headers: headers(f.tokens.member, f.server.id), body: "{}" });
  assert.equal(res.status, 200, await res.clone().text());
  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.deepEqual(row?.waiting, { since: await latestAssignmentAt(task.id, f.member.id), via: "claim", assignedBy: null, reason: null });
});

test("done, closed and backlog tasks do not wait", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("status");
  const { task, conversationId } = await discussedTask(f, "status flips");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id });
  assert.ok((await taskRow(f, f.tokens.member, conversationId))?.waiting, "todo waits");
  for (const status of ["in_progress", "in_review"] as const) {
    await getDb().update(tasks).set({ status }).where(eq(tasks.id, task.id));
    assert.ok((await taskRow(f, f.tokens.member, conversationId))?.waiting, `${status} waits`);
  }
  for (const status of ["done", "closed", "backlog"] as const) {
    await getDb().update(tasks).set({ status }).where(eq(tasks.id, task.id));
    const row = await taskRow(f, f.tokens.member, conversationId);
    assert.equal(row?.waiting, undefined, `${status} does not wait`);
  }
});

test("reassigned away: none for the old assignee, present for the new one", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("reassign");
  const { task, conversationId } = await discussedTask(f, "hand it on");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "first pass");
  assert.ok((await taskRow(f, f.tokens.member, conversationId))?.waiting);
  await assign(f, f.tokens.member, task.id, { type: "user", id: f.other.id }, "your turn");

  assert.equal((await taskRow(f, f.tokens.member, conversationId))?.waiting, undefined, "the old assignee is no longer waited on");
  const row = await taskRow(f, f.tokens.other, conversationId);
  assert.deepEqual(row?.waiting, {
    since: await latestAssignmentAt(task.id, f.other.id),
    via: "assign",
    assignedBy: { type: "user", id: f.member.id, name: f.member.displayName },
    reason: "your turn",
  });
});

test("the current hold only: assigned with a reason, let go, taken back is a claim (since the claim, no reason)", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("claim-back");
  const { task, conversationId } = await discussedTask(f, "back and forth");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "old reason");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.other.id }, "over to you");
  await assign(f, f.tokens.other, task.id, null);
  const res = await fetch(`${baseUrl}/api/tasks/${task.id}/claim`, { method: "PATCH", headers: headers(f.tokens.member, f.server.id), body: "{}" });
  assert.equal(res.status, 200, await res.clone().text());

  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.deepEqual(row?.waiting, { since: await latestAssignmentAt(task.id, f.member.id), via: "claim", assignedBy: null, reason: null },
    "the first assignment to the member belongs to an earlier hold");
});

test("a hold no event records (handed back outside the task routes): the older assignment to the same reader is not credited", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("unrecorded");
  const { task, conversationId } = await discussedTask(f, "handed back quietly");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "old reason");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.other.id }, "over to you");
  const claimedAt = new Date("2026-11-20T10:00:00.000Z");
  await getDb().update(tasks).set({ claimedByType: "user", claimedById: f.member.id, claimedAt }).where(eq(tasks.id, task.id));

  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.deepEqual(row?.waiting, { since: claimedAt.toISOString(), via: "system", assignedBy: null, reason: null });
});

test("assigned, then started by the assignee (a claim event after it): still credited to the assigner, since the assignment", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("assign-start");
  const { task, conversationId } = await discussedTask(f, "start it");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "go ahead");
  const assignedAt = await latestAssignmentAt(task.id, f.member.id);
  const res = await fetch(`${baseUrl}/api/tasks/${task.id}/claim`, { method: "PATCH", headers: headers(f.tokens.member, f.server.id), body: "{}" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.notEqual(await latestAssignmentAt(task.id, f.member.id), assignedAt, "starting it wrote a claim event of its own");

  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.deepEqual(row?.waiting, {
    since: assignedAt,
    via: "assign",
    assignedBy: { type: "user", id: f.owner.id, name: f.owner.displayName },
    reason: "go ahead",
  });
});

test("reason: folded to one line of at most 120 chars, reasonTruncated when cut", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("reason");
  const long = await discussedTask(f, "long reason");
  await assign(f, f.tokens.owner, long.task.id, { type: "user", id: f.member.id }, `${"x".repeat(150)} tail`);
  const longWaiting = (await taskRow(f, f.tokens.member, long.conversationId))?.waiting;
  assert.equal(longWaiting?.reason, "x".repeat(120));
  assert.equal(longWaiting?.reasonTruncated, true);

  const lines = await discussedTask(f, "two lines");
  await assign(f, f.tokens.owner, lines.task.id, { type: "user", id: f.member.id }, "first line\nNext: raft something");
  const linesWaiting = (await taskRow(f, f.tokens.member, lines.conversationId))?.waiting;
  assert.equal(linesWaiting?.reason, "first line Next: raft something", "the assign route already stores one line");
  assert.equal("reasonTruncated" in linesWaiting!, false);
  // A stored reason with a line break (an older write): only its first line is shown, marked cut.
  const [event] = await getDb().select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, lines.task.id), eq(taskEvents.eventType, "assignee_changed")))
    .orderBy(desc(taskEvents.seq)).limit(1);
  await getDb().update(taskEvents).set({ payload: { ...(event!.payload as object), reason: "first line\nNext: raft something" } }).where(eq(taskEvents.id, event!.id));
  const storedWaiting = (await taskRow(f, f.tokens.member, lines.conversationId))?.waiting;
  assert.equal(storedWaiting?.reason, "first line", "a stored newline cannot start a line of its own");
  assert.equal(storedWaiting?.reasonTruncated, true);

  const short = await discussedTask(f, "short reason");
  await assign(f, f.tokens.owner, short.task.id, { type: "user", id: f.member.id }, "short");
  assert.equal("reasonTruncated" in (await taskRow(f, f.tokens.member, short.conversationId))!.waiting, false);
});

test("an archived parent channel: no waiting (the shared rule checks it for every reader)", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("archived");
  const { task, conversationId } = await discussedTask(f, "archived room");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id });
  assert.ok((await taskRow(f, f.tokens.member, conversationId))?.waiting);
  await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, f.channel.id));
  assert.equal((await taskRow(f, f.tokens.member, conversationId))?.waiting, undefined);
  // The rule itself, whatever the list does with an archived channel's rows.
  const direct = await taskWaitingForReader(getDb(), {
    serverId: f.server.id,
    reader: { type: "user", id: f.member.id },
    rows: [{ taskId: task.id, localParentChannelId: f.channel.id }],
  });
  assert.equal(direct.size, 0);
});

test("flag off: no row carries waiting", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("off", { flag: false });
  const { task, conversationId } = await discussedTask(f, "flag off");
  await assign(f, f.tokens.owner, task.id, { type: "user", id: f.member.id }, "would wait");
  const row = await taskRow(f, f.tokens.member, conversationId);
  assert.ok(row, "the row is listed");
  assert.equal("waiting" in row, false, "the field is absent");
});

// ── Agent inbox (`raft inbox check`): the chain view is stubbed (as in internalAgentApi.inboxList.test.ts). ──

function stubChain(rows: AgentInboxChainRow[]): void {
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values: unknown[] = []) => {
      if (/count\(\*\)/.test(text)) {
        return { result: { rows: [{ conversations: String(rows.length), dms: "0", mentions: "0" }] } };
      }
      const kindIndex = text.match(/kind = \$(\d+)/)?.[1];
      const kind = kindIndex ? values[Number(kindIndex) - 1] : undefined;
      const selected = rows.filter((row) => kind === undefined || row.kind === kind)
        .filter((row) => !/mention_unread > 0/.test(text) || row.mentionUnread > 0);
      return {
        result: {
          rows: selected.map((row) => ({
            target_id: row.targetId,
            storage_channel_id: row.storageChannelId,
            kind: row.kind,
            server_id: row.serverId,
            channel_name: row.channelName,
            channel_type: row.channelType,
            parent_message_id: row.parentMessageId,
            parent_channel_id: row.parentChannelId,
            parent_channel_name: row.parentChannelName,
            parent_channel_type: row.parentChannelType,
            last_read_seq: String(row.lastReadSeq),
            unread_count: String(row.unreadCount),
            first_unread_seq: row.firstUnreadSeq === null ? null : String(row.firstUnreadSeq),
            latest_seq: row.latestSeq === null ? null : String(row.latestSeq),
            mention_unread: String(row.mentionUnread),
            max_mention_seq: row.maxMentionSeq === null ? null : String(row.maxMentionSeq),
            subscribed: row.subscribed,
            offered_unread: String(row.offeredUnread),
            activity_seq: String(row.activitySeq),
            joined_at: row.joinedAt,
          })),
        },
      };
    }) as never,
  });
}

function taskChainRow(f: Fixture, conversationId: string, latestSeq: number): AgentInboxChainRow {
  return {
    targetId: conversationId,
    storageChannelId: conversationId,
    kind: "task",
    serverId: f.server.id,
    channelName: "task",
    channelType: "task",
    parentMessageId: null,
    parentChannelId: f.channel.id,
    parentChannelName: f.channel.name,
    parentChannelType: "channel",
    lastReadSeq: 0,
    unreadCount: 1,
    firstUnreadSeq: latestSeq,
    latestSeq,
    mentionUnread: 0,
    maxMentionSeq: null,
    subscribed: true,
    offeredUnread: 1,
    activitySeq: latestSeq,
    joinedAt: new Date("2026-09-01T00:00:00.000Z"),
  };
}

async function agentInbox(agentId: string) {
  const { apiKey } = await mintAgentCredential({ agentId, scopes: ["read"], name: "waiting", issuedVia: "computer", createdByUserId: null });
  const res = await fetch(`${baseUrl}/internal/agent-api/inbox/conversations`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as { items: any[] };
}

test("agent inbox: the task row an agent holds carries waiting; an unheld one, an archived parent and flag off do not", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("agent");
  const held = await discussedTask(f, "agent holds this");
  const unheld = await discussedTask(f, "nobody holds this");
  await assign(f, f.tokens.owner, held.task.id, { type: "agent", id: f.agent.id }, "please triage");
  const heldMsg = await createMessage(held.conversationId, "user", f.owner.id, "ping");
  const unheldMsg = await createMessage(unheld.conversationId, "user", f.owner.id, "ping");
  stubChain([taskChainRow(f, held.conversationId, heldMsg.seq), taskChainRow(f, unheld.conversationId, unheldMsg.seq)]);

  const listed = await agentInbox(f.agent.id);
  const heldItem = listed.items.find((item) => item.taskNumber === held.task.taskNumber);
  assert.ok(heldItem, "the held task's row is listed");
  assert.equal(heldItem.kind, "thread");
  assert.equal(heldItem.conversationKind, "task");
  assert.deepEqual(heldItem.waiting, {
    since: await latestAssignmentAt(held.task.id, f.agent.id),
    via: "assign",
    assignedBy: { type: "user", id: f.owner.id, name: f.owner.name },
    reason: "please triage",
  });
  const unheldItem = listed.items.find((item) => item.taskNumber === unheld.task.taskNumber);
  assert.ok(unheldItem);
  assert.equal("waiting" in unheldItem, false);

  // The agent view keeps an archived parent's rows: the rule drops waiting itself.
  await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, f.channel.id));
  const archived = await agentInbox(f.agent.id);
  assert.equal("waiting" in archived.items.find((item) => item.taskNumber === held.task.taskNumber)!, false);
});

test("agent inbox items: `raft inbox check` rows (items=true) and POST /inbox/rows carry waiting on the held task's row only", async ({ app }) => {
  baseUrl = app.baseUrl;
  __resetInboxItemsLaunchWarningsForTests();
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
  const f = await fixture("agent-rows");
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const held = await discussedTask(f, "agent holds this");
  const unheld = await discussedTask(f, "nobody holds this");
  await assign(f, f.tokens.owner, held.task.id, { type: "agent", id: f.agent.id }, "please triage");
  const heldMsg = await createMessage(held.conversationId, "user", f.owner.id, "ping");
  const unheldMsg = await createMessage(unheld.conversationId, "user", f.owner.id, "ping");
  stubChain([taskChainRow(f, held.conversationId, heldMsg.seq), taskChainRow(f, unheld.conversationId, unheldMsg.seq)]);
  const expected = {
    since: await latestAssignmentAt(held.task.id, f.agent.id),
    via: "assign",
    assignedBy: { type: "user", id: f.owner.id, name: f.owner.name },
    reason: "please triage",
  };
  const { apiKey } = await mintAgentCredential({ agentId: f.agent.id, scopes: ["read"], name: "waiting-rows", issuedVia: "computer", createdByUserId: null });
  const call = async (method: "GET" | "POST", path: string, client: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Raft-Client": client, [RAFT_CLIENT_CAPABILITIES_HEADER]: INBOX_ITEMS_CAPABILITY },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { rows: any[] };
  };
  const heldTarget = (rows: any[]) => rows.find((row) => row.conversationKind === "task" && row.title === "agent holds this");
  const unheldTarget = (rows: any[]) => rows.find((row) => row.conversationKind === "task" && row.title === "nobody holds this");

  const checked = await call("GET", "/inbox/conversations?items=true", "cli");
  assert.ok(Array.isArray(checked.rows), "items=true answers rows");
  assert.deepEqual(heldTarget(checked.rows)?.waiting, expected, "the row `raft inbox check` prints carries waiting");
  assert.equal("waiting" in unheldTarget(checked.rows)!, false);

  const named = await call("POST", "/inbox/rows", "daemon-1.0.0", {
    targets: [{ channelId: held.conversationId, newestSeq: heldMsg.seq }, { channelId: unheld.conversationId, newestSeq: unheldMsg.seq }],
  });
  assert.deepEqual(heldTarget(named.rows)?.waiting, expected, "a wake-up notice's row says the same as `inbox check`");
  assert.equal("waiting" in unheldTarget(named.rows)!, false);
});

test("agent inbox, flag off: the held task's row has no waiting", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("agent-off", { flag: false });
  const held = await discussedTask(f, "agent holds this");
  await assign(f, f.tokens.owner, held.task.id, { type: "agent", id: f.agent.id }, "please triage");
  const msg = await createMessage(held.conversationId, "user", f.owner.id, "ping");
  stubChain([taskChainRow(f, held.conversationId, msg.seq)]);
  const item = (await agentInbox(f.agent.id)).items.find((row) => row.taskNumber === held.task.taskNumber);
  assert.ok(item);
  assert.equal("waiting" in item, false);
});

// ── Who handed the task over, when their account is not live: an agent's row marks the name; a person's row never carries the key. ──

test("assignedBy of an account that is not live: no_current_handle on an agent's row only, beside the handle; a person's row reads the display name; live again, no key", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("gone-by");
  const forAgent = await discussedTask(f, "handed to the agent");
  const forPerson = await discussedTask(f, "handed to a person");
  const peer = await createAgent(f.server.id, `gone-by-peer-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await assign(f, f.tokens.other, forAgent.task.id, { type: "agent", id: f.agent.id });
  await assign(f, f.tokens.other, forPerson.task.id, { type: "user", id: f.member.id });
  const byAgent = await discussedTask(f, "handed over by an agent");
  await assign(f, f.tokens.owner, byAgent.task.id, { type: "agent", id: f.agent.id });
  // The hand-over is recorded as the other agent's (the task routes are a person's).
  await getDb().update(taskEvents).set({ actorType: "agent", actorId: peer.id })
    .where(and(eq(taskEvents.taskId, byAgent.task.id), eq(taskEvents.eventType, "assignee_changed")));

  const read = async (reader: { type: "user" | "agent"; id: string }, taskId: string) =>
    (await taskWaitingForReader(getDb(), { serverId: f.server.id, reader, rows: [{ taskId, localParentChannelId: f.channel.id }] })).get(taskId)?.assignedBy;
  const agentReader = { type: "agent" as const, id: f.agent.id };
  const personReader = { type: "user" as const, id: f.member.id };
  // An agent's row names the handle (its writer prints it after `@`); a person's row the display name, as before.
  const shown = { type: "user", id: f.other.id, name: f.other.displayName };
  const live = { ...shown, name: f.other.name };
  assert.notEqual(live.name, shown.name);
  assert.deepEqual(await read(agentReader, forAgent.task.id), live, "a live assigner: no key");
  assert.deepEqual(await read(personReader, forPerson.task.id), shown, "a person's row: the display name");
  assert.deepEqual(await read(agentReader, byAgent.task.id), { type: "agent", id: peer.id, name: peer.name });

  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, f.other.id));
  await deleteAgent(peer.id);
  assert.deepEqual(await read(agentReader, forAgent.task.id), { ...live, no_current_handle: true }, "a retired person: marked, the name as before");
  assert.deepEqual(await read(agentReader, byAgent.task.id), { type: "agent", id: peer.id, name: peer.name, no_current_handle: true }, "a deleted agent: marked");
  assert.deepEqual(await read(personReader, forPerson.task.id), shown, "a person's row never carries the key");

  await getDb().update(users).set({ retiredAt: null, retiredReason: null }).where(eq(users.id, f.other.id));
  assert.deepEqual(await read(agentReader, forAgent.task.id), live, "live again: no key");
});

// ── A historical joint task (from before the conversion) is read-only on the participant server: it never waits there. ──

test("historical joint task: no waiting on the participant server; a later task and the host side still wait", async ({ app }) => {
  baseUrl = app.baseUrl;
  const db = getDb();
  const prefix = `tw-joint-${randomUUID().slice(0, 8)}`;
  const hostOwner = await seedUser(`${prefix}-host`);
  const peerOwner = await seedUser(`${prefix}-peer`);
  const hostServer = await createServer("Waiting Host", `${prefix}-host`, hostOwner.id);
  const peerServer = await createServer("Waiting Peer", `${prefix}-peer`, peerOwner.id);
  await flagOn(hostServer.id);
  await flagOn(peerServer.id);
  const canonical = await createChannel(hostServer.id, `${prefix}-room-storage`, undefined, "channel");
  const hostProjection = await createChannel(hostServer.id, `${prefix}-room`, undefined, "joint");
  const peerProjection = await createChannel(peerServer.id, `${prefix}-room`, undefined, "joint");
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();
  await db.insert(channelConversionJobs).values({
    serverId: hostServer.id,
    sourceChannelId: hostProjection.id,
    sourceChannelType: "channel",
    status: "done",
    phase: "done", state: "succeeded",
    canonicalChannelId: canonical.id,
    jointChannelId: joint!.id,
    createdByUserId: hostOwner.id,
    createdAt: new Date("2026-08-20T00:00:00.000Z"),
    completedAt: new Date("2026-08-20T00:01:00.000Z"),
  });
  const { tasks: [historical, fresh] } = await createTasks(canonical.id, "user", hostOwner.id, [{ title: "before" }, { title: "after" }], { initiatingServerId: hostServer.id });
  await db.update(tasks).set({ createdAt: new Date("2026-08-19T00:00:00.000Z") }).where(eq(tasks.id, historical!.id));
  await db.update(tasks).set({ createdAt: new Date("2026-08-21T00:00:00.000Z") }).where(eq(tasks.id, fresh!.id));
  // Both held by the peer's person (the hand-off wrote no event here: since falls back to the task's times).
  await db.update(tasks).set({ claimedByType: "user", claimedById: peerOwner.id }).where(eq(tasks.id, historical!.id));
  await db.update(tasks).set({ claimedByType: "user", claimedById: peerOwner.id }).where(eq(tasks.id, fresh!.id));

  const onPeer = await taskWaitingForReader(db, {
    serverId: peerServer.id,
    reader: { type: "user", id: peerOwner.id },
    rows: [historical!, fresh!].map((task) => ({ taskId: task.id, localParentChannelId: peerProjection.id })),
  });
  assert.equal(onPeer.has(historical!.id), false, "read-only on the participant server: not waiting");
  assert.ok(onPeer.get(fresh!.id), "a task from after the conversion waits");
  assert.equal(onPeer.get(fresh!.id)!.assignedBy, null);
  assert.equal(onPeer.get(fresh!.id)!.via, "system", "no event records this hold");

  await db.update(tasks).set({ claimedById: hostOwner.id }).where(eq(tasks.id, historical!.id));
  const onHost = await taskWaitingForReader(db, {
    serverId: hostServer.id,
    reader: { type: "user", id: hostOwner.id },
    rows: [{ taskId: historical!.id, localParentChannelId: hostProjection.id }],
  });
  assert.ok(onHost.get(historical!.id), "the host side is writable: it waits there");
});
