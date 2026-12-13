// The personal assistant's channel management cards, on the production list over their real routes, run as the
// person: `channel:set_visibility` (PATCH /api/channels/:id held to `visibility`, beside channel:update on the same
// route), `channel:add_members` (POST /api/channels/:id/members/batch held to user and agent ids) and `channel:leave`
// (POST /api/channels/:id/leave, the person's own leave). The pinned Artifact of channel:update:
// apps/artifacts/channelAnnouncementCard.api.test.ts.
//
// Pins: a private-making card is stored on the shared route under its own operation and template, confirmed, and the
// channel turns private (and the same state asks for nothing: refused at prepare); members by handle are added as the
// person, with their handles on the card; unknown handles, a hidden channel and a list already in the channel are
// refused at prepare; a leave card makes the person it names leave, no one else, and only they can confirm it; one
// for someone who isn't in the channel is refused at confirm and nothing changes; a leave that would empty a private
// channel (and so delete it) is refused by the template and, from a card, by the route, while the web's own leave
// still deletes it; a card that would show a private channel's name where not everyone can see it is refused at
// prepare, and works in the person's DM; the routes' own refusals reach the card (no changeChannelVisibility, not in
// the channel to add to); a stored body tampered across the two operations of PATCH /api/channels/:id never runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createApiTest } from "../test/integration/apiTest";
import * as channelService from "../services/channelService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { CHANNEL_LEAVE_RETURN_TEXT, CHANNEL_VISIBILITY_CHANGE_TEXT, DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { dispatchOwnerRoute } from "../services/ownerRouteDispatch";
import { cardRow } from "../test/actionCardFormFixture";
import { agentApi, decide, prepare, reset, stored, stubRunner, tamper, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

test("channel:set_visibility: stored on PATCH /api/channels/:id under its own operation, confirmed, the channel turns private; the same state is refused", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "private" } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual(
      [action.route, action.operation, action.params, action.body, action.permission, action.template],
      ["PATCH /api/channels/:id", "channel:set_visibility", { id: w.target.id }, { visibility: "private" }, "changeChannelVisibility", "channel.visibility"],
    );
    assert.deepEqual(action.summaryModel, { channel: { kind: "channel", id: w.target.id }, visibility: { kind: "text", text: CHANNEL_VISIBILITY_CHANGE_TEXT.private } });

    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.type, "private");

    const again = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "private" } });
    assert.deepEqual([again.status, again.body.code], [400, "nothing_to_change"], again.text);
    const joint = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "joint" } });
    assert.deepEqual([joint.status, joint.body.code], [400, "invalid_args"], joint.text);
  } finally {
    reset();
  }
});

test("channel:add_members: people and agents by handle are added as the person; unknown, hidden and already-in are refused at prepare", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: `#${w.target.name}`, members: `@${w.bob.name}, @${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body], ["POST /api/channels/:id/members/batch", { id: w.target.id }, { userIds: [w.bob.id], agentIds: [w.worker.id] }]);
    assert.deepEqual(action.summaryModel.members, { kind: "text", text: `@${w.bob.name}, @${w.worker.name}` });
    // Someone already in is left off the card: it names only who joins (AppFather, #proj-assistant:#40).
    const mixed = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: `#${w.target.name}`, members: [`@${w.alice.name}`, `@${w.bob.name}`] } });
    assert.equal(mixed.status, 201, mixed.text);
    assert.deepEqual((await stored(mixed.body.messageId)).action.summaryModel.members, { kind: "text", text: `@${w.bob.name}` });

    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.bob.id), true);
    assert.equal(await channelService.isChannelAgent(w.target.id, w.worker.id), true);

    const already = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: `#${w.target.name}`, members: [`@${w.alice.name}`] } });
    assert.deepEqual([already.status, already.body.code], [400, "nothing_to_change"], already.text);
    const unknown = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: `#${w.target.name}`, members: ["@no-such-person"] } });
    assert.deepEqual([unknown.status, unknown.body.code], [404, "user_not_found"], unknown.text);
    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: "#no-such-channel", members: [`@${w.alice.name}`] } });
    const hidden = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:add_members", args: { channel: `#${w.hidden.name}`, members: [`@${w.alice.name}`] } });
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual([hidden.status, hidden.body.code], [missing.status, missing.body.code]);
    assert.equal(await channelService.isChannelHuman(w.hidden.id, w.alice.id), false);
  } finally {
    reset();
  }
});

test("channel:leave: the person the card names leaves, no one else, and only they can confirm; someone not in the channel is refused at confirm", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "channel:leave", args: { channel: `#${w.target.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body], ["POST /api/channels/:id/leave", { id: w.target.id }, {}]);
    assert.deepEqual(action.summaryModel, { channel: { kind: "channel", id: w.target.id }, rejoin: { kind: "text", text: CHANNEL_LEAVE_RETURN_TEXT.public } });

    // Not the owner's to confirm, though they could leave themselves.
    const byOwner = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(byOwner.status, 403, byOwner.text);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.owner.id), true);

    const confirmed = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.alice.id);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.alice.id), false);
    assert.equal(await channelService.isChannelHuman(w.target.id, w.owner.id), true);
    assert.equal(await channelService.isChannelAgent(w.target.id, w.agent.id), true);

    // Bob isn't in it: the card is prepared (the agent can't tell), and refused when he confirms.
    await channelService.addHuman(w.channel.id, w.bob.id);
    const outside = await prepare(app.baseUrl, w, { to: `@${w.bob.name}`, operation: "channel:leave", args: { channel: `#${w.target.name}` } });
    assert.equal(outside.status, 201, outside.text);
    const refused = await decide(app.baseUrl, w, "bob", outside.body.messageId, "confirm");
    assert.deepEqual([refused.status, refused.body.code], [409, "not_channel_member"], refused.text);
    assert.equal((await cardRow(outside.body.messageId)).state, "prepared");
  } finally {
    reset();
  }
});

type W = Awaited<ReturnType<typeof setup>>;

/** Prepare a card in the agent's DM with the owner. */
const prepareInOwnerDm = (baseUrl: string, w: W, action: Record<string, unknown>) =>
  agentApi(baseUrl, w.agentKey, "/prepare-action", { target: `dm:@${w.owner.name}`, action: { type: "request:prepare", ...action } });

/** A private channel the owner and the agent are in (alice and bob are not). */
async function privateRoom(w: W) {
  const room = await channelService.createChannel(w.server.id, `quiet-${randomUUID().slice(0, 6)}`, undefined, "private");
  await channelService.addHuman(room.id, w.owner.id);
  await channelService.addAgent(room.id, w.agent.id);
  return room;
}

test("a card that would show a private channel where not everyone can see it is refused at prepare; in the owner's DM it works", async ({ app }) => {
  const w = await setup(app);
  try {
    const room = await privateRoom(w);
    for (const action of [
      { operation: "channel:update", args: { channel: `#${room.name}`, description: "Quiet room" } },
      { operation: "channel:set_visibility", args: { channel: `#${room.name}`, visibility: "public" } },
      { operation: "channel:add_members", args: { channel: `#${room.name}`, members: [`@${w.worker.name}`] } },
      { operation: "channel:leave", args: { channel: `#${room.name}` } },
    ]) {
      // The card's conversation is a public channel alice reads, and she can't see the private room.
      const wide = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, ...action });
      assert.deepEqual([wide.status, wide.body.code], [409, "card_conversation_too_wide"], `${action.operation}: ${wide.text}`);
      assert.match(wide.body.error, /DM/);
      const inDm = await prepareInOwnerDm(app.baseUrl, w, { to: `@${w.owner.name}`, ...action });
      assert.equal(inDm.status, 201, `${action.operation}: ${inDm.text}`);
    }
  } finally {
    reset();
  }
});

test("channel:leave never deletes a private channel: the last member is refused at confirm, and by the route from a card; the web's own leave is as before", async ({ app }) => {
  const w = await setup(app);
  try {
    // The agent leaves between prepare and confirm: the owner would be the last member.
    const room = await privateRoom(w);
    const res = await prepareInOwnerDm(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:leave", args: { channel: `#${room.name}` } });
    assert.equal(res.status, 201, res.text);
    await channelService.removeAgent(room.id, w.agent.id);
    const refused = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.deepEqual([refused.status, refused.body.code], [409, "last_channel_member"], refused.text);
    assert.ok(await channelService.getChannel(room.id), "the channel is still there");
    assert.equal(await channelService.isChannelHuman(room.id, w.owner.id), true);

    // The template saw two members, and the agent left just before the route ran: the route refuses it itself.
    const raced = await privateRoom(w);
    const card = await prepareInOwnerDm(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:leave", args: { channel: `#${raced.name}` } });
    assert.equal(card.status, 201, card.text);
    stubRunner(async (input) => {
      await channelService.removeAgent(raced.id, w.agent.id);
      return dispatchOwnerRoute(input);
    });
    const routeRefused = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(routeRefused.status, 409, routeRefused.text);
    assert.deepEqual([routeRefused.body.errorCode, (routeRefused.body as Body).routeStatus], ["request_refused", 409], routeRefused.text);
    const refusal = (await stored(card.body.messageId)).action.refusal;
    assert.deepEqual([refusal?.code, typeof refusal?.message], ["last_member_deletes_channel", "string"]);
    assert.ok(await channelService.getChannel(raced.id), "the channel is still there");
    assert.equal(await channelService.isChannelHuman(raced.id, w.owner.id), true);

    // The web's own leave, not from a card: the last member leaving a private channel still deletes it.
    const alone = await channelService.createChannel(w.server.id, `alone-${w.target.name}`, undefined, "private");
    await channelService.addHuman(alone.id, w.owner.id);
    const { headers } = await import("../test/actionCardFormFixture");
    const left = await fetch(`${app.baseUrl}/api/channels/${alone.id}/leave`, { method: "POST", headers: headers(w, "owner"), body: "{}" });
    assert.equal(left.status, 200, await left.text());
    assert.equal(await channelService.getChannel(alone.id), null);
  } finally {
    reset();
  }
});

test("the routes' own refusals reach the card: set_visibility without changeChannelVisibility, add_members by someone not in the channel", async ({ app }) => {
  const w = await setup(app);
  try {
    // alice is a plain member: no changeChannelVisibility (a server owner's or admin's).
    const visibility = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "private" } });
    assert.equal(visibility.status, 201, visibility.text);
    const notAllowed = await decide(app.baseUrl, w, "alice", visibility.body.messageId, "confirm");
    assert.deepEqual([notAllowed.status, notAllowed.body.errorCode, (notAllowed.body as Body).routeStatus], [409, "request_refused", 403], notAllowed.text);
    assert.equal((await stored(visibility.body.messageId)).action.refusal?.code, "channel_visibility_change_forbidden");
    assert.equal((await channelService.getChannel(w.target.id))!.type, "channel");

    // addChannelMembers is every member's, in a channel they are in: bob is not in the target.
    await channelService.addHuman(w.channel.id, w.bob.id);
    const add = await prepare(app.baseUrl, w, { to: `@${w.bob.name}`, operation: "channel:add_members", args: { channel: `#${w.target.name}`, members: [`@${w.worker.name}`] } });
    assert.equal(add.status, 201, add.text);
    const outside = await decide(app.baseUrl, w, "bob", add.body.messageId, "confirm");
    assert.deepEqual([outside.status, outside.body.errorCode], [409, "request_refused"], outside.text);
    assert.equal(await channelService.isChannelAgent(w.target.id, w.worker.id), false);
  } finally {
    reset();
  }
});

test("a stored body tampered across PATCH /api/channels/:id's two operations never runs", async ({ app }) => {
  const w = await setup(app);
  try {
    const update = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, description: "Roadmap" } });
    assert.equal(update.status, 201, update.text);
    await tamper(update.body.messageId, (action) => ({ ...action, body: { visibility: "private" } }));
    const asVisibility = await decide(app.baseUrl, w, "owner", update.body.messageId, "confirm");
    assert.equal(asVisibility.status, 409, asVisibility.text);

    const visibility = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:set_visibility", args: { channel: `#${w.target.name}`, visibility: "private" } });
    assert.equal(visibility.status, 201, visibility.text);
    await tamper(visibility.body.messageId, (action) => ({ ...action, body: { ...action.body, name: "renamed", description: "x" } }));
    const withName = await decide(app.baseUrl, w, "owner", visibility.body.messageId, "confirm");
    assert.equal(withName.status, 409, withName.text);

    const after = (await channelService.getChannel(w.target.id))!;
    assert.deepEqual([after.type, after.name, after.description ?? ""], ["channel", w.target.name, ""]);
  } finally {
    reset();
  }
});
