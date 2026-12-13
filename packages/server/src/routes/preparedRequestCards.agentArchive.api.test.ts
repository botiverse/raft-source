// The personal assistant's management cards (#proj-assistant:#39): `agent:archive` on the production list, over the real
// DELETE /api/agents/:id, its body held to `workspace: "keep"`.
//
// Pins: archiving an agent prepares with the agent, the channels it leaves and the open tasks released, is confirmed
// and runs the real route as the owner (the agent is archived, out of its channels, its task released); the preparing
// agent can't prepare its own archive; a stored card whose workspace became "delete" never runs; extra args are
// refused; a member without deleteAgents gets the route's refusal and the agent stays.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { tasks } from "../db/schema";
import { getAgent } from "../services/agentService";
import * as channelService from "../services/channelService";
import { createTasks } from "../services/taskService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, tamper, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  // The real route stops the agent first and forgets it after its write.
  const orchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  orchestrator.stopAgent = async () => {};
  orchestrator.evictCache = () => {};
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

test("agent:archive: prepared for the owner, confirmed, the real route archives the agent as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    await channelService.addAgent(w.target.id, w.worker.id);
    const { tasks: [task] } = await createTasks(w.target.id, "user", w.owner.id, [{ title: "ship the fix" }], { initiatingServerId: w.server.id });
    await getDb().update(tasks).set({ claimedByType: "agent", claimedById: w.worker.id }).where(eq(tasks.id, task!.id));
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:archive", args: { agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "DELETE /api/agents/:id", { id: w.worker.id }, { workspace: "keep" }, "deleteAgents", "agent.archive",
    ]);
    assert.deepEqual(action.summaryModel, { agent: { kind: "agent", id: w.worker.id }, handle: { kind: "text", text: `@${w.worker.name}` }, channels: { kind: "text", text: "1" }, tasks: { kind: "text", text: "1" } });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(await getAgent(w.worker.id), null);
    assert.ok((await getAgent(w.worker.id, true))?.deletedAt, "archived");
    assert.equal(await channelService.isChannelAgent(w.target.id, w.worker.id), false);
    const [released] = await getDb().select({ id: tasks.claimedById }).from(tasks).where(eq(tasks.id, task!.id));
    assert.equal(released!.id, null);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);
    assert.deepEqual((await stored(res.body.messageId)).action.summaryModel.handle, { kind: "text", text: `@${w.worker.name}` }, "the card still says who, once it is archived");
  } finally {
    reset();
  }
});

test("agent:archive: the preparing agent can't archive itself; extra args are refused; a count that changed before the confirm asks again", async ({ app }) => {
  const w = await setup(app);
  try {
    const self = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:archive", args: { agent: `@${w.agent.name}` } });
    assert.deepEqual([self.status, self.body.code], [409, "agent_archive_self"], self.text);
    for (const extra of [{ workspace: "delete" }, { force: true }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:archive", args: { agent: `@${w.worker.name}`, ...extra } });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_args"], `${JSON.stringify(extra)}: ${res.text}`);
    }

    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:archive", args: { agent: `@${w.worker.name}` } });
    assert.equal(card.status, 201, card.text);
    await channelService.addAgent(w.target.id, w.worker.id);
    const changed = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((changed.body as Body).errorCode, "action_card_reconfirmation_required");
    assert.ok(await getAgent(w.worker.id), "not archived");
  } finally {
    reset();
  }
});

test("agent:archive: a stored card whose workspace became delete never runs; a member without deleteAgents gets the route's refusal", async ({ app }) => {
  const w = await setup(app);
  try {
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:archive", args: { agent: `@${w.worker.name}` } });
    assert.equal(card.status, 201, card.text);
    await tamper(card.body.messageId, (action) => ({ ...action, body: { workspace: "delete" } }));
    const tampered = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(tampered.status, 409, tampered.text);
    assert.ok(await getAgent(w.worker.id), "not archived");

    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "agent:archive", args: { agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "insufficient_role"]);
    assert.ok(await getAgent(w.worker.id), "not archived");
  } finally {
    reset();
  }
});
