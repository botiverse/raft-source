// The personal assistant's management cards (#proj-assistant:#39): `channel:create` on the production list, over the real
// POST /api/channels, its body held to a public or private channel's name, description and first members.
//
// Pins: a public channel with a first member prepares with its name, who can see it, its description and its members,
// is confirmed and runs the real route as the owner (the channel exists, the owner is its channel admin, the member is
// in it); a private one likewise; a name the server already uses is refused at prepare, and a name taken between
// prepare and confirm is refused then with no second channel; a joint visibility, extra args, a Guest and an unknown
// handle are refused at prepare.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { channelHumans, serverMembers } from "../db/schema";
import * as channelService from "../services/channelService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow, channelsNamed } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

async function channelRole(channelId: string, userId: string) {
  const [row] = await getDb().select({ role: channelHumans.role }).from(channelHumans).where(and(eq(channelHumans.channelId, channelId), eq(channelHumans.userId, userId)));
  return row?.role ?? null;
}

test("channel:create: a public channel with a first member, prepared for the owner, confirmed, created by the real route as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    const name = `launch-${randomUUID().slice(0, 6)}`;
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: `#${name}`, visibility: "public", description: "Launch prep", members: [`@${w.alice.name}`, `@${w.worker.name}`] } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      "POST /api/channels", {}, { name, visibility: "public", description: "Launch prep", userIds: [w.alice.id], agentIds: [w.worker.id] }, "createPublicChannels", "channel.create",
    ]);
    assert.deepEqual(action.summaryModel, {
      name: { kind: "text", text: name },
      visibility: { kind: "text", text: "public — everyone on this server can see and join it" },
      description: { kind: "text", text: "Launch prep" },
      members: { kind: "text", text: `@${w.alice.name}, @${w.worker.name}` },
    });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    const [made] = await channelsNamed(w.server.id, name);
    assert.ok(made, "the channel exists");
    assert.equal(made.type, "channel");
    assert.equal(await channelRole(made.id, w.owner.id), "admin");
    assert.equal(await channelService.isChannelHuman(made.id, w.alice.id), true);
    assert.equal(await channelService.isChannelAgent(made.id, w.worker.id), true);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    const priv = `quiet-${randomUUID().slice(0, 6)}`;
    const privateCard = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: priv, visibility: "private" } });
    assert.equal(privateCard.status, 201, privateCard.text);
    assert.deepEqual((await stored(privateCard.body.messageId)).action.summaryModel.members, { kind: "text", text: "—" });
    assert.equal((await decide(app.baseUrl, w, "owner", privateCard.body.messageId, "confirm")).status, 200);
    const [madePrivate] = await channelsNamed(w.server.id, priv);
    assert.equal(madePrivate?.type, "private");
    assert.equal(await channelRole(madePrivate!.id, w.owner.id), "admin");

    // The person confirming among the first members: still its channel admin, once.
    const self = `self-${randomUUID().slice(0, 6)}`;
    const selfCard = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: self, visibility: "private", members: [`@${w.owner.name}`] } });
    assert.equal(selfCard.status, 201, selfCard.text);
    const selfConfirmed = await decide(app.baseUrl, w, "owner", selfCard.body.messageId, "confirm");
    assert.equal(selfConfirmed.status, 200, selfConfirmed.text);
    const [madeSelf] = await channelsNamed(w.server.id, self);
    assert.equal(await channelRole(madeSelf!.id, w.owner.id), "admin");
  } finally {
    reset();
  }
});

test("channel:create: a name already used is refused at prepare, and one taken before the confirm is refused then with no second channel", async ({ app }) => {
  const w = await setup(app);
  try {
    const taken = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: w.target.name, visibility: "public" } });
    assert.deepEqual([taken.status, taken.body.code], [409, "channel_name_taken"], taken.text);

    const name = `race-${randomUUID().slice(0, 6)}`;
    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name, visibility: "private" } });
    assert.equal(card.status, 201, card.text);
    await channelService.createChannel(w.server.id, name);
    const atConfirm = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(atConfirm.status, 409, atConfirm.text);
    assert.equal((atConfirm.body as Body).errorCode, "channel_name_taken");
    assert.equal((await channelsNamed(w.server.id, name)).length, 1);
  } finally {
    reset();
  }
});

test("channel:create: a joint visibility, extra args, a Guest, an unknown handle and an invalid name are refused at prepare", async ({ app }) => {
  const w = await setup(app);
  try {
    const name = `nope-${randomUUID().slice(0, 6)}`;
    for (const args of [
      { name, visibility: "joint" },
      { name, visibility: "public", actionCardMessageId: randomUUID() },
      { name, visibility: "public", jointInvites: ["other"] },
      { name, visibility: "public", members: Array.from({ length: 11 }, () => `@${w.alice.name}`) },
    ]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_args"], `${JSON.stringify(args)}: ${res.text}`);
    }
    const reserved = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: "all", visibility: "public" } });
    assert.ok(["channel_name_reserved", "channel_name_taken"].includes(reserved.body.code), reserved.text);
    const invalid = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name: "no spaces allowed", visibility: "public" } });
    assert.deepEqual([invalid.status, invalid.body.code], [400, "channel_name_invalid"], invalid.text);
    const unknown = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name, visibility: "public", members: ["@nobody-by-that-name"] } });
    assert.deepEqual([unknown.status, unknown.body.code], [404, "user_not_found"], unknown.text);

    await getDb().update(serverMembers).set({ role: "guest", guestChannelId: w.target.id }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.bob.id)));
    const guest = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:create", args: { name, visibility: "public", members: [`@${w.bob.name}`] } });
    assert.deepEqual([guest.status, guest.body.code], [409, "guest_other_channel"], guest.text);
    assert.equal((await channelsNamed(w.server.id, name)).length, 0);
  } finally {
    reset();
  }
});
