// The personal assistant's management cards (#proj-assistant:#39): `channel:update` (AppFather, Warden,
// #proj-apps:0d5e5781) on the production list, over the real PATCH /api/channels/:id with its body held to `name`
// and `description`.
//
// Pins: a rename prepares with the channel, the name before (frozen text: a rename meanwhile asks again) and the name
// and description after, is confirmed and runs the real route
// as the person (the channel is renamed); a description-only change keeps the name; a name the server already uses
// (an archived channel's too), an unchanged channel, an archived channel, #all, a hidden channel and extra args
// (visitorVisible, visibility) are refused at prepare (the pinned Artifact: apps/artifacts/channelAnnouncementCard.api.test.ts); a member without editChannelMetadata gets the route's refusal
// and nothing changes; a stored card whose body adds visitorVisible never runs.
import assert from "node:assert/strict";
import { createApiTest } from "../test/integration/apiTest";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels } from "../db/schema";
import * as channelService from "../services/channelService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, tamper, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

test("channel:update: a rename prepared for the owner, confirmed, the real route renames the channel as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    const newName = `${w.target.name}-v2`;
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: `#${newName}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], ["PATCH /api/channels/:id", { id: w.target.id }, { name: newName }, "editChannelMetadata", "channel.update"]);
    assert.deepEqual(action.summaryModel, { channel: { kind: "channel", id: w.target.id }, currentName: { kind: "text", text: w.target.name }, name: { kind: "text", text: newName }, description: { kind: "text", text: "—" }, announcement: { kind: "text", text: "unchanged" } });

    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.name, newName);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);

    // A description only: the name stays, and the card shows it as it is.
    const describe = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${newName}`, description: "Launch planning" } });
    assert.equal(describe.status, 201, describe.text);
    const described = (await stored(describe.body.messageId)).action;
    assert.deepEqual(described.body, { description: "Launch planning" });
    assert.deepEqual(described.summaryModel.name, { kind: "text", text: newName });
    assert.equal((await decide(app.baseUrl, w, "owner", describe.body.messageId, "confirm")).status, 200);
    const after = (await channelService.getChannel(w.target.id))!;
    assert.deepEqual([after.name, after.description], [newName, "Launch planning"]);
  } finally {
    reset();
  }
});

test("channel:update: the card keeps the name before as text, and a rename by someone else before confirm asks again", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, description: "Roadmap" } });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual((await stored(res.body.messageId)).action.summaryModel.currentName, { kind: "text", text: w.target.name });

    await getDb().update(channels).set({ name: `${w.target.name}-elsewhere` }).where(eq(channels.id, w.target.id));
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.description ?? "", "", "nothing changed");
  } finally {
    reset();
  }
});

test("channel:update: a name in use (an archived channel's too), no change, an archived channel, #all, a hidden channel and extra args are refused at prepare", async ({ app }) => {
  const w = await setup(app);
  try {
    const old = await channelService.createChannel(w.server.id, `old-${w.target.name}`);
    await channelService.archiveChannel(old.id, w.owner.id);
    const taken = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: old.name } });
    assert.equal(taken.status, 409, taken.text);
    assert.equal(taken.body.code, "channel_name_taken");

    const same = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: w.target.name } });
    assert.equal(same.status, 400, same.text);
    assert.equal(same.body.code, "nothing_to_change");

    const archived = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${old.name}`, name: "fresh-name" } });
    assert.ok([404, 409].includes(archived.status), archived.text);

    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: "#no-such-channel", name: "x-y" } });
    const hidden = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.hidden.name}`, name: "x-y" } });
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual([hidden.status, hidden.body.code], [missing.status, missing.body.code]);

    // Visibility is channel:set_visibility's own card.
    for (const extra of [{ visitorVisible: true }, { visibility: "public" }]) {
      const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: "x-y", ...extra } });
      assert.equal(res.status, 400, `${JSON.stringify(extra)}: ${res.text}`);
      assert.equal(res.body.code, "invalid_args");
    }
  } finally {
    reset();
  }
});

test("channel:update: a member without editChannelMetadata gets the route's refusal; a stored card whose body adds visitorVisible never runs", async ({ app }) => {
  const w = await setup(app);
  try {
    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: "renamed-by-alice" } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus], ["request_refused", 403]);
    assert.equal((await channelService.getChannel(w.target.id))!.name, w.target.name);

    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, name: "renamed-public" } });
    assert.equal(card.status, 201, card.text);
    await tamper(card.body.messageId, (action) => ({ ...action, body: { ...action.body, visitorVisible: true } }));
    const tampered = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(tampered.status, 409, tampered.text);
    const after = (await channelService.getChannel(w.target.id))!;
    assert.deepEqual([after.name, after.guestVisible ?? false], [w.target.name, false]);
  } finally {
    reset();
  }
});
