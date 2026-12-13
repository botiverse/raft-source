// RFC 085 §9: a plan card, several independent request-card operations confirmed once
// (services/preparedRequestPlan.ts), on the production list (channel:create, channel:update and task:assign over
// their real routes, run as the person).
//
// Pins the CTO's bounds: a three-step plan (create a channel, rename another, assign a task) runs on one confirm, in
// order, as the person; more than 8 steps, a consequential (C tier) step (agent:create, agent:archive, agent:restart, channel:set_visibility)
// and any cross-step reference are refused at prepare; a step the agent can't see is the uniform not-found; a changed
// step summary, or a step whose line on the card is stale (a renamed channel: the same ids, a different name), asks
// for the whole card again before anything runs, and the card then shows it as it is; a step the route refuses stops
// the plan (the step before stays done, the step after doesn't run, the result says so) and a retry or a second
// confirm never runs a step that ran; the plan is one open card toward the cap while each step counts in the 24-hour
// budget; a tampered stored plan never runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { canonicalJson } from "../lib/canonicalJson";
import { createHash } from "node:crypto";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { channels, serverMembers, tasks } from "../db/schema";
import * as channelService from "../services/channelService";
import { dispatchOwnerRoute } from "../services/ownerRouteDispatch";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { setPreparedRequestPerDayForTest } from "../services/preparedRequestCards";
import { createTasks } from "../services/taskService";
import { preparedRequestPlanDigest } from "../services/preparedRequestPlan";
import { cardRow, channelsNamed, post } from "../test/actionCardFormFixture";
import { agentApi, decide, installList, prepare, prepareStop, replies, reset, stored, stubRunner, tamper, TEST_ROUTES, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

/** The real routes, each dispatch counted (its method, path and idempotency key). */
function countingRealRunner() {
  return stubRunner((input) => dispatchOwnerRoute(input));
}

const create = (name: string, extra: Record<string, unknown> = {}) => ({ operation: "channel:create", args: { name: `#${name}`, visibility: "private", ...extra } });
const rename = (channel: string, name: string) => ({ operation: "channel:update", args: { channel: `#${channel}`, name } });

async function preparePlan(baseUrl: string, w: Awaited<ReturnType<typeof setup>>, to: "owner" | "alice", steps: unknown[], note?: string) {
  return prepare(baseUrl, w, { to: `@${w[to].name}`, plan: { steps }, ...(note ? { note } : {}) });
}

async function taskIn(w: Awaited<ReturnType<typeof setup>>) {
  const { tasks: [task] } = await createTasks(w.target.id, "user", w.owner.id, [{ title: "ship the fix" }], { initiatingServerId: w.server.id });
  return task!;
}

const assign = (w: Awaited<ReturnType<typeof setup>>, task: { taskNumber: number }, who: "alice" | "owner" = "alice") =>
  ({ operation: "task:assign", args: { task: `#${w.target.name}:#${task.taskNumber}`, assignee: `@${w[who].name}` } });

async function assigneeOf(taskId: string) {
  const [row] = await getDb().select({ type: tasks.claimedByType, id: tasks.claimedById }).from(tasks).where(eq(tasks.id, taskId));
  return row!;
}

async function makeAdmin(w: Awaited<ReturnType<typeof setup>>, role: "admin" | "member") {
  await getDb().update(serverMembers).set({ role }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.alice.id)));
}

test("a three-step plan: create a channel, rename another, assign a task; one confirm runs them all, in order, as the person", async ({ app }) => {
  const w = await setup(app);
  const calls = countingRealRunner();
  try {
    const name = `launch-${randomUUID().slice(0, 6)}`;
    const renamed = `${w.target.name}-v2`;
    const task = await taskIn(w);
    const res = await preparePlan(app.baseUrl, w, "owner", [create(name, { members: [`@${w.alice.name}`] }), rename(w.target.name, renamed), assign(w, task)], "Set up the launch.");
    assert.equal(res.status, 201, res.text);
    // The agent hears every step back, in order.
    assert.equal(res.body.preparedRequest.operation, "request:plan");
    assert.match(res.body.preparedRequest.title!, new RegExp(`^Run 3 steps in order: 1\\. Create channel #${name}; 2\\. Change the name, description or pinned Artifact of #${w.target.name}; 3\\. Assign task #${task.taskNumber} in #${w.target.name} to @${w.alice.name}$`));
    const action = (await stored(res.body.messageId)).action as Body;
    assert.equal(action.operation, "request:plan");
    assert.deepEqual(action.plan.steps.map((step: Body) => [step.operation, step.route, step.status]), [
      ["channel:create", "POST /api/channels", "pending"],
      ["channel:update", "PATCH /api/channels/:id", "pending"],
      ["task:assign", "PATCH /api/tasks/:taskId/assignee", "pending"],
    ]);
    // Each step exactly as its own card would hold it.
    assert.deepEqual(action.plan.steps[1].params, { id: w.target.id });
    assert.deepEqual(action.plan.steps[2].body, { assignee: { type: "user", id: w.alice.id } });
    assert.equal(action.digest, preparedRequestPlanDigest(action.plan.steps));
    // Every step is on the card the person sees, one line each, numbered.
    const spec = JSON.stringify(((await stored(res.body.messageId)).presentation as Body).card);
    for (const n of [1, 2, 3]) assert.ok(spec.includes(`"step${n}"`), spec);
    assert.ok(spec.includes("actionCard.preparedRequest.plan.title") && spec.includes("actionCard.preparedRequest.plan.verb"), spec);
    assert.ok(spec.includes(`Create channel #${name}`) && spec.includes(renamed) && spec.includes(`Assign task #${task.taskNumber}`), spec);

    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual(calls.map((call) => `${call.request.method} ${call.request.path.replace(/[0-9a-f-]{36}/g, ":id")}`), [
      "POST /api/channels", "PATCH /api/channels/:id", "PATCH /api/tasks/:id/assignee",
    ]);
    // Each step its own idempotency key (the card, the attempt, the step).
    assert.deepEqual(calls.map((call) => call.idempotencyKey), [1, 2, 3].map((n) => `${res.body.messageId}:1:${n}`));
    const [made] = await channelsNamed(w.server.id, name);
    assert.ok(made, "step 1 created the channel");
    assert.equal(await channelService.isChannelHuman(made.id, w.alice.id), true);
    assert.equal((await channelService.getChannel(w.target.id))!.name, renamed);
    assert.deepEqual(await assigneeOf(task.id), { type: "user", id: w.alice.id });
    const row = await cardRow(res.body.messageId);
    assert.deepEqual([row.state, (row.result as Body).outcome, row.executedByUserId], ["executed", "success", w.owner.id]);
    const after = (await stored(res.body.messageId)).action as Body;
    assert.deepEqual(after.plan.steps.map((step: Body) => step.status), ["ran", "ran", "ran"]);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\(request:plan: Run 3 steps in order: 1\. .*: done; 2\. .*: done; 3\. .*: done\): done\./);
    // A second confirm of a done plan runs nothing again.
    const again = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(again.status, 200, again.text);
    assert.equal(calls.length, 3);
  } finally {
    reset();
  }
});

test("a plan's shape at prepare: at most 8 steps and at least 2; no consequential step; no cross-step reference", async ({ app }) => {
  const w = await setup(app);
  try {
    const nine = Array.from({ length: 9 }, (_, i) => create(`nine-${i}-${randomUUID().slice(0, 4)}`));
    const tooMany = await preparePlan(app.baseUrl, w, "owner", nine);
    assert.deepEqual([tooMany.status, tooMany.body.code], [400, "plan_too_many_steps"], tooMany.text);
    const one = await preparePlan(app.baseUrl, w, "owner", [create(`one-${randomUUID().slice(0, 4)}`)]);
    assert.deepEqual([one.status, one.body.code], [400, "INVALID_ACTION"], one.text);

    // C tier: each stays its own card (agent:restart too: the registry marks it consequential).
    for (const step of [
      { operation: "agent:create", args: { name: `@scout-${randomUUID().slice(0, 4)}` } },
      { operation: "agent:archive", args: { agent: `@${w.worker.name}` } },
      { operation: "agent:restart", args: { agent: `@${w.worker.name}` } },
      // Making a channel public lets everyone read its history: its own card too.
      { operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "private" } },
    ]) {
      const refused = await preparePlan(app.baseUrl, w, "owner", [create(`c-${randomUUID().slice(0, 4)}`), step]);
      assert.deepEqual([refused.status, refused.body.code], [400, "plan_step_consequential"], refused.text);
      assert.match(refused.body.error, /^Step 2 \((agent:(create|archive|restart)|channel:set_visibility)\): /);
    }

    // No cross-step reference in v1: a step's args are values, as on its own card.
    const name = `ref-${randomUUID().slice(0, 6)}`;
    const reference = await preparePlan(app.baseUrl, w, "owner", [create(name), { operation: "channel:update", args: { channel: { fromStep: 1 }, description: "x" } }]);
    assert.deepEqual([reference.status, reference.body.code], [400, "INVALID_ACTION"], reference.text);
    assert.equal((await channelsNamed(w.server.id, name)).length, 0);
  } finally {
    reset();
  }
});

test("a step whose target the agent can't see is the uniform not-found at prepare, the same as one that doesn't exist", async ({ app }) => {
  const w = await setup(app);
  try {
    const hidden = await channelService.createChannel(w.server.id, `hidden-${randomUUID().slice(0, 6)}`, "", "private");
    const name = `seen-${randomUUID().slice(0, 6)}`;
    const unseen = await preparePlan(app.baseUrl, w, "owner", [create(name), rename(hidden.name, `${hidden.name}-x`)]);
    const missing = await preparePlan(app.baseUrl, w, "owner", [create(name), rename(`nothing-${randomUUID().slice(0, 6)}`, "x-renamed")]);
    assert.equal(unseen.status, 404, unseen.text);
    assert.deepEqual([unseen.status, unseen.body.code, unseen.body.error], [missing.status, missing.body.code, missing.body.error]);
    assert.match(unseen.body.error, /^Step 2 \(channel:update\): /);
    assert.equal((await channelsNamed(w.server.id, name)).length, 0, "nothing posted, nothing ran");
  } finally {
    reset();
  }
});

test("a step whose summary changed before the confirm asks for the whole card again, and nothing runs until it is confirmed again", async ({ app }) => {
  const w = await setup(app);
  const calls = countingRealRunner();
  try {
    const name = `change-${randomUUID().slice(0, 6)}`;
    const task = await taskIn(w);
    const res = await preparePlan(app.baseUrl, w, "owner", [create(name), assign(w, task), { operation: "channel:update", args: { channel: `#${w.target.name}`, description: "Ops" } }]);
    assert.equal(res.status, 201, res.text);
    const before = (await stored(res.body.messageId)).action;
    // Step 3's channel was renamed by someone else: its summary (the name before) changed.
    await getDb().update(channels).set({ name: `${w.target.name}-elsewhere` }).where(eq(channels.id, w.target.id));
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal(changed.body.errorCode, "action_card_reconfirmation_required");
    assert.equal(calls.length, 0, "nothing ran, step 1 included");
    assert.equal((await channelsNamed(w.server.id, name)).length, 0);
    const row = await cardRow(res.body.messageId);
    assert.deepEqual([row.state, row.freezeState, row.result], ["prepared", "reconfirm_required", null]);
    const after = (await stored(res.body.messageId)).action as Body;
    assert.notEqual(after.digest, before.digest);
    assert.deepEqual(after.plan.steps[2].summaryModel.currentName, { kind: "text", text: `${w.target.name}-elsewhere` });
    assert.ok(after.plan.steps[2].shown.includes(`${w.target.name}-elsewhere`), after.plan.steps[2].shown);
    // The old form is refused; Confirm again opens it; then one confirm runs every step.
    const reconfirmed = await post(app.baseUrl, w, "owner", `${res.body.messageId}/reconfirm`, {});
    assert.equal(reconfirmed.status, 200, reconfirmed.text);
    const ran = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(ran.status, 200, ran.text);
    assert.equal(calls.length, 3);
    assert.equal((await channelService.getChannel(w.target.id))!.description, "Ops");
  } finally {
    reset();
  }
});

test("a renamed channel leaves a step's model alone but its line on the card stale: the whole card asks again, shows the new name, and then runs", async ({ app }) => {
  const w = await setup(app);
  const calls = countingRealRunner();
  try {
    const name = `stale-${randomUUID().slice(0, 6)}`;
    const task = await taskIn(w);
    const res = await preparePlan(app.baseUrl, w, "owner", [create(name), assign(w, task)]);
    assert.equal(res.status, 201, res.text);
    const before = (await stored(res.body.messageId)).action as Body;
    assert.ok(before.plan.steps[1].shown.includes(`#${w.target.name}`), before.plan.steps[1].shown);
    // Step 2's task is in a channel someone renamed: its model holds the channel by id, so only the name it shows moved.
    const renamed = `${w.target.name}-renamed`;
    await getDb().update(channels).set({ name: renamed }).where(eq(channels.id, w.target.id));
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal(changed.body.errorCode, "action_card_reconfirmation_required");
    assert.equal(calls.length, 0, "nothing ran");
    assert.equal((await channelsNamed(w.server.id, name)).length, 0);
    assert.equal((await cardRow(res.body.messageId)).freezeState, "reconfirm_required");
    const after = await stored(res.body.messageId);
    const step = (after.action as Body).plan.steps[1];
    assert.deepEqual(step.summaryModel, before.plan.steps[1].summaryModel, "the model is the same");
    assert.ok(step.shown.includes(`#${renamed}`) && !step.shown.includes(`#${w.target.name} `), step.shown);
    assert.ok(JSON.stringify((after.presentation as Body).card).includes(`#${renamed}`), "the card shows the new name");
    // Confirm again opens it; the next confirm runs both steps.
    assert.equal((await post(app.baseUrl, w, "owner", `${res.body.messageId}/reconfirm`, {})).status, 200);
    const ran = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(ran.status, 200, ran.text);
    assert.equal(calls.length, 2);
    assert.deepEqual(await assigneeOf(task.id), { type: "user", id: w.alice.id });
  } finally {
    reset();
  }
});

test("step 2 refused (the person lost the permission): the plan stops, step 1 stays done, step 3 doesn't run, and the result says so; a retry never runs step 1 again", async ({ app }) => {
  const w = await setup(app);
  const calls = countingRealRunner();
  try {
    await makeAdmin(w, "admin");
    const name = `stop-${randomUUID().slice(0, 6)}`;
    const task = await taskIn(w);
    const res = await preparePlan(app.baseUrl, w, "alice", [create(name), { operation: "channel:update", args: { channel: `#${w.target.name}`, description: "Ops room" } }, assign(w, task)]);
    assert.equal(res.status, 201, res.text);
    // Alice is no longer an admin when she confirms: the route's own check refuses step 2, as her, at that moment.
    await makeAdmin(w, "member");
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.body.errorCode, "request_refused");
    assert.equal((refused.body as Body).step, 2);
    assert.match(refused.body.error, /^Step 2 didn't go through \([\w_]+\), so the plan stopped there\. The steps before it stay done; nothing was undone\. The steps after it did not run;/);
    assert.equal(calls.length, 2, "steps 1 and 2 were sent, step 3 never");
    const [made] = await channelsNamed(w.server.id, name);
    assert.ok(made, "step 1 stays done (no rollback)");
    assert.equal((await channelService.getChannel(w.target.id))!.description ?? "", "");
    assert.deepEqual(await assigneeOf(task.id), { type: null, id: null }, "step 3 didn't run");
    const action = (await stored(res.body.messageId)).action as Body;
    assert.deepEqual(action.plan.steps.map((step: Body) => step.status), ["ran", "failed", "skipped"]);
    assert.equal(action.attempt, 2);
    assert.equal(action.refusal.code, action.plan.steps[1].outcome.code);
    const row = await cardRow(res.body.messageId);
    assert.deepEqual([row.state, row.result], ["prepared", null], "open again for a retry, no claim left");
    const spec = JSON.stringify(((await stored(res.body.messageId)).presentation as Body).card);
    for (const key of ["plan.step.ran", "plan.step.failed", "plan.step.skipped"]) assert.ok(spec.includes(`actionCard.preparedRequest.${key}`), key);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /1\. .*: done; 2\. .*: didn't go through \([\w_]+\); 3\. .*: not run\): still open\./);

    // Two presses at once, then a retry once she may: step 1 never runs again; steps 2 and 3 run once.
    await makeAdmin(w, "admin");
    const [a, b] = await Promise.all([
      decide(app.baseUrl, w, "alice", res.body.messageId, "confirm"),
      decide(app.baseUrl, w, "alice", res.body.messageId, "confirm"),
    ]);
    // One runs it; the other is told it is being confirmed, or (pressed after it ended) gets the done card back.
    assert.ok([a.status, b.status].includes(200) && [a.status, b.status].every((status) => status === 200 || status === 409), `${a.status} ${b.status}`);
    assert.deepEqual(calls.slice(2).map((call) => call.idempotencyKey), [`${res.body.messageId}:2:2`, `${res.body.messageId}:2:3`]);
    assert.equal(calls.filter((call) => call.request.method === "POST").length, 1, "step 1 ran once");
    assert.equal((await channelsNamed(w.server.id, name)).length, 1);
    assert.equal((await channelService.getChannel(w.target.id))!.description, "Ops room");
    assert.deepEqual(await assigneeOf(task.id), { type: "user", id: w.alice.id });
    assert.deepEqual(((await stored(res.body.messageId)).action as Body).plan.steps.map((step: Body) => step.status), ["ran", "ran", "ran"]);
    assert.equal((await cardRow(res.body.messageId)).state, "executed");
  } finally {
    reset();
  }
});

test("counting: a plan is one open card toward the cap, and each of its steps one request in the 24-hour budget", async ({ app }) => {
  const w = await world(app);
  try {
    // The test list (agent:stop, channel:archive), each step its own request.
    installList(TEST_ROUTES);
    const stop = { operation: "agent:stop", args: { agent: `@${w.worker.name}`, why: "plan" } };
    const plan = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, plan: { steps: [stop, { operation: "channel:archive", args: { channel: `#${w.target.name}` } }, stop] } });
    assert.equal(plan.status, 201, plan.text);
    for (let i = 0; i < 4; i += 1) await prepareStop(app.baseUrl, w, "alice", `single ${i}`);
    const sixth = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "agent:stop", args: { agent: `@${w.worker.name}` } });
    assert.equal(sixth.status, 409, sixth.text);
    assert.equal(sixth.body.code, "too_many_open_requests");
    assert.ok(sixth.body.error.includes(`${plan.body.messageId.slice(0, 8)} (request:plan)`), sixth.body.error);

    // The budget: 3 in 24 hours. The owner has none yet: a 4-step plan is over it, a 3-step one fits, and then
    // nothing more (each step counted, not the card).
    setPreparedRequestPerDayForTest(3);
    const four = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, plan: { steps: [stop, stop, stop, stop] } });
    assert.deepEqual([four.status, four.body.code], [429, "request_card_budget_spent"], four.text);
    const three = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, plan: { steps: [stop, stop, stop] } });
    assert.equal(three.status, 201, three.text);
    const more = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:stop", args: { agent: `@${w.worker.name}`, why: "one more" } });
    assert.deepEqual([more.status, more.body.code], [429, "request_card_budget_spent"], more.text);
  } finally {
    reset();
  }
});

test("a tampered stored plan never runs: a step changed without its digest, or a consequential step put in with one", async ({ app }) => {
  const w = await setup(app);
  const calls = countingRealRunner();
  try {
    const name = `tamper-${randomUUID().slice(0, 6)}`;
    const res = await preparePlan(app.baseUrl, w, "owner", [create(name), { operation: "channel:update", args: { channel: `#${w.target.name}`, description: "Room" } }]);
    assert.equal(res.status, 201, res.text);
    // A body changed in the database, the digest left as it was.
    await tamper(res.body.messageId, (action) => {
      const plan = action as unknown as Body;
      plan.plan.steps[0].body.visibility = "public";
      return plan as never;
    });
    const changedBody = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changedBody.status, 409, changedBody.text);
    assert.equal(changedBody.body.errorCode, "request_not_available");
    // A step swapped for agent:create, with a digest that matches it.
    await tamper(res.body.messageId, (action) => {
      const plan = action as unknown as Body;
      plan.plan.steps[0].body.visibility = "private";
      plan.plan.steps[1] = { ...plan.plan.steps[0], operation: "agent:create", route: "POST /api/agents", template: "agent.create", permission: "createAgents", body: { name: `sneaky-${randomUUID().slice(0, 4)}` } };
      plan.digest = createHash("sha256").update(canonicalJson({
        plan: plan.plan.steps.map((step: Body) => ({ operation: step.operation, route: step.route, params: step.params, body: step.body, summaryModel: step.summaryModel })),
      })).digest("hex");
      return plan as never;
    });
    const consequential = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(consequential.status, 409, consequential.text);
    assert.equal(consequential.body.errorCode, "request_not_available");
    assert.equal(calls.length, 0, "nothing ran");
    assert.equal((await channelsNamed(w.server.id, name)).length, 0);
    const row = await cardRow(res.body.messageId);
    assert.deepEqual([row.state, row.result], ["prepared", null]);
  } finally {
    reset();
  }
});

test("no answer for a step (a 5xx): the plan ends unknown there, the steps after it never run, and nothing runs again", async ({ app }) => {
  const w = await world(app);
  installList(TEST_ROUTES);
  let n = 0;
  const calls = stubRunner(async () => (++n === 2 ? { status: 503, body: { error: "Unavailable." } } : { status: 200, body: {} }));
  try {
    const stop = (why: string) => ({ operation: "agent:stop", args: { agent: `@${w.worker.name}`, why } });
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, plan: { steps: [stop("one"), stop("two"), stop("three")] } });
    assert.equal(res.status, 201, res.text);
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(calls.length, 2);
    const row = await cardRow(res.body.messageId);
    assert.deepEqual([row.state, (row.result as Body).outcome], ["executed", "unknown"]);
    const steps = ((await stored(res.body.messageId)).action as Body).plan.steps;
    assert.deepEqual(steps.map((step: Body) => [step.status, step.outcome?.code ?? null]), [["ran", null], ["pending", "unknown"], ["pending", null]]);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /1\. .*: done; 2\. .*: may have run \(no answer in time\); 3\. .*: not run yet\)/);
    assert.equal((await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm")).status, 200, "the done card back");
    assert.equal(calls.length, 2, "nothing ran again");
  } finally {
    reset();
  }
});

test("a plan is declined or withdrawn as a whole: nothing runs, and the agent's receipt lists its steps", async ({ app }) => {
  const w = await world(app);
  installList(TEST_ROUTES);
  const calls = stubRunner(async () => ({ status: 200, body: {} }));
  try {
    const stop = (why: string) => ({ operation: "agent:stop", args: { agent: `@${w.worker.name}`, why } });
    const declined = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, plan: { steps: [stop("a"), stop("b")] } });
    assert.equal(declined.status, 201, declined.text);
    assert.equal((await decide(app.baseUrl, w, "owner", declined.body.messageId, "decline")).status, 200);
    assert.equal((await cardRow(declined.body.messageId)).state, "declined");
    const withdrawn = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, plan: { steps: [stop("c"), stop("d")] } });
    const receipt = await agentApi(app.baseUrl, w.agentKey, `/actions/${withdrawn.body.messageId}/withdraw`);
    assert.equal(receipt.status, 200, receipt.text);
    assert.match(receipt.body.preparedRequest.summary, /^Run 2 steps in order: 1\. .*; 2\. /);
    assert.equal((await decide(app.baseUrl, w, "owner", withdrawn.body.messageId, "confirm")).status, 409);
    assert.equal(calls.length, 0);
  } finally {
    reset();
  }
});
