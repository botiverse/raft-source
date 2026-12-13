// The personal assistant's management cards (#proj-assistant:#39): `channel:remove_member` and `channel:remove_agent`
// (AppFather, Warden, #proj-apps:0d5e5781) on the production list, over the real DELETE
// /api/channels/:id/members/user|agent/:memberId.
//
// Pins: removing a person and an agent prepares with the channel and who leaves, is confirmed and runs the real route
// as the owner (they are no longer members); a Guest bound to the channel and a channel's last member are refused at
// prepare, and again at confirm (a member who became the channel's Guest meanwhile is not removed); someone not in the
// channel, #all, a hidden channel and extra args are refused at prepare; a member without removeChannelMembers gets the
// route's refusal and nobody is removed; and the route itself, run from a card, refuses to empty a private channel
// even when the card's checks passed (someone left between them and the route): the channel is never deleted.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { serverMembers } from "../db/schema";
import * as channelService from "../services/channelService";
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

async function makeGuest(w: Awaited<ReturnType<typeof setup>>, channelId: string) {
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: channelId }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.bob.id)));
}

test("channel:remove_member / channel:remove_agent: prepared for the owner, confirmed, the real route removes them as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.target.name}`, member: `@${w.alice.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "DELETE /api/channels/:id/members/user/:memberId", { id: w.target.id, memberId: w.alice.id }, {}, "removeChannelMembers", "channel.member.remove",
    ]);
    assert.deepEqual(action.summaryModel, { channel: { kind: "channel", id: w.target.id }, member: { kind: "user", id: w.alice.id } });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.alice.id), false);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    await channelService.addAgent(w.target.id, w.worker.id);
    const agentCard = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_agent", args: { channel: `#${w.target.name}`, agent: `@${w.worker.name}` } });
    assert.equal(agentCard.status, 201, agentCard.text);
    const agentAction = (await stored(agentCard.body.messageId)).action;
    assert.deepEqual([agentAction.route, agentAction.params, agentAction.template], ["DELETE /api/channels/:id/members/agent/:memberId", { id: w.target.id, memberId: w.worker.id }, "channel.agent.remove"]);
    assert.equal((await decide(app.baseUrl, w, "owner", agentCard.body.messageId, "confirm")).status, 200);
    assert.equal(await channelService.isChannelAgent(w.target.id, w.worker.id), false);
  } finally {
    reset();
  }
});

test("channel:remove_member: a Guest of the channel and a channel's last member are refused at prepare, and a member who became its Guest before confirm stays", async ({ app }) => {
  const w = await setup(app);
  try {
    await channelService.addHuman(w.target.id, w.bob.id);
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.target.name}`, member: `@${w.bob.name}` } });
    assert.equal(card.status, 201, card.text);

    await makeGuest(w, w.target.id);
    const guest = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.target.name}`, member: `@${w.bob.name}` } });
    assert.deepEqual([guest.status, guest.body.code], [409, "channel_guest_remove_unsupported"], guest.text);
    const atConfirm = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(atConfirm.status, 409, atConfirm.text);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.bob.id), true, "the Guest is not removed");

    // The preparing agent alone in a private channel: removing it would delete the channel.
    const room = await channelService.createChannel(w.server.id, `solo-${w.target.name}`, undefined, "private");
    await channelService.addAgent(room.id, w.agent.id);
    const last = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_agent", args: { channel: `#${room.name}`, agent: `@${w.agent.name}` } });
    assert.deepEqual([last.status, last.body.code], [409, "last_channel_member"], last.text);
  } finally {
    reset();
  }
});

test("channel:remove_member: someone not in the channel, #all, a hidden channel and extra args are refused at prepare; a member without removeChannelMembers gets the route's refusal", async ({ app }) => {
  const w = await setup(app);
  try {
    const notIn = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.target.name}`, member: `@${w.bob.name}` } });
    assert.deepEqual([notIn.status, notIn.body.code], [404, "user_not_found"], notIn.text);
    const all = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: "#all", member: `@${w.alice.name}` } });
    assert.ok([400, 404].includes(all.status), all.text);
    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: "#no-such-channel", member: `@${w.bob.name}` } });
    const hidden = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.hidden.name}`, member: `@${w.bob.name}` } });
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual([hidden.status, hidden.body.code], [missing.status, missing.body.code]);
    const extra = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${w.target.name}`, member: `@${w.alice.name}`, deleteIfLast: true } });
    assert.deepEqual([extra.status, extra.body.code], [400, "invalid_args"], extra.text);

    await channelService.addAgent(w.target.id, w.worker.id);
    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "channel:remove_agent", args: { channel: `#${w.target.name}`, agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus], ["request_refused", 403]);
    assert.equal(await channelService.isChannelAgent(w.target.id, w.worker.id), true);
  } finally {
    reset();
  }
});

test("channel:remove_member: run from a card, the route refuses to empty a private channel even past the card's checks, and the channel stays", async ({ app }) => {
  const w = await setup(app);
  try {
    // A template that skips the last-member check, as if everyone else left after it ran: the route's own guard decides.
    const permissive = {
      ...DELEGABLE_SUMMARY_TEMPLATES["channel.member.remove"]!,
      async model(request: { params: Record<string, string> }) {
        return { ok: true as const, model: { channel: { kind: "channel" as const, id: request.params.id! }, member: { kind: "user" as const, id: request.params.memberId! } } };
      },
    };
    // Whoever confirms a private channel's removal must see it, so is in it: only removing themselves can empty it.
    const room = await channelService.createChannel(w.server.id, `pair-${w.target.name}`, undefined, "private");
    await channelService.addHuman(room.id, w.owner.id);
    await channelService.addAgent(room.id, w.agent.id);
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:remove_member", args: { channel: `#${room.name}`, member: `@${w.owner.name}` } });
    assert.equal(card.status, 201, card.text);

    await channelService.removeAgent(room.id, w.agent.id);
    setDelegableCardRegistryForTest({
      routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>,
      templates: { ...DELEGABLE_SUMMARY_TEMPLATES, "channel.member.remove": permissive },
    });
    const refused = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus], ["request_refused", 409]);
    const after = await channelService.getChannel(room.id);
    assert.ok(after && !after.deletedAt, "the channel is not deleted");
    assert.equal(await channelService.isChannelHuman(room.id, w.owner.id), true);
  } finally {
    reset();
  }
});
