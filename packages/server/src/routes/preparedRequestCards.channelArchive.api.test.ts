// The personal assistant's management cards (#proj-assistant:#39): `channel:archive` (RFC 085 §5) and its reversible
// pair `channel:unarchive` (AppFather, Warden, #proj-apps:0d5e5781), on the production list
// (services/delegableCardRoutes.ts), over the real POST /api/channels/:id/archive and /unarchive.
//
// Pins: an archive prepares with the channel and how many Guests lose their server membership, is confirmed and
// runs the real route as the person (the channel is archived, the system line names them), and the unarchive card
// brings it back; a member without archiveChannels gets nothing archived and the route's fixed sentence; a channel
// already in the asked state, #all, or one the agent can't see is refused at prepare; the args carry no body.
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

function useList() {
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
}

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  useList();
  return w;
}

test("channel:archive then channel:unarchive: prepared for the owner, confirmed, the real routes run as the owner; the agent hears success", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:archive", args: { channel: `#${w.target.name}` }, note: "The launch is over." });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.preparedRequest.operation, "channel:archive");
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], ["POST /api/channels/:id/archive", { id: w.target.id }, {}, "archiveChannels", "channel.archive"]);
    assert.deepEqual(action.summaryModel, { channel: { kind: "channel", id: w.target.id }, guests: { kind: "text", text: "0" } });

    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.ok((await channelService.getChannel(w.target.id))!.archivedAt, "archived");
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    // Archiving it again: nothing to do, refused at prepare.
    const again = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:archive", args: { channel: `#${w.target.name}` } });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.body.code, "channel_already_archived");

    const back = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:unarchive", args: { channel: `#${w.target.name}` } });
    assert.equal(back.status, 201, back.text);
    const backAction = (await stored(back.body.messageId)).action;
    assert.deepEqual([backAction.route, backAction.params, backAction.body, backAction.template], ["POST /api/channels/:id/unarchive", { id: w.target.id }, {}, "channel.unarchive"]);
    assert.deepEqual(backAction.summaryModel, { channel: { kind: "channel", id: w.target.id } });
    const unarchived = await decide(app.baseUrl, w, "owner", back.body.messageId, "confirm");
    assert.equal(unarchived.status, 200, unarchived.text);
    assert.equal((await channelService.getChannel(w.target.id))!.archivedAt, null, "unarchived");

    const notArchived = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:unarchive", args: { channel: `#${w.target.name}` } });
    assert.equal(notArchived.status, 409, notArchived.text);
    assert.equal(notArchived.body.code, "channel_not_archived");
  } finally {
    reset();
  }
});

test("channel:archive: the card counts the Guests who lose server access, and a different count at confirm asks again", async ({ app }) => {
  const w = await setup(app);
  try {
    await channelService.addHuman(w.target.id, w.bob.id);
    await getDb().update(serverMembers).set({ role: "guest", guestChannelId: w.target.id }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.bob.id)));
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:archive", args: { channel: `#${w.target.name}` } });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual((await stored(res.body.messageId)).action.summaryModel.guests, { kind: "text", text: "1" });

    await getDb().update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.bob.id)));
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.archivedAt, null, "nothing archived");
  } finally {
    reset();
  }
});

test("channel:archive: a member without archiveChannels gets the route's refusal and nothing is archived", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "channel:archive", args: { channel: `#${w.target.name}` } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "channel_archive_forbidden"]);
    assert.equal((await channelService.getChannel(w.target.id))!.archivedAt, null);
    assert.equal((await cardRow(res.body.messageId)).state, "prepared");
  } finally {
    reset();
  }
});

test("channel:archive / channel:unarchive: #all, a channel the agent can't see and extra args are refused at prepare", async ({ app }) => {
  const w = await setup(app);
  try {
    for (const operation of ["channel:archive", "channel:unarchive"]) {
      const all = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation, args: { channel: "#all" } });
      assert.ok([400, 404].includes(all.status), `${operation} #all: ${all.text}`);
      const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation, args: { channel: "#no-such-channel" } });
      assert.equal(missing.status, 404, missing.text);
      const unseen = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation, args: { channel: `#${w.hidden.name}` } });
      assert.equal(unseen.status, 404, unseen.text);
      assert.equal(unseen.body.code, missing.body.code, "the same refusal as a missing channel");
      const extra = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation, args: { channel: `#${w.target.name}`, delete: true } });
      assert.equal(extra.status, 400, extra.text);
      assert.equal(extra.body.code, "invalid_args");
    }
  } finally {
    reset();
  }
});
