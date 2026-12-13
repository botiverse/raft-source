// The personal assistant's management cards (#proj-assistant:#39): `task:assign` on the production list, over the real
// PATCH /api/tasks/:taskId/assignee, its body held to the assignee.
//
// Pins: assigning a task to a member of its channel prepares with the channel, the task and who it goes to, is
// confirmed and runs the real route as the owner (the task's assignee is them, with no reason); someone not in the
// channel is refused at prepare, and one who left before the confirm is refused then and the task stays as it was; a
// reason (or any extra arg) is refused; a task in a channel the agent can't see reads as a missing one; the current
// assignee and a done task are refused.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { tasks } from "../db/schema";
import * as channelService from "../services/channelService";
import { createTasks } from "../services/taskService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

async function taskIn(channelId: string, serverId: string, creatorId: string) {
  const { tasks: [task] } = await createTasks(channelId, "user", creatorId, [{ title: "ship the fix" }], { initiatingServerId: serverId });
  return task!;
}

async function assigneeOf(taskId: string) {
  const [row] = await getDb().select({ type: tasks.claimedByType, id: tasks.claimedById }).from(tasks).where(eq(tasks.id, taskId));
  return row!;
}

test("task:assign: prepared for the owner, confirmed, the real route assigns the task as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    const task = await taskIn(w.target.id, w.server.id, w.owner.id);
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: `#${w.target.name}:#${task.taskNumber}`, assignee: `@${w.alice.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "PATCH /api/tasks/:taskId/assignee", { taskId: task.id }, { assignee: { type: "user", id: w.alice.id } }, "assignTasks", "task.assign",
    ]);
    assert.deepEqual(action.summaryModel, {
      channel: { kind: "channel", id: w.target.id }, task: { kind: "text", text: `#${task.taskNumber}` }, member: { kind: "user", id: w.alice.id },
    });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual(await assigneeOf(task.id), { type: "user", id: w.alice.id });
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    const again = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: `#${w.target.name}:#${task.taskNumber}`, assignee: `@${w.alice.name}` } });
    assert.deepEqual([again.status, again.body.code], [400, "nothing_to_change"], again.text);
    // An agent in the channel, by handle.
    const toAgent = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: `#${w.target.name}:#${task.taskNumber}`, assignee: `@${w.agent.name}` } });
    assert.equal(toAgent.status, 201, toAgent.text);
    assert.deepEqual((await stored(toAgent.body.messageId)).action.body, { assignee: { type: "agent", id: w.agent.id } });
  } finally {
    reset();
  }
});

test("task:assign: someone not in the channel is refused at prepare, and one who left before the confirm is refused then", async ({ app }) => {
  const w = await setup(app);
  try {
    const task = await taskIn(w.target.id, w.server.id, w.owner.id);
    const ref = `#${w.target.name}:#${task.taskNumber}`;
    const outsider = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: ref, assignee: `@${w.bob.name}` } });
    assert.deepEqual([outsider.status, outsider.body.code], [409, "assignee_not_member"], outsider.text);
    const worker = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: ref, assignee: `@${w.worker.name}` } });
    assert.deepEqual([worker.status, worker.body.code], [409, "assignee_not_member"], worker.text);

    await channelService.addHuman(w.target.id, w.bob.id);
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: ref, assignee: `@${w.bob.name}` } });
    assert.equal(card.status, 201, card.text);
    await channelService.removeHuman(w.target.id, w.bob.id, { self: true });
    const atConfirm = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(atConfirm.status, 409, atConfirm.text);
    assert.equal((atConfirm.body as Body).errorCode, "assignee_not_member");
    assert.deepEqual(await assigneeOf(task.id), { type: null, id: null });
  } finally {
    reset();
  }
});

test("task:assign: a reason and extra args are refused; a hidden channel's task reads as a missing one; a done task is refused", async ({ app }) => {
  const w = await setup(app);
  try {
    const task = await taskIn(w.target.id, w.server.id, w.owner.id);
    const ref = `#${w.target.name}:#${task.taskNumber}`;
    for (const extra of [{ reason: "you know this code" }, { expectedRevision: "1" }, { unassign: "true" }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: ref, assignee: `@${w.alice.name}`, ...extra } });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_args"], `${JSON.stringify(extra)}: ${res.text}`);
    }

    const hiddenTask = await taskIn(w.hidden.id, w.server.id, w.bob.id);
    const hidden = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: `#${w.hidden.name}:#${hiddenTask.taskNumber}`, assignee: `@${w.bob.name}` } });
    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: `#${w.target.name}:#999`, assignee: `@${w.alice.name}` } });
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual([hidden.status, hidden.body.code, hidden.body.error], [missing.status, missing.body.code, missing.body.error]);

    await getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, task.id));
    const done = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "task:assign", args: { task: ref, assignee: `@${w.alice.name}` } });
    assert.deepEqual([done.status, done.body.code], [409, "task_done"], done.text);
  } finally {
    reset();
  }
});
