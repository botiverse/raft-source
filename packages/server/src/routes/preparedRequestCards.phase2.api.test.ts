// RFC 085 Phase 2: `agent:restart`, the delegable list's entry over the real POST /api/agents/:id/reset with its body
// held to `{ mode: "restart" }` (services/delegableCardRoutes.ts).
//
// Pins: a restart prepares, is confirmed and runs the real reset route as the person who confirms (the route's own
// Activity row names them, and the orchestrator is asked for a restart, never a session or full reset); a person the
// route refuses (no controlAgentRuntime: a guest, the one role without it) gets nothing restarted; the route's other modes are refused at
// prepare whatever a resolver builds (`{}`, which the route reads as a session reset, `session`, `full`,
// `clearWorkspace`), the agent's args never carry a body, a stored card whose body says otherwise never runs, and
// the template refuses any body but restart.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agentOperatorEvents, serverMembers } from "../db/schema";
import * as channelService from "../services/channelService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, stubRunner, tamper, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

const RESTART = "POST /api/agents/:id/reset";

function useList(routes: Partial<Record<DelegableRouteKey, DelegableCardRoute>> = DELEGABLE_CARD_ROUTES) {
  setDelegableCardRegistryForTest({ routes: routes as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
}

/** The fixture's world on the production list, bob in the card's conversation, and the orchestrator's resets recorded (the real reset route calls it). */
async function phase2(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  useList();
  await channelService.addHuman(w.channel.id, w.bob.id);
  const resets: Array<{ agentId: string; mode: string; actorUserId: unknown }> = [];
  const orchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  orchestrator.resetAgent = async (agentId: string, mode: string, options: { revokeRunnerCredentials?: { actorUserId?: string } } = {}) => {
    resets.push({ agentId, mode, actorUserId: options.revokeRunnerCredentials?.actorUserId });
  };
  return { ...w, resets };
}

test("agent:restart: prepared for a member, confirmed, the real reset route restarts the agent as that member; the agent hears success", async ({ app }) => {
  const w = await phase2(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "agent:restart", args: { agent: `@${w.worker.name}` }, note: "It is stuck on a stale tool list." });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual(res.body.preparedRequest, {
      summary: `Restart @${w.worker.name} (Agent: @${w.worker.name})`, title: `Restart @${w.worker.name}`, for: `@${w.alice.name}`, operation: "agent:restart", result: "reply",
    });
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [RESTART, { id: w.worker.id }, { mode: "restart" }, "controlAgentRuntime", "agent.restart"]);
    assert.deepEqual(action.summaryModel, { agent: { kind: "agent", id: w.worker.id } });

    const confirmed = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    // The route accepted it (202) and asked the orchestrator for a restart, as the person who confirmed.
    await waitFor(async () => w.resets.length, (count) => count > 0);
    assert.deepEqual(w.resets, [{ agentId: w.worker.id, mode: "restart", actorUserId: w.alice.id }]);
    // The route's own Activity row: a restart, by alice.
    const events = await getDb().select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, w.worker.id));
    assert.deepEqual(events.map((event) => [event.kind, event.actorUserId]), [["restart", w.alice.id]]);
    const row = await cardRow(res.body.messageId);
    assert.equal(row.executedByUserId, w.alice.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);
  } finally {
    reset();
  }
});

test("agent:restart: the request that runs is the reset route with mode restart, under the person's own session", async ({ app }) => {
  const w = await phase2(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:restart", args: { agent: w.worker.name } });
    assert.equal(res.status, 201, res.text);
    const calls = stubRunner(async () => ({ status: 202, body: { ok: true, status: "accepted" } }));
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual(calls[0]!.request, { method: "POST", path: `/api/agents/${w.worker.id}/reset`, body: { mode: "restart" } });
    assert.equal(calls[0]!.ownerRequest.headers.authorization, `Bearer ${w.tokens.owner}`, "the person's own session");
  } finally {
    reset();
  }
});

test("agent:restart: a guest (the one role without controlAgentRuntime) can't be asked, and one who became a guest after prepare is refused by the route; nothing restarts", async ({ app }) => {
  const w = await phase2(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.bob.name}`, operation: "agent:restart", args: { agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    await getDb().update(serverMembers).set({ role: "guest", guestChannelId: w.channel.id }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.bob.id)));

    // Asked again, now as a guest: refused at prepare.
    const asGuest = await prepare(app.baseUrl, w, { to: `@${w.bob.name}`, operation: "agent:restart", args: { agent: `@${w.worker.name}` } });
    assert.equal(asGuest.status, 409, asGuest.text);
    assert.equal(asGuest.body.code, "addressee_cannot_act_here");

    // The card prepared while bob was a member: the route runs as him and refuses him (the agents router's guest
    // guard answers before its controlAgentRuntime check), nothing restarts, and the card stays open.
    const refused = await decide(app.baseUrl, w, "bob", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "agent_directory_guest_forbidden"]);
    assert.deepEqual(w.resets, [], "nothing restarted");
    const events = await getDb().select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, w.worker.id));
    assert.deepEqual(events, []);
    assert.equal((await cardRow(res.body.messageId)).state, "prepared");
  } finally {
    reset();
  }
});

test("agent:restart: the reset route's other modes are refused at prepare, the args carry no body, and a stored card that says otherwise never runs", async ({ app }) => {
  const w = await phase2(app);
  const calls = stubRunner(async () => ({ status: 202, body: { ok: true } }));
  try {
    const restart = DELEGABLE_CARD_ROUTES[RESTART];
    // `{}` is what the route reads as a session reset; `full` and `clearWorkspace` clear the workspace.
    for (const body of [{}, { mode: "session" }, { mode: "full" }, { clearWorkspace: true }, { mode: "restart", clearWorkspace: true }]) {
      useList({ ...DELEGABLE_CARD_ROUTES, [RESTART]: { ...restart, operation: { ...restart.operation, resolve: async () => ({ ok: true, params: { id: w.worker.id }, body }) } } });
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:restart", args: { agent: `@${w.worker.name}` } });
      assert.equal(res.status, 400, `${JSON.stringify(body)}: ${res.text}`);
      assert.equal(res.body.code, "invalid_args", JSON.stringify(body));
    }

    useList();
    for (const args of [{ agent: `@${w.worker.name}`, mode: "session" }, { agent: `@${w.worker.name}`, clearWorkspace: true }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:restart", args });
      assert.equal(res.status, 400, res.text);
      assert.equal(res.body.code, "invalid_args");
    }
    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:restart", args: { agent: "@no-such-agent" } });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "user_not_found");

    for (const body of [{ mode: "session" }, { mode: "full" }, {}] as Array<Record<string, string>>) {
      const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "agent:restart", args: { agent: `@${w.worker.name}` } });
      assert.equal(card.status, 201, card.text);
      await tamper(card.body.messageId, (action) => ({ ...action, body }));
      const refused = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
      assert.equal(refused.status, 409, `${JSON.stringify(body)}: ${refused.text}`);
      assert.equal((refused.body as Body).errorCode, "request_changed_unavailable", JSON.stringify(body));
    }
    assert.equal(calls.length, 0, "nothing ran");

    // The template itself never draws Restart for another mode, whatever a looser schema might take.
    const template = DELEGABLE_SUMMARY_TEMPLATES["agent.restart"]!;
    const ctx = { serverId: w.server.id as never, viewer: { kind: "user" as const, userId: w.owner.id } };
    for (const body of [{}, { mode: "session" }, { mode: "full" }, { clearWorkspace: true }, { mode: "restart", clearWorkspace: true }]) {
      const model = await template.model({ params: { id: w.worker.id }, body }, ctx);
      assert.deepEqual([model.ok, !model.ok && model.refusal.code], [false, "invalid_args"], JSON.stringify(body));
    }
    assert.deepEqual(await template.model({ params: { id: w.worker.id }, body: { mode: "restart" } }, ctx), { ok: true, model: { agent: { kind: "agent", id: w.worker.id } } });
  } finally {
    reset();
  }
});
