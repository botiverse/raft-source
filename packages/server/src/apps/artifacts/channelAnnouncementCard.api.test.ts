// channel:update's pinned Artifact (the channel's announcement), on the production request-card list over the real
// PATCH /api/channels/:id, run as the person. Lives beside the Artifacts app because it seeds Artifacts (core tests
// do not import the app); the rest of channel:update: routes/preparedRequestCards.channelUpdate.api.test.ts.
//
// Pins: an Artifact homed in the channel, by id or by its link, is prepared with its title on the card and pinned on
// confirm; null unpins it (the card says so), and unpinning a channel with nothing pinned is refused; an Artifact
// homed in another channel and text that isn't an id or link are refused at prepare.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY, asServerId } from "@botiverse/raft-shared";
import { getDb } from "../../db/index";
import { featureFlagRules } from "../../db/schema";
import * as channelService from "../../services/channelService";
import { setDelegableCardRegistryForTest } from "../../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../../services/delegableCardRoutes";
import { CHANNEL_ANNOUNCEMENT_TEXT, DELEGABLE_SUMMARY_TEMPLATES } from "../../services/delegableSummaryTemplates";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "../../services/featureFlagService";
import { __answerFlagForTests } from "../../services/deploymentAnsweredFlags";
import { createApiTest } from "../../test/integration/apiTest";
import { decide, prepare, reset, stored, world } from "../../test/preparedRequestFixture";
import { __setArtifactR2StoreForTests } from "./blobStore";
import { artifactItems, artifactVersions } from "./schema";

const test = createApiTest();

/** A published Artifact (one version, current) by `authorAgentId`, homed in `homeChannelId`. */
async function artifact(serverId: string, authorAgentId: string, homeChannelId: string, title: string) {
  const db = getDb();
  const id = `pt_${randomUUID()}`;
  await db.insert(artifactItems).values({
    id, serverId: asServerId(serverId), urlKey: id, title, homeKind: "conversation", homeChannelId, originalHomeChannelId: homeChannelId, createdByType: "agent", createdById: authorAgentId,
  });
  const versionId = `v_${randomUUID()}`;
  await db.insert(artifactVersions).values({
    id: versionId, itemId: id, number: 1, entry: "index.html", fileCount: 1, sizeBytes: 10, publishDigest: "digest", status: "published", publisherType: "agent", publisherId: authorAgentId, position: 1,
  });
  await db.update(artifactItems).set({ currentVersionId: versionId, lastPosition: 1 }).where(eq(artifactItems.id, id));
  return id;
}

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  await getDb().insert(featureFlagRules).values({ flagKey: CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [w.server.id] });
  __setArtifactR2StoreForTests({ read: async () => null, presign: async () => null, put: async () => {}, delete: async () => {} });
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

test("channel:update pins an Artifact homed in the channel (by id or link), the card naming it by its title; null unpins it", async ({ app }) => {
  const w = await setup(app);
  try {
    const rules = await artifact(w.server.id, w.agent.id, w.target.id, "Ops rules");
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: rules } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.operation, action.body], ["PATCH /api/channels/:id", "channel:update", { announcement: rules }]);
    assert.deepEqual(action.summaryModel.announcement, { kind: "text", text: "Ops rules" });
    assert.deepEqual(action.summaryModel.name, { kind: "text", text: w.target.name });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId, rules);

    // Another one by its link replaces it.
    const roundup = await artifact(w.server.id, w.agent.id, w.target.id, "Link round-up");
    const replace = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: `https://app.raft.build/artifacts/${roundup}` } });
    assert.equal(replace.status, 201, replace.text);
    assert.deepEqual((await stored(replace.body.messageId)).action.summaryModel.announcement, { kind: "text", text: "Link round-up" });
    assert.equal((await decide(app.baseUrl, w, "owner", replace.body.messageId, "confirm")).status, 200);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId, roundup);

    const unpin = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: null } });
    assert.equal(unpin.status, 201, unpin.text);
    const unpinned = (await stored(unpin.body.messageId)).action;
    assert.deepEqual([unpinned.body, unpinned.summaryModel.announcement], [{ announcement: null }, { kind: "text", text: CHANNEL_ANNOUNCEMENT_TEXT.unpinned }]);
    assert.equal((await decide(app.baseUrl, w, "owner", unpin.body.messageId, "confirm")).status, 200);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId ?? null, null);

    const nothing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: null } });
    assert.deepEqual([nothing.status, nothing.body.code], [400, "nothing_to_change"], nothing.text);
  } finally {
    reset();
  }
});

test("channel:update refuses an Artifact homed in another channel, and text that isn't an Artifact's id or link", async ({ app }) => {
  const w = await setup(app);
  try {
    const elsewhere = await artifact(w.server.id, w.agent.id, w.channel.id, "Elsewhere");
    const other = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: elsewhere } });
    assert.deepEqual([other.status, other.body.code], [400, "channel_announcement_not_in_channel"], other.text);
    const title = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: "Ops rules" } });
    assert.deepEqual([title.status, title.body.code], [400, "channel_announcement_invalid"], title.text);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId ?? null, null);
  } finally {
    reset();
  }
});

test("channel:update: the Artifact retitled before confirm asks again; with channel announcements off the card is refused at prepare", async ({ app }) => {
  const w = await setup(app);
  try {
    const rules = await artifact(w.server.id, w.agent.id, w.target.id, "Ops rules");
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: rules } });
    assert.equal(res.status, 201, res.text);
    await getDb().update(artifactItems).set({ title: "Ops rules v2" }).where(eq(artifactItems.id, rules));
    const changed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(changed.status, 409, changed.text);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId ?? null, null, "nothing pinned");

    await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY));
    const off = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "channel:update", args: { channel: `#${w.target.name}`, announcement: rules } });
    assert.deepEqual([off.status, off.body.code], [403, "channel_announcement_disabled"], off.text);
    assert.equal((await channelService.getChannel(w.target.id))!.announcementArtifactId ?? null, null);
  } finally {
    reset();
  }
});
