// POST /internal/agent-api/tasks/idle-nudge (#wg-task-v2:#9): the idle task
// reminder through the agent API, as a Computer asks it with the agent's
// credential. Flag off it answers `disabled`, except a new session's ask,
// which lists the agent's open tasks (#wg-task-v2:#26); on, a task someone assigned to
// the agent through the real assign path is listed once with the notice text.
// The decision rules themselves: services/idleTaskReminderService.*.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { MESSAGE_FRAMES_CAPABILITY, RAFT_CLIENT_CAPABILITIES_HEADER } from "@botiverse/raft-shared";

import { mintAgentCredential } from "../services/agentCredentialService";
import { agentProgressAtMs } from "../services/agentProgressMarks";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { createServer } from "../services/serverService";
import * as taskService from "../services/taskService";
import { getDb } from "../db/index";
import { servers, taskEvents, tasks, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";

const test = createApiTest();

async function setup(slug: string) {
  const [owner] = await getDb().insert(users).values({
    email: `${slug}-${randomUUID()}@slock.test`,
    name: `${slug}-${randomUUID().slice(0, 8)}`,
    displayName: slug,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  const server = await createServer(`Idle ${slug}`, `${slug}-${randomUUID()}`, owner!.id);
  const channel = await createChannel(server.id, slug);
  await addHuman(channel.id, owner!.id);
  const agent = await createAgent(server.id, `${slug}-bot-${randomUUID().slice(0, 4)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  // The reminder chases only tasks with activity since the server turned
  // task v2 on (servers.task_v2_on_since, #14438); left empty, its first
  // evaluation would write "now", after this file's tasks: set it a day back,
  // before every task here (the oldest is 9h).
  await getDb().update(servers).set({ taskV2OnSince: new Date(Date.now() - 24 * 60 * 60 * 1000) }).where(eq(servers.id, server.id));
  const { apiKey } = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks", "channels"],
    name: `idle-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  return { owner: owner!, server, channel, agent, apiKey };
}

/** `capabilities`: what the asking Computer declares in `X-Raft-Client-Capabilities` (none: a Computer from before the frames writing). */
async function idleNudge(baseUrl: string, apiKey: string, body: unknown, capabilities?: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/tasks/idle-nudge`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(capabilities !== undefined ? { [RAFT_CLIENT_CAPABILITIES_HEADER]: capabilities } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test("a bad body is refused before anything runs", async ({ app }) => {
  const { apiKey } = await setup("idle-bad");
  const negative = await idleNudge(app.baseUrl, apiKey, { backgroundTasks: -1 });
  assert.equal(negative.status, 400, JSON.stringify(negative.body));
  const notBoolean = await idleNudge(app.baseUrl, apiKey, { freshSession: "yes" });
  assert.equal(notBoolean.status, 400, JSON.stringify(notBoolean.body));
});

test("#wg-ax:#32: rulesShown leaves the held-task rules out of the notice, and the answer says whether they are in it", async ({ app }) => {
  for (const rulesShown of [false, true]) {
    const { owner, channel, agent, apiKey } = await setup(`idle-rules-${rulesShown}`);
    const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "Rollout checklist" }]);
    assert.equal(typeof await taskService.assignTask(task!.id, { type: "agent", id: agent.id }, "user", owner.id), "object");
    const res = await idleNudge(app.baseUrl, apiKey, rulesShown ? { rulesShown } : {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.send, true);
    assert.equal(res.body.rules, !rulesShown);
    assert.equal(String(res.body.text).includes("\nFor each task:\n"), !rulesShown, res.body.text);
    assert.ok(String(res.body.text).endsWith("\nNo change → no reply needed.]"), res.body.text);
  }
});

test("a task assigned by someone else is listed once with the notice; the next idle sends nothing", async ({ app }) => {
  const { owner, channel, agent, apiKey } = await setup("idle-on");
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "Rollout checklist" }]);
  assert.equal(typeof await taskService.assignTask(task!.id, { type: "agent", id: agent.id }, "user", owner.id), "object");

  const first = await idleNudge(app.baseUrl, apiKey, {});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.send, true);
  assert.deepEqual(first.body.items, [{
    ref: `#${channel.name}:#${task!.taskNumber}`,
    taskNumber: task!.taskNumber,
    channel: `#${channel.name}`,
    title: "Rollout checklist",
    status: "todo",
    reason: "newly_assigned",
    why: `newly yours (assigned by @${owner.name})`,
  }]);
  assert.deepEqual(first.body.backlog, []);
  assert.ok(String(first.body.text).startsWith("[Raft task notice: 1 task is waiting on you.\n"), first.body.text);

  const second = await idleNudge(app.baseUrl, apiKey, { backgroundTasks: 1 });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body, { send: false, reason: "no_change", items: [], backlog: [], text: "" });

  // A new session lists it again, once.
  const fresh = await idleNudge(app.baseUrl, apiKey, { freshSession: true });
  assert.equal(fresh.body.send, true);
  assert.equal(fresh.body.items[0].reason, "new_session");
});

test("the notice is written in the writing the asking Computer declared: frames for one that declares message-frames, the writing from before for every other", async ({ app }) => {
  const { owner, channel, agent, apiKey } = await setup("idle-writing");
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "Rollout checklist" }]);
  assert.equal(typeof await taskService.assignTask(task!.id, { type: "agent", id: agent.id }, "user", owner.id), "object");
  const ref = `#${channel.name}:#${task!.taskNumber}`;

  // A Computer from before the frames writing (no token; its own tokens only): the title on the task's line.
  const before = await idleNudge(app.baseUrl, apiKey, { freshSession: true }, "reminder-server-ack@1");
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.ok(String(before.body.text).includes(`\n${ref} [todo] Rollout checklist — new session\n`), before.body.text);
  assert.doesNotMatch(String(before.body.text), /│/);
  const none = await idleNudge(app.baseUrl, apiKey, { freshSession: true });
  assert.equal(none.body.text, before.body.text, "no header at all reads the same");

  // A Computer that declares it on its own request: the title behind the gutter, under the line.
  const frames = await idleNudge(app.baseUrl, apiKey, { freshSession: true }, `reminder-server-ack@1,${MESSAGE_FRAMES_CAPABILITY}`);
  assert.equal(frames.status, 200, JSON.stringify(frames.body));
  assert.ok(String(frames.body.text).includes(`\n${ref} [todo] — new session\n  │ Rollout checklist\n`), frames.body.text);
  // The items are the same facts either way.
  assert.deepEqual(frames.body.items, before.body.items);
});

test("a todo with no assignee the agent created: past 8h it passes the response contract with a known reason and says why in `why`", async ({ app }) => {
  const { channel, agent, apiKey } = await setup("idle-unassigned");
  const { tasks: [task] } = await taskService.createTasks(channel.id, "agent", agent.id, [{ title: "Split-off work" }]);
  const fresh = await idleNudge(app.baseUrl, apiKey, {});
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.deepEqual(fresh.body, { send: false, reason: "no_open_tasks", items: [], backlog: [], text: "" });

  const nineHoursAgo = new Date(Date.now() - 9 * 60 * 60 * 1000);
  await getDb().update(tasks).set({ createdAt: nineHoursAgo, updatedAt: nineHoursAgo }).where(eq(tasks.id, task!.id));
  await getDb().update(taskEvents).set({ createdAt: nineHoursAgo }).where(eq(taskEvents.taskId, task!.id));

  const due = await idleNudge(app.baseUrl, apiKey, {});
  assert.equal(due.status, 200, JSON.stringify(due.body));
  assert.equal(due.body.send, true);
  assert.deepEqual(due.body.items, [{
    ref: `#${channel.name}:#${task!.taskNumber}`,
    taskNumber: task!.taskNumber,
    channel: `#${channel.name}`,
    title: "Split-off work",
    status: "todo",
    reason: "stale",
    why: "you created it, nobody took it (untouched for 9h)",
  }]);
  assert.ok(String(due.body.text).includes("raft task claim"), due.body.text);
});

test("#proj-runtime:#62: the Computer's idle ask is not the agent's progress; a write the agent makes is", async ({ app }) => {
  const { owner, channel, agent, apiKey } = await setup("idle-progress");
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "Open work" }]);

  // Asked by the Computer after every turn end: counted as progress, it
  // cleared a looping agent's repeated-wake streak each turn.
  const nudge = await idleNudge(app.baseUrl, apiKey, {});
  assert.equal(nudge.status, 200, JSON.stringify(nudge.body));
  assert.equal(await agentProgressAtMs(agent.id), null);

  const before = Date.now();
  const claim = await fetch(`${app.baseUrl}/internal/agent-api/tasks/claim`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: `#${channel.name}`, task_numbers: [task!.taskNumber] }),
  });
  const claimed = await claim.json() as any;
  assert.ok(claim.ok, `${claim.status} ${JSON.stringify(claimed)}`);
  // A claim with no success still answers 200: make sure this one wrote.
  assert.equal(claimed.results?.[0]?.success, true, JSON.stringify(claimed));
  const marked = await agentProgressAtMs(agent.id);
  assert.ok(marked !== null && marked >= before, `claim marks progress; got ${marked}`);
});
