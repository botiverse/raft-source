// The personal assistant's management cards (#proj-assistant:#39): `agent:create` on the production list, over the real
// POST /api/agents, its body held to a name and a description.
//
// Pins: a new agent prepares with its name and description, is confirmed and created by the real route as the owner
// (its creator is the owner; its runtime is the server's default), the card naming the Computer the route picks (by id),
// the runtime and the model (no seat row; a card stored with the old seats row asks again, then confirms), a different Computer
// at confirm asking again; a name an agent here already has is refused at
// prepare, and one taken before the confirm is refused then with no second agent; a model, env vars, a Computer and
// other extra args are refused at prepare; a member without createAgents gets the route's refusal and nothing is made.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, machines } from "../db/schema";
import { createAgent } from "../services/agentService";
import { registerMachine } from "../services/machineService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow, post } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, tamper, waitFor, world } from "../test/preparedRequestFixture";
import { preparedRequestDigest } from "../services/preparedRequestCards";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

async function agentsNamed(serverId: string, name: string) {
  return getDb().select().from(agents).where(and(eq(agents.serverId, serverId), eq(agents.name, name), isNull(agents.deletedAt)));
}

test("agent:create: prepared for the owner, confirmed, the real route creates the agent with the owner as its creator", async ({ app }) => {
  const w = await setup(app);
  try {
    const name = `scout-${randomUUID().slice(0, 6)}`;
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name: `@${name}`, description: "Watches the launch checklist." } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "POST /api/agents", {}, { name, description: "Watches the launch checklist." }, "createAgents", "agent.create",
    ]);
    const { computer, runtime, model, ...asked } = action.summaryModel;
    assert.deepEqual(asked, { name: { kind: "text", text: name }, description: { kind: "text", text: "Watches the launch checklist." } });
    assert.deepEqual([computer, runtime], [{ kind: "text", text: "—" }, { kind: "text", text: "claude" }], "no Computer here; the default runtime");
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    const [made] = await agentsNamed(w.server.id, name);
    assert.ok(made, "the agent exists");
    assert.deepEqual([made.creatorType, made.creatorId, made.description, made.runtime, made.model, made.machineId, made.assistantOwnerUserId], ["user", w.owner.id, "Watches the launch checklist.", "claude", (model as { text: string }).text, null, null]);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);
  } finally {
    reset();
  }
});

test("agent:create: a taken name is refused at prepare, and one taken before the confirm is refused then with no second agent", async ({ app }) => {
  const w = await setup(app);
  try {
    const taken = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name: w.worker.name } });
    assert.deepEqual([taken.status, taken.body.code], [409, "agent_name_taken"], taken.text);
    const reserved = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name: "someone-assistant" } });
    assert.deepEqual([reserved.status, reserved.body.code], [400, "agent_name_reserved_for_assistants"], reserved.text);

    const name = `race-${randomUUID().slice(0, 6)}`;
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name } });
    assert.equal(card.status, 201, card.text);
    await createAgent(w.server.id, name, { runtime: "claude" });
    const atConfirm = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(atConfirm.status, 409, atConfirm.text);
    assert.equal((atConfirm.body as Body).errorCode, "agent_name_taken");
    assert.equal((await agentsNamed(w.server.id, name)).length, 1);
  } finally {
    reset();
  }
});

test("agent:create: a model, env vars, a Computer and extra args are refused; a member without createAgents gets the route's refusal", async ({ app }) => {
  const w = await setup(app);
  try {
    const name = `nope-${randomUUID().slice(0, 6)}`;
    for (const extra of [{ model: "opus" }, { runtime: "codex" }, { envVars: "TOKEN=x" }, { machineId: randomUUID() }, { avatarUrl: "pixel:1" }, { external: true }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name, ...extra } });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_args"], `${JSON.stringify(extra)}: ${res.text}`);
    }

    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "agent:create", args: { name } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "agent_create_forbidden"]);
    assert.equal((await agentsNamed(w.server.id, name)).length, 0);
  } finally {
    reset();
  }
});

test("agent:create: the card names the Computer the route picks, by id, and a Computer attached before the confirm asks again", async ({ app }) => {
  const w = await setup(app);
  try {
    const { machine: first } = await registerMachine(w.server.id, w.owner.id, `first-${randomUUID().slice(0, 6)}`);
    const name = `placed-${randomUUID().slice(0, 6)}`;
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name } });
    assert.equal(card.status, 201, card.text);
    assert.deepEqual((await stored(card.body.messageId)).action.summaryModel.computer, { kind: "computer", id: first.id });
    const confirmed = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await agentsNamed(w.server.id, name))[0]?.machineId, first.id, "created on the Computer the card named");

    // The earliest-attached Computer is picked; revoking it moves the pick, and a card prepared before asks again.
    const other = `moved-${randomUUID().slice(0, 6)}`;
    const second = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name: other } });
    assert.equal(second.status, 201, second.text);
    await registerMachine(w.server.id, w.owner.id, `later-${randomUUID().slice(0, 6)}`);
    await getDb().update(machines).set({ apiKeyHash: `revoked:${randomUUID()}` }).where(eq(machines.id, first.id));
    const changed = await decide(app.baseUrl, w, "owner", second.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((changed.body as Body).errorCode, "action_card_reconfirmation_required");
    assert.equal((await agentsNamed(w.server.id, other)).length, 0);
  } finally {
    reset();
  }
});

test("agent:create: a card stored with the old \"Seats used, with it\" row asks to be confirmed again, shows today's rows, then confirms", async ({ app }) => {
  const w = await setup(app);
  try {
    const name = `older-${randomUUID().slice(0, 6)}`;
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:create", args: { name } });
    assert.equal(res.status, 201, res.text);
    // As it was stored before the seats row went away.
    await tamper(res.body.messageId, (action) => {
      const old = {
        ...action,
        display: { ...action.display, fields: [...action.display.fields, { label: "actionCard.preparedRequest.field.seatsAfter", value: "seats" }] },
        summaryModel: { ...action.summaryModel, seats: { kind: "text", text: "1/∞" } },
      } as typeof action;
      return { ...old, digest: preparedRequestDigest(old) };
    });
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((changed.body as Body).errorCode, "action_card_reconfirmation_required");
    const now = (await stored(res.body.messageId)).action;
    assert.equal(now.summaryModel.seats, undefined);
    assert.ok(!now.display.fields.some((field) => field.value === "seats"), "today's rows, no seats row");
    const reopened = await post(app.baseUrl, w, "owner", `${res.body.messageId}/reconfirm`, {});
    assert.equal(reopened.status, 200, reopened.text);
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await agentsNamed(w.server.id, name)).length, 1);
  } finally {
    reset();
  }
});
