// Realtime `notification:badge` (badge single source of truth contract §6,
// #proj-notification:#9): the person's own full snapshot, to `user:<id>`
// only, after a change of theirs: a read, and a server moving to push mode
// `none` (that server leaves the snapshot).
import assert from "node:assert/strict";
import { createApiTest } from "../test/integration/apiTest";
import { __resetNotificationBadgesForTests, __setNotificationBadgeLoaderForTests } from "../services/notifications/badge";
import { flushPendingBadgeSnapshotsForTests } from "../services/notifications/badgeEvents";
import { installFakeIo } from "./channels.api.fixtures";

const test = createApiTest();

type Snapshot = { computedAt: number; total: number; byServer: Array<{ serverId: string; count: number; readSeq: number }> };

afterEach(() => {
  __resetNotificationBadgesForTests();
});

test("a read sends the reader, and only the reader, a new full snapshot", async ({ seed, app, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  await seed.message({ channel, author: peer, content: "news" });
  __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, { count: 0, readSeq: 5 }])));
  const events = installFakeIo(app.app);
  const res = await http.as(owner, server).request(`/api/channels/${channel.id}/read-all`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 200, await res.clone().text());
  await flushPendingBadgeSnapshotsForTests();
  const badgeEvents = events.filter((event) => event.event === "notification:badge");
  assert.deepEqual(badgeEvents.map((event) => event.room), [`user:${owner.id}`]);
  const body = badgeEvents[0]!.payload as Snapshot;
  assert.deepEqual(body.byServer.find((term) => term.serverId === server.id), { serverId: server.id, count: 0, readSeq: 5 });
  assert.deepEqual(Object.keys(body).sort(), ["byServer", "computedAt", "total"]);
});

test("a server moved to push mode none leaves the next snapshot; moved back, it returns", async ({ seed, app, http }) => {
  const owner = await seed.human();
  const kept = await seed.server({ owner });
  const silenced = await seed.server({ owner });
  __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, { count: 2, readSeq: 0 }])));
  const events = installFakeIo(app.app);
  const patch = (serverPushMode: string) => http.as(owner, silenced).request(`/api/servers/${silenced.id}/notification-settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serverPushMode }),
  });
  assert.equal((await patch("none")).status, 200);
  await flushPendingBadgeSnapshotsForTests();
  const muted = events.filter((event) => event.event === "notification:badge").at(-1)?.payload as Snapshot;
  assert.ok(muted, "a snapshot went out");
  assert.equal(muted.byServer.some((term) => term.serverId === silenced.id), false);
  assert.equal(muted.byServer.some((term) => term.serverId === kept.id), true);
  assert.equal((await patch("all")).status, 200);
  await flushPendingBadgeSnapshotsForTests();
  const back = events.filter((event) => event.event === "notification:badge").at(-1)?.payload as Snapshot;
  assert.equal(back.byServer.some((term) => term.serverId === silenced.id), true);
  assert.ok(back.computedAt >= muted.computedAt);
});
