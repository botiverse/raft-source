import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { refusalBody } from "../lib/refusal";
import type { Database } from "../db/index";
import { agents, oauthClientInstalls, oauthClients, tasks } from "../db/schema";
import { DEFAULT_EXTERNAL_AGENT_CAPABILITIES, mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { createManagedAppBot, issueManagedAppBotCredential } from "../services/appBotIdentityService";
import { createAppOutboundPermissionRevision, updateAppInstallationGrant } from "../services/appOutboundPermissionService";
import { currentAppPermissionSet } from "../services/appPermissionExpectation";
import { addAgent, findOrCreateDM } from "../services/channelService";
import { seedJointChannel } from "../test/integration/jointFixture";
import { createOAuthClient } from "../services/oauthService";
import * as taskService from "../services/taskService";
import type { createSeed } from "../test/integration/seed";

// #raft-feature-flag:#50 (Tenny 5efb1aba, 1d4bf85b): an App's Bot may work
// with tasks once its installation holds `bot_tasks`: the App declares it and
// an admin of the Server approves it, at install or through Approve update,
// never automatically. Only in channels the Bot has joined: create, view and
// list any task there; amend, assign, update status, claim and unclaim only
// the tasks it created. Without the group, and on every other task route,
// the Bot gets the refusal it gets today.
const test = createApiTest({ skipAuthRateLimit: true });

type Seed = ReturnType<typeof createSeed>;

const NOT_AUTHORIZED = { error: "Agent credential is not authorized for this capability", code: "capability_not_authorized", requiredCapability: "tasks" };

/**
 * An App with a Bot, made on its developer's Server and installed on another
 * one, whose owner and a member share a channel the Bot joined, plus a
 * channel the Bot did not join. `declare`: the groups the App declares
 * before it is installed; `approve`: the groups the install approved.
 */
async function seedWorld(db: Database, seed: Seed, options: { declare: string[]; approve: string[] }) {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const owner = await seed.human(), member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const joined = await seed.channel({ server, members: [owner, member], name: `bot-tasks-${randomUUID().slice(0, 6)}` });
  const notJoined = await seed.channel({ server, members: [owner, member], name: `no-bot-${randomUUID().slice(0, 6)}` });

  const suffix = randomUUID().slice(0, 8);
  const { client } = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", name: "Patrol App", clientId: `bot-tasks-${suffix}`, allowedScopes: ["openid"], enableBot: true });
  const declared = await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: developer.id }, groups: options.declare, events: [] });
  assert.equal(declared?.requiresReview, false, "fixture: an unpublished App's declaration applies at once");
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: server.id, clientId: client.id, installedByUserId: owner.id, status: "active", botGrant: "granted",
    approvedRequestRevisionId: declared!.revision.id, approvedGroups: options.approve, approvedScopes: ["openid"], grantRevision: 1,
  }).returning();
  const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId: server.id }));
  // The App's own key, as POST /api/oauth/installations/:id/bot-token issues it.
  const issued = await issueManagedAppBotCredential({ clientId: client.id, installationId: install!.id, rotate: false });
  assert.ok(issued.ok);
  await addAgent(joined.id, bot.agentId);
  return { developer, home, owner, member, server, joined, notJoined, client, install: install!, botId: bot.agentId, botKey: issued.apiKey };
}

async function call(baseUrl: string, apiKey: string, method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
  const url = new URL(`${baseUrl}/internal/agent-api${path}`);
  if (method === "GET" && body) for (const [key, value] of Object.entries(body)) url.searchParams.set(key, String(value));
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
}

/** The Bot posts in `channel` (it can today) and makes a task from that message. */
async function botCreatesTask(baseUrl: string, apiKey: string, channel: string, title: string) {
  const sent = await call(baseUrl, apiKey, "POST", "/v2/send", { target: channel, content: `About ${title}`, idempotencyKey: randomUUID() });
  assert.equal(sent.status, 200, sent.text);
  const { messageId } = sent.json() as { messageId: string };
  return call(baseUrl, apiKey, "POST", "/tasks", { channel, tasks: [{ title, source_message_id: messageId }] });
}

test("without bot_tasks an App's Bot is refused every task route exactly as before, even in a channel it joined", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: [], approve: [] });
  const channel = `#${world.joined.name}`;
  const created = await botCreatesTask(app.baseUrl, world.botKey, channel, "Decide flag_x");
  assert.equal(created.status, 403, created.text);
  assert.deepEqual(created.json(), NOT_AUTHORIZED);
  for (const [method, path, body] of [
    ["GET", "/tasks", { channel }],
    ["GET", "/tasks/view", { channel, task_number: 1 }],
    ["POST", "/tasks/update-status", { channel, task_number: 1, status: "done" }],
    ["POST", "/tasks/assign", { channel, task_number: 1, assignee: null }],
    ["POST", "/tasks/amend", { channel, task_number: 1, title: "x" }],
    ["POST", "/tasks/claim", { channel, task_numbers: [1] }],
    ["POST", "/tasks/unclaim", { channel, task_number: 1 }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, method, path, body);
    assert.equal(res.status, 403, `${path}: ${res.text}`);
    assert.deepEqual(res.json(), NOT_AUTHORIZED, path);
  }
});

test("with bot_tasks approved the Bot creates, lists, views, claims, assigns, amends and closes its task in a joined channel; the task reads as made by the App", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  const channel = `#${world.joined.name}`;
  const created = await botCreatesTask(app.baseUrl, world.botKey, channel, "`flag_x`: decide whether to keep it");
  assert.equal(created.status, 200, created.text);
  const [made] = (created.json() as { tasks: Array<{ taskNumber: number }> }).tasks;
  assert.ok(made);

  // The creator is the App's Bot, whose display name is the App's name.
  const [row] = await db.select({ createdByType: tasks.createdByType, createdById: tasks.createdById }).from(tasks)
    .where(and(eq(tasks.channelId, world.joined.id), eq(tasks.taskNumber, made.taskNumber)));
  assert.deepEqual(row, { createdByType: "agent", createdById: world.botId });
  const [botAgent] = await db.select({ displayName: agents.displayName, managedBy: agents.managedByAppInstallId }).from(agents).where(eq(agents.id, world.botId));
  assert.deepEqual(botAgent, { displayName: "Patrol App", managedBy: world.install.id });

  const listed = await call(app.baseUrl, world.botKey, "GET", "/tasks", { channel });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(listed.text.includes("flag_x"), "the list has the task");
  // An App finds its own tasks by creator id (the Feature Flag Admin patrol, lifecycleTasks.ts): the
  // list says who created each task, and the Bot's own id is what GET /context names.
  const listedTask = (listed.json() as { tasks: Array<{ taskNumber: number; createdByType?: string; createdById?: string }> }).tasks
    .find((task) => task.taskNumber === made.taskNumber);
  assert.deepEqual({ createdByType: listedTask?.createdByType, createdById: listedTask?.createdById }, { createdByType: "agent", createdById: world.botId });
  const context = await call(app.baseUrl, world.botKey, "GET", "/context");
  assert.equal(context.status, 200, context.text);
  assert.equal((context.json() as { agent: { id: string } }).agent.id, world.botId);
  const viewed = await call(app.baseUrl, world.botKey, "GET", "/tasks/view", { channel, task_number: made.taskNumber });
  assert.equal(viewed.status, 200, viewed.text);
  const claimed = await call(app.baseUrl, world.botKey, "POST", "/tasks/claim", { channel, task_numbers: [made.taskNumber] });
  assert.equal(claimed.status, 200, claimed.text);
  const unclaimed = await call(app.baseUrl, world.botKey, "POST", "/tasks/unclaim", { channel, task_number: made.taskNumber });
  assert.equal(unclaimed.status, 200, unclaimed.text);
  const assigned = await call(app.baseUrl, world.botKey, "POST", "/tasks/assign", { channel, task_number: made.taskNumber, assignee: `@${world.member.name}` });
  assert.equal(assigned.status, 200, assigned.text);
  const amended = await call(app.baseUrl, world.botKey, "POST", "/tasks/amend", { channel, task_number: made.taskNumber, description: "Still overdue." });
  assert.equal(amended.status, 200, amended.text);
  const closed = await call(app.baseUrl, world.botKey, "POST", "/tasks/update-status", { channel, task_number: made.taskNumber, status: "done" });
  assert.equal(closed.status, 200, closed.text);
  const [after] = await db.select({ status: tasks.status, claimedById: tasks.claimedById }).from(tasks)
    .where(and(eq(tasks.channelId, world.joined.id), eq(tasks.taskNumber, made.taskNumber)));
  assert.deepEqual(after, { status: "done", claimedById: world.member.id });

  // Every other task route stays closed to the Bot, the group notwithstanding.
  for (const [path, body] of [
    ["/tasks/delete", { channel, task_number: made.taskNumber }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, "POST", path, body);
    assert.equal(res.status, 403, `${path}: ${res.text}`);
    assert.deepEqual(res.json(), NOT_AUTHORIZED, path);
  }
});

test("with bot_tasks the Bot is refused in a channel it has not joined, in one it cannot see, and without a channel", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  const notJoinedBody = refusalBody({ code: "app_bot_task_channel_not_joined", error: "An App's Bot works with tasks only in a channel it has joined: name that channel, or add the Bot to it first." });
  const outside = `#${world.notJoined.name}`;
  for (const [method, path, body] of [
    ["POST", "/tasks", { channel: outside, tasks: [{ title: "x", source_message_id: randomUUID() }] }],
    ["GET", "/tasks", { channel: outside }],
    ["GET", "/tasks", { mine: "true" }],
    ["GET", "/tasks/view", { channel: outside, task_number: 1 }],
    ["POST", "/tasks/update-status", { channel: outside, task_number: 1, status: "done" }],
    ["POST", "/tasks/assign", { channel: "#no-such-channel", task_number: 1, assignee: null }],
    ["POST", "/tasks/amend", { channel: outside, task_number: 1, title: "x" }],
    ["POST", "/tasks/claim", { channel: outside, task_numbers: [1] }],
    ["POST", "/tasks/unclaim", { channel: outside, task_number: 1 }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, method, path, body);
    assert.equal(res.status, 403, `${path} ${JSON.stringify(body)}: ${res.text}`);
    assert.deepEqual(res.json(), notJoinedBody, path);
  }
  const [none] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.channelId, world.notJoined.id));
  assert.equal(none, undefined);
});

// Warden 588166f2 / 5e6015a9, Tenny 1d4bf85b: in a joined channel the Bot
// creates, lists and views any task and replies on any task, but changes
// (amend, assign/unassign, status, claim/unclaim) only the tasks it created,
// read from the task row's creator id.
test("with bot_tasks the Bot changes only tasks it created: a person's or another agent's task gets 403 app_bot_task_not_own on every change route, while view and reply work", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  const channel = `#${world.joined.name}`;
  const notOwnBody = refusalBody({ code: "app_bot_task_not_own", error: "An App's Bot changes only tasks it created itself: name one of those, or reply on this task instead." });
  const grace = await createAgent(world.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await addAgent(world.joined.id, grace.id);
  const { tasks: [personTask] } = await taskService.createTasks(world.joined.id, "user", world.owner.id, [{ title: "the owner's task" }]);
  const { tasks: [agentTask] } = await taskService.createTasks(world.joined.id, "agent", grace.id, [{ title: "grace's task" }]);
  assert.ok(personTask && agentTask);

  for (const [who, task] of [["person", personTask], ["agent", agentTask]] as const) {
    const n = task.taskNumber;
    for (const [path, body] of [
      ["/tasks/amend", { channel, task_number: n, title: "rewritten" }],
      ["/tasks/assign", { channel, task_number: n, assignee: `@${world.member.name}` }],
      ["/tasks/assign", { channel, task_number: n, assignee: null }],
      ["/tasks/update-status", { channel, task_number: n, status: "done" }],
      ["/tasks/claim", { channel, task_numbers: [n] }],
      ["/tasks/unclaim", { channel, task_number: n }],
    ] as const) {
      const res = await call(app.baseUrl, world.botKey, "POST", path, body);
      assert.equal(res.status, 403, `${who} ${path} ${JSON.stringify(body)}: ${res.text}`);
      assert.deepEqual(res.json(), notOwnBody, `${who} ${path}`);
    }
    const viewed = await call(app.baseUrl, world.botKey, "GET", "/tasks/view", { channel, task_number: n });
    assert.equal(viewed.status, 200, `${who} view: ${viewed.text}`);
    const replied = await call(app.baseUrl, world.botKey, "POST", "/tasks/reply", { channel, task_number: n, content: `A note on ${who}'s task`, idempotencyKey: randomUUID() });
    assert.equal(replied.status, 200, `${who} reply: ${replied.text}`);
  }
  // Nothing about them changed.
  const rows = await db.select({ title: tasks.title, status: tasks.status, claimedById: tasks.claimedById }).from(tasks).where(eq(tasks.channelId, world.joined.id));
  assert.deepEqual(rows.sort((a, b) => a.title.localeCompare(b.title)), [
    { title: "grace's task", status: personTask.status, claimedById: null },
    { title: "the owner's task", status: personTask.status, claimedById: null },
  ]);

  // A claim mixing its own task with another's, a task that does not exist, a
  // claim by message id: the same 403, nothing claimed.
  const own = await botCreatesTask(app.baseUrl, world.botKey, channel, "the Bot's own");
  assert.equal(own.status, 200, own.text);
  const [ownTask] = (own.json() as { tasks: Array<{ taskNumber: number }> }).tasks;
  for (const body of [
    { channel, task_numbers: [ownTask!.taskNumber, personTask.taskNumber] },
    { channel, task_numbers: [999] },
    { channel, message_ids: [randomUUID()] },
  ]) {
    const res = await call(app.baseUrl, world.botKey, "POST", "/tasks/claim", body);
    assert.equal(res.status, 403, `${JSON.stringify(body)}: ${res.text}`);
    assert.deepEqual(res.json(), notOwnBody);
  }
  const [ownRow] = await db.select({ claimedById: tasks.claimedById }).from(tasks).where(eq(tasks.title, "the Bot's own"));
  assert.deepEqual(ownRow, { claimedById: null });
  // Its own task: every change route passes.
  const n = ownTask!.taskNumber;
  for (const [path, body] of [
    ["/tasks/amend", { channel, task_number: n, title: "the Bot's own, renamed" }],
    ["/tasks/claim", { channel, task_numbers: [n] }],
    ["/tasks/unclaim", { channel, task_number: n }],
    ["/tasks/assign", { channel, task_number: n, assignee: `@${world.member.name}` }],
    ["/tasks/assign", { channel, task_number: n, assignee: null }],
    ["/tasks/update-status", { channel, task_number: n, status: "done" }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, "POST", path, body);
    assert.equal(res.status, 200, `own ${path} ${JSON.stringify(body)}: ${res.text}`);
  }
});

// The gate reads the one field each handler acts on (S-12, Warden 09c7c2d2):
// a body naming the Bot's own task in one field and someone else's in
// another gets the same 403 on every change route, and the other task stays
// as it was.
test("with bot_tasks a change request naming tasks in more than one field is refused on every change route, and neither task changes", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  const channel = `#${world.joined.name}`;
  const notOwnBody = refusalBody({ code: "app_bot_task_not_own", error: "An App's Bot changes only tasks it created itself: name one of those, or reply on this task instead." });
  const { tasks: [personTask] } = await taskService.createTasks(world.joined.id, "user", world.owner.id, [{ title: "the owner's task" }]);
  assert.ok(personTask);
  const own = await botCreatesTask(app.baseUrl, world.botKey, channel, "the Bot's own");
  assert.equal(own.status, 200, own.text);
  const [ownTask] = (own.json() as { tasks: Array<{ taskNumber: number }> }).tasks;
  const mine = ownTask!.taskNumber, theirs = personTask.taskNumber;
  const before = await db.select().from(tasks).where(eq(tasks.channelId, world.joined.id));

  for (const [path, body] of [
    ["/tasks/amend", { channel, task_number: theirs, task_numbers: [mine], title: "rewritten" }],
    ["/tasks/assign", { channel, task_number: theirs, task_numbers: [mine], assignee: `@${world.member.name}` }],
    ["/tasks/assign", { channel, task_number: theirs, task_numbers: [mine], assignee: null }],
    ["/tasks/update-status", { channel, task_number: theirs, task_numbers: [mine], status: "done" }],
    ["/tasks/unclaim", { channel, task_number: theirs, task_numbers: [mine] }],
    // The same shape the other way round, and with the Bot's own task in both fields.
    ["/tasks/claim", { channel, task_numbers: [mine], task_number: theirs }],
    ["/tasks/claim", { channel, task_numbers: [mine], task_number: mine }],
    ["/tasks/update-status", { channel, task_number: mine, task_numbers: [mine], status: "done" }],
    ["/tasks/amend", { channel, task_number: mine, message_ids: [randomUUID()], title: "rewritten" }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, "POST", path, body);
    assert.equal(res.status, 403, `${path} ${JSON.stringify(body)}: ${res.text}`);
    assert.deepEqual(res.json(), notOwnBody, `${path} ${JSON.stringify(body)}`);
  }
  const after = await db.select().from(tasks).where(eq(tasks.channelId, world.joined.id));
  const byId = (rows: typeof before) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(byId(after), byId(before), "no task changed");

  // A field that names no task (null, an empty list) beside the route's own is still fine.
  const amended = await call(app.baseUrl, world.botKey, "POST", "/tasks/amend", { channel, task_number: mine, task_numbers: [], message_ids: null, title: "the Bot's own, renamed" });
  assert.equal(amended.status, 200, amended.text);
});

// Warden 7ee03d65: the gate checks the channel the handler acts on. Both go
// through resolveAgentApiTaskChannel once per request, so a ref whose
// resolution is not a plain `#name` (a Joint Channel's face on this Server, a
// DM) lands on the very channel the Bot joined, and one it did not join gets
// the same 403 as any other.
test("with bot_tasks the gate and the handler resolve a Joint Channel face and a DM ref to one channel: joined, the Bot reads (and checks ownership of) the task there; not joined, the uniform 403", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  const notJoinedBody = refusalBody({ code: "app_bot_task_channel_not_joined", error: "An App's Bot works with tasks only in a channel it has joined: name that channel, or add the Bot to it first." });

  // A Joint Channel hosted by the App's home Server; this Server's face of it
  // is a `joint` channel whose tasks are stored in the joint's canonical channel.
  const joint = await seedJointChannel({ name: `joint-${randomUUID().slice(0, 6)}`, serverIds: [world.home.id, world.server.id], createdByUserId: world.developer.id });
  const face = joint.projections.find((projection) => projection.serverId === world.server.id)!;
  await addAgent(face.id, world.botId);
  const otherJoint = await seedJointChannel({ name: `joint-out-${randomUUID().slice(0, 6)}`, serverIds: [world.home.id, world.server.id], createdByUserId: world.developer.id });

  const jointRef = `#${face.name}`;
  // An ordinary agent of this Server makes a task there: it is stored in the
  // joint's canonical channel, not under the face's id.
  const grace = await createAgent(world.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const graceKey = await mintAgentCredential({ agentId: grace.id, scopes: [...DEFAULT_EXTERNAL_AGENT_CAPABILITIES], name: "ordinary", issuedVia: "computer", createdByUserId: null });
  await addAgent(face.id, grace.id);
  const byGrace = await botCreatesTask(app.baseUrl, graceKey.apiKey, jointRef, "joint: decide flag_y");
  assert.equal(byGrace.status, 200, byGrace.text);
  const [made] = (byGrace.json() as { tasks: Array<{ taskNumber: number }> }).tasks;
  assert.ok(made);
  const [stored] = await db.select({ channelId: tasks.channelId }).from(tasks).where(eq(tasks.title, "joint: decide flag_y"));
  assert.deepEqual(stored, { channelId: joint.canonical.id });
  // The Bot names the face: the gate and the handler land on the same
  // channel, so it lists and views the task there...
  const listedJoint = await call(app.baseUrl, world.botKey, "GET", "/tasks", { channel: jointRef });
  assert.equal(listedJoint.status, 200, listedJoint.text);
  assert.ok(listedJoint.text.includes("flag_y"), "the face's list has the joint's task");
  const viewed = await call(app.baseUrl, world.botKey, "GET", "/tasks/view", { channel: jointRef, task_number: made.taskNumber });
  assert.equal(viewed.status, 200, viewed.text);
  // ...and the own-task check reads that very task (in the canonical channel):
  // not the Bot's, so not changed.
  const amended = await call(app.baseUrl, world.botKey, "POST", "/tasks/amend", { channel: jointRef, task_number: made.taskNumber, title: "x" });
  assert.equal(amended.status, 403, amended.text);
  assert.equal(amended.json().code, "app_bot_task_not_own");
  // Creating one passes the gate; the Joint Channel's own write check then
  // asks for a server role, which an App's Bot does not hold.
  const botJoint = await botCreatesTask(app.baseUrl, world.botKey, jointRef, "joint: by the Bot");
  assert.equal(botJoint.status, 403, botJoint.text);
  assert.equal(botJoint.json().code, "task_channel_membership_required");

  // A DM the Bot is in (with the Server's owner).
  const dm = await findOrCreateDM(world.server.id, world.owner.id, world.botId);
  assert.ok(dm);
  const dmRef = `dm:@${world.owner.name}`;
  const inDm = await botCreatesTask(app.baseUrl, world.botKey, dmRef, "dm: decide flag_z");
  assert.equal(inDm.status, 200, inDm.text);
  const [dmTask] = await db.select({ channelId: tasks.channelId }).from(tasks).where(eq(tasks.title, "dm: decide flag_z"));
  assert.deepEqual(dmTask, { channelId: dm.id });
  const listed = await call(app.baseUrl, world.botKey, "GET", "/tasks", { channel: dmRef });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(listed.text.includes("flag_z"), "the DM's list has the task");
  assert.ok(!listed.text.includes("flag_y"), "and not the Joint Channel's");

  // Not in them: the Joint Channel the Bot did not join, a DM the member has
  // with another agent (the Bot has none with them), a malformed DM ref.
  assert.ok(await findOrCreateDM(world.server.id, world.member.id, grace.id));
  for (const [method, path, body] of [
    ["POST", "/tasks", { channel: `#${otherJoint.projections[1]!.name}`, tasks: [{ title: "x" }] }],
    ["GET", "/tasks", { channel: `#${otherJoint.projections[1]!.name}` }],
    ["POST", "/tasks", { channel: `dm:@${world.member.name}`, tasks: [{ title: "x" }] }],
    ["GET", "/tasks/view", { channel: `dm:@${world.member.name}`, task_number: 1 }],
    ["POST", "/tasks/update-status", { channel: `dm:@${world.owner.name}~robot`, task_number: 1, status: "done" }],
  ] as const) {
    const res = await call(app.baseUrl, world.botKey, method, path, body);
    assert.equal(res.status, 403, `${path} ${JSON.stringify(body)}: ${res.text}`);
    assert.deepEqual(res.json(), notJoinedBody, path);
  }
  const [none] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.channelId, otherJoint.canonical.id));
  assert.equal(none, undefined);
});

test("an App installed before it declared bot_tasks needs an admin to approve the update; taking it back closes tasks again at once", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: [], approve: [] });
  const channel = `#${world.joined.name}`;
  // The App now declares the group: the existing installation does not hold it yet.
  const declared = await createAppOutboundPermissionRevision({ clientId: world.client.id, actor: { type: "human", id: world.developer.id }, groups: ["bot_tasks"], events: [] });
  assert.equal(declared?.requiresReview, false);
  const before = await botCreatesTask(app.baseUrl, world.botKey, channel, "before approval");
  assert.equal(before.status, 403, before.text);
  assert.deepEqual(before.json(), NOT_AUTHORIZED);

  // An admin of the Server approves the update (as the Apps settings' Approve update does).
  const [current] = await db.select({ allowedScopes: oauthClients.allowedScopes, outboundCurrentGroups: oauthClients.outboundCurrentGroups })
    .from(oauthClients).where(eq(oauthClients.id, world.client.id));
  const approved = await updateAppInstallationGrant({ installationId: world.install.id, actorUserId: world.owner.id, expected: currentAppPermissionSet(current!) });
  assert.deepEqual(approved?.approvedGroups, ["bot_tasks"]);
  const after = await botCreatesTask(app.baseUrl, world.botKey, channel, "after approval");
  assert.equal(after.status, 200, after.text);

  // The App stops declaring it: the Bot's very next task request is refused (checked live, same key).
  await createAppOutboundPermissionRevision({ clientId: world.client.id, actor: { type: "human", id: world.developer.id }, groups: [], events: [] });
  const revoked = await call(app.baseUrl, world.botKey, "GET", "/tasks", { channel });
  assert.equal(revoked.status, 403, revoked.text);
  assert.deepEqual(revoked.json(), NOT_AUTHORIZED);
});

test("only the App's own key gets the group's tasks; an ordinary agent works with tasks exactly as before", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed, { declare: ["bot_tasks"], approve: ["bot_tasks"] });
  // A key a person issued for the Bot's agent, without the tasks capability: the group does not lend it one.
  const personKey = await mintAgentCredential({ agentId: world.botId, scopes: ["send", "read"], name: "person-minted", issuedVia: "human", createdByUserId: world.owner.id });
  const byPersonKey = await call(app.baseUrl, personKey.apiKey, "GET", "/tasks", { channel: `#${world.joined.name}` });
  assert.equal(byPersonKey.status, 403, byPersonKey.text);
  assert.deepEqual(byPersonKey.json(), NOT_AUTHORIZED);

  // An ordinary agent with the default capabilities: unchanged, no join needed to list a public channel.
  const grace = await createAgent(world.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const graceKey = await mintAgentCredential({ agentId: grace.id, scopes: [...DEFAULT_EXTERNAL_AGENT_CAPABILITIES], name: "ordinary", issuedVia: "computer", createdByUserId: null });
  const listed = await call(app.baseUrl, graceKey.apiKey, "GET", "/tasks", { channel: `#${world.notJoined.name}` });
  assert.equal(listed.status, 200, listed.text);
  // And without the capability, the same refusal as ever.
  const narrowKey = await mintAgentCredential({ agentId: grace.id, scopes: ["send", "read"], name: "narrow", issuedVia: "computer", createdByUserId: null });
  const narrow = await call(app.baseUrl, narrowKey.apiKey, "GET", "/tasks", { channel: `#${world.notJoined.name}` });
  assert.equal(narrow.status, 403, narrow.text);
  assert.deepEqual(narrow.json(), NOT_AUTHORIZED);
});
