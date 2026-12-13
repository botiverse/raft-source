// The personal assistant's management cards (#proj-assistant:#39): `agent:update_profile` on the production list, over
// the real PATCH /api/agents/:id, its body held to displayName and description.
//
// Pins: a new display name prepares with the agent, its display name before and after and its description, is
// confirmed and runs the real route as the owner; the body carries only what changes, and nothing changing is
// refused; the model, a server role, env vars and other extra args are refused at prepare; a personal assistant is
// refused; a stored card whose body gains a serverRole never runs; a member without editAgents gets the route's
// refusal and nothing changes.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents } from "../db/schema";
import { getAgent } from "../services/agentService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, tamper, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  // The real route evicts the agent's cached config after its write and pushes its new profile to it.
  const orchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  orchestrator.evictCache = () => {};
  orchestrator.applyAgentConfig = async () => "not_running";
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

test("agent:update_profile: prepared for the owner, confirmed, the real route renames the agent as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    await getDb().update(agents).set({ description: "Builds things." }).where(eq(agents.id, w.worker.id));
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "Night Builder", description: "Builds things." } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    // The unchanged description is not sent.
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "PATCH /api/agents/:id", { id: w.worker.id }, { displayName: "Night Builder" }, "editAgents", "agent.profile.update",
    ]);
    assert.deepEqual(action.summaryModel, {
      agent: { kind: "agent", id: w.worker.id },
      displayNameBefore: { kind: "text", text: w.worker.displayName ?? w.worker.name },
      displayName: { kind: "text", text: "Night Builder" },
      description: { kind: "text", text: "Builds things." },
    });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    const after = (await getAgent(w.worker.id))!;
    assert.deepEqual([after.displayName, after.description, after.model, after.runtime], ["Night Builder", "Builds things.", w.worker.model, w.worker.runtime]);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    const same = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "Night Builder" } });
    assert.deepEqual([same.status, same.body.code], [400, "nothing_to_change"], same.text);
  } finally {
    reset();
  }
});

test("agent:update_profile: the model, a server role, env vars and other extra args are refused at prepare; a legacy personal assistant is not found", async ({ app }) => {
  const w = await setup(app);
  try {
    for (const extra of [{ model: "opus" }, { serverRole: "admin" }, { envVars: "TOKEN=x" }, { avatarUrl: "pixel:1" }, { runtime: "codex" }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "x", ...extra } });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_args"], `${JSON.stringify(extra)}: ${res.text}`);
    }
    // A legacy assistant is no one to the preparing agent: the uniform refusal, never "it is an assistant".
    await getDb().update(agents).set({ assistantOwnerUserId: w.alice.id }).where(eq(agents.id, w.worker.id));
    const others = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "Not Ottie" } });
    assert.deepEqual([others.status, others.body.code], [404, "user_not_found"], others.text);
  } finally {
    reset();
  }
});

test("agent:update_profile: a stored card whose body gains a serverRole never runs; a member without editAgents gets the route's refusal", async ({ app }) => {
  const w = await setup(app);
  try {
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "Escalated" } });
    assert.equal(card.status, 201, card.text);
    await tamper(card.body.messageId, (action) => ({ ...action, body: { ...action.body, serverRole: "admin" } }));
    const tampered = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(tampered.status, 409, tampered.text);
    assert.notEqual((await getAgent(w.worker.id))!.displayName, "Escalated");
    assert.equal(await getActorServerRoleInServer(w.server.id, "agent", w.worker.id), "member");

    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "agent:update_profile", args: { agent: `@${w.worker.name}`, displayName: "Alice's Builder" } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "insufficient_role"]);
    assert.notEqual((await getAgent(w.worker.id))!.displayName, "Alice's Builder");
  } finally {
    reset();
  }
});
