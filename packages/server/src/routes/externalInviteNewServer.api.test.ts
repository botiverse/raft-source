import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { APPSUMO_PLAN_LIMITS, MAX_JOINT_CHANNEL_SERVERS } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { appSumoLicenseBindings, appSumoLicenses, channelConversionJobs, channelExternalInvites, channelHumans, channels, featureFlagRules, featureFlags, jointChannelServers, serverMembers, servers } from "../db/schema";
import { parseAppSumoLicenseKey } from "../services/appSumoContracts";
import { createChannel } from "../services/channelService";
import { startChannelToJointConversion } from "../services/channelConversionService";
import { runChannelConversionWorkerPass } from "../services/channelConversionWorker";
import { connectNewServerWithInvite, ExternalConnectError, NewServerNotConnectedError } from "../services/externalInviteConnectService";
import { createServerAsOwner } from "../services/serverCreateService";
import { __setServerCreateRateLimitForTests } from "../services/serverCreateLimits";
import { createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { login, seedUser, sha256 } from "../test/externalInviteFixture";
import { seedBoundGuest } from "../test/guestFixture";
import { capturePaywallHits, captureRefusalSpans } from "../test/integration/paywallHits";
import { runConversionJobToEnd } from "../test/onlineMoveFixture";

// An external invite's recipient creates a new server and connects it, P2a-5
// (#wg-rbac:#16): created as POST /api/servers creates one, connected as a
// direct connect, the invite ending as new_server; refusals the preflight sees
// and invites the caller cannot use create nothing.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const DAY_MS = 24 * 60 * 60 * 1000;
const RETIRED_CONVERSION_FLAG_KEY = "channel_to_joint_conversion_v0";
const NEUTRAL = { error: "This invite link is not valid" };

type Person = Awaited<ReturnType<typeof seedUser>> & { token: string };

async function person(baseUrl: string, label: string): Promise<Person> {
  const user = await seedUser(`${label}-${randomBytes(4).toString("hex")}`);
  return { ...user, token: await login(baseUrl, user.email) };
}

async function seedHost(baseUrl: string, options: { plan?: "free" | "pro" } = {}) {
  const owner = await person(baseUrl, "ns-host-owner");
  const server = await createServer("New Server Host", `ns-host-${randomBytes(4).toString("hex")}`, owner.id);
  if (options.plan) await getDb().update(servers).set({ plan: options.plan }).where(eq(servers.id, server.id));
  const room = () => createChannel(server.id, `ns-room-${randomBytes(4).toString("hex")}`, undefined, "private", { type: "user", id: owner.id });
  return { owner, server, room };
}

type Host = Awaited<ReturnType<typeof seedHost>>;

async function seedInvite(host: Host, channelId: string, email: string) {
  const token = randomBytes(32).toString("hex");
  const [row] = await getDb().insert(channelExternalInvites).values({
    channelId,
    hostServerId: host.server.id,
    email,
    tokenHash: sha256(token),
    invitedByUserId: host.owner.id,
    expiresAt: new Date(Date.now() + 14 * DAY_MS),
  }).returning({ id: channelExternalInvites.id });
  return { id: row!.id, token };
}

function call(baseUrl: string, as: Person, method: string, path: string, body?: unknown) {
  return fetch(`${baseUrl}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${as.token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const slug = () => `ns-new-${randomBytes(4).toString("hex")}`;
const connectNew = (baseUrl: string, as: Person, token: string, body: unknown = { name: "My New Server", slug: slug() }) =>
  call(baseUrl, as, "POST", `external-invites/${token}/connect-new-server`, body);
const connect = (baseUrl: string, as: Person, token: string, serverId: string) => call(baseUrl, as, "POST", `external-invites/${token}/connect`, { serverId });
const page = async (baseUrl: string, as: Person, token: string) => {
  const response = await call(baseUrl, as, "GET", `external-invites/${token}`);
  assert.equal(response.status, 200);
  return (await response.json() as { options: { newServer: boolean } }).options.newServer;
};

async function expectStatus(response: Response, status: number, code?: string) {
  const body = await response.json() as Record<string, unknown>;
  assert.equal(response.status, status, JSON.stringify(body));
  if (code) assert.equal(body.code, code);
  return body;
}

async function inviteRow(id: string) {
  const [row] = await getDb().select().from(channelExternalInvites).where(eq(channelExternalInvites.id, id));
  return row!;
}

const ownedServers = (userId: string) => getDb().select().from(servers).where(eq(servers.ownerId, userId));

async function projectionOn(hostChannelId: string, serverId: string) {
  const [host] = await getDb().select({ jointChannelId: jointChannelServers.jointChannelId }).from(jointChannelServers)
    .where(eq(jointChannelServers.localChannelId, hostChannelId));
  if (!host) return null;
  const [row] = await getDb().select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, host.jointChannelId), eq(jointChannelServers.serverId, serverId)));
  return row ?? null;
}

async function isChannelMember(channelId: string, userId: string) {
  return (await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, channelId), eq(channelHumans.userId, userId)))).length > 0;
}

async function channelTypeOf(id: string) {
  const [row] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, id));
  return row?.type;
}

async function convertToJoint(host: Host, channelId: string) {
  const job = await startChannelToJointConversion({ serverId: host.server.id, sourceChannelId: channelId, createdByUserId: host.owner.id, mode: "fenced" });
  assert.equal((await runConversionJobToEnd(job.id)).status, "done");
}

/** The new server is an ordinary one the caller owns, created as POST /api/servers creates it. */
async function assertCreatedAsOwner(serverId: string, owner: Person, name: string) {
  const [server] = await getDb().select().from(servers).where(eq(servers.id, serverId));
  assert.deepEqual({ name: server?.name, ownerId: server?.ownerId, plan: server?.plan, kind: server?.kind }, { name, ownerId: owner.id, plan: "free", kind: "normal" });
  const [member] = await getDb().select().from(serverMembers).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, owner.id)));
  assert.equal(member?.role, "owner");
  const defaults = (await getDb().select({ name: channels.name }).from(channels).where(eq(channels.serverId, serverId))).map((row) => row.name);
  assert.ok(defaults.includes("all") && defaults.includes("onboarding-owner"), `default channels: ${defaults.join(", ")}`);
}

test("the person's server-create budget holds here too: 429, no server, the invite still pending", async ({ app }) => {
  __setServerCreateRateLimitForTests(1);
  try {
    const host = await seedHost(app.baseUrl);
    const invitee = await person(app.baseUrl, "ns-budget");
    const room = await host.room();
    await convertToJoint(host, room.id);
    const invite = await seedInvite(host, room.id, invitee.email);
    await expectStatus(await call(app.baseUrl, invitee, "POST", "servers", { name: "First", slug: slug() }), 200);

    const refused = await connectNew(app.baseUrl, invitee, invite.token);
    assert.ok(Number(refused.headers.get("retry-after")) > 0);
    await expectStatus(refused, 429, "server_create_rate_limited");
    assert.equal((await ownedServers(invitee.id)).length, 1);
    assert.equal((await inviteRow(invite.id)).status, "pending");
  } finally {
    __setServerCreateRateLimitForTests(null);
  }
});

test("a joint channel: 200 connected, the new server is the caller's, they are in its projection, the invite ends as new_server", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-joint");
  const room = await host.room();
  await convertToJoint(host, room.id);
  const invite = await seedInvite(host, room.id, invitee.email);
  assert.equal(await page(app.baseUrl, invitee, invite.token), true);

  const body = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token, { name: "Joint Newco", slug: slug() }), 200) as { state: string; serverId: string; channelId: string };
  assert.equal(body.state, "connected");
  await assertCreatedAsOwner(body.serverId, invitee, "Joint Newco");
  const projection = await projectionOn(room.id, body.serverId);
  assert.equal(projection?.status, "active");
  assert.equal(projection?.localChannelId, body.channelId);
  assert.equal(await isChannelMember(body.channelId, invitee.id), true);
  const row = await inviteRow(invite.id);
  assert.deepEqual(
    { status: row.status, outcome: row.outcome, acceptedUserId: row.acceptedUserId, acceptedServerId: row.acceptedServerId },
    { status: "accepted", outcome: "new_server", acceptedUserId: invitee.id, acceptedServerId: body.serverId },
  );
  // Used: the link is the neutral 404 now, and nothing more is created.
  assert.deepEqual(await (await connectNew(app.baseUrl, invitee, invite.token)).json(), NEUTRAL);
  assert.equal((await ownedServers(invitee.id)).length, 1);
});

test("a private channel: 202 connecting with the new server's id; the worker converts and connects it, the invite ends as new_server", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-private");
  const room = await host.room();
  const invite = await seedInvite(host, room.id, invitee.email);

  const body = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token, { name: "Private Newco", slug: slug() }), 202) as { state: string; serverId: string };
  assert.equal(body.state, "connecting");
  await assertCreatedAsOwner(body.serverId, invitee, "Private Newco");
  const reserved = await inviteRow(invite.id);
  assert.deepEqual(
    { status: reserved.status, server: reserved.connectServerId, joiner: reserved.connectJoinerUserId, authorizer: reserved.connectAuthorizerUserId, outcome: reserved.connectOutcome },
    { status: "connecting", server: body.serverId, joiner: invitee.id, authorizer: invitee.id, outcome: "new_server" },
  );

  for (let pass = 0; pass < 30 && (await inviteRow(invite.id)).status === "connecting"; pass += 1) {
    await runChannelConversionWorkerPass();
  }
  const row = await inviteRow(invite.id);
  assert.deepEqual(
    { status: row.status, outcome: row.outcome, acceptedUserId: row.acceptedUserId, acceptedServerId: row.acceptedServerId },
    { status: "accepted", outcome: "new_server", acceptedUserId: invitee.id, acceptedServerId: body.serverId },
  );
  const projection = await projectionOn(room.id, body.serverId);
  assert.equal(projection?.status, "active");
  assert.equal(await isChannelMember(projection!.localChannelId, invitee.id), true);

  // An existing server connected through /connect on the same path still ends as server.
  const other = await person(app.baseUrl, "ns-private-existing");
  const existing = await createServer("Existing", slug(), other.id);
  const otherHost = await seedHost(app.baseUrl);
  const second = await seedInvite(otherHost, (await otherHost.room()).id, other.email);
  await expectStatus(await connect(app.baseUrl, other, second.token, existing.id), 202);
  assert.equal((await inviteRow(second.id)).connectOutcome, "server");
  for (let pass = 0; pass < 30 && (await inviteRow(second.id)).status === "connecting"; pass += 1) {
    await runChannelConversionWorkerPass();
  }
  assert.deepEqual({ status: (await inviteRow(second.id)).status, outcome: (await inviteRow(second.id)).outcome }, { status: "accepted", outcome: "server" });
});

test("refusals the preflight sees create no server, and the invite stays pending", async ({ app }) => {
  // Paid: the free plan is its own case below.
  const host = await seedHost(app.baseUrl, { plan: "pro" });
  const refused = async (label: string, as: Person, token: string, status: number, expected: string | typeof NEUTRAL) => {
    const response = await connectNew(app.baseUrl, as, token);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(response.status, status, `${label}: ${JSON.stringify(body)}`);
    if (typeof expected === "string") assert.equal(body.code, expected, label);
    else assert.deepEqual(body, expected, label);
    assert.equal((await ownedServers(as.id)).length, 0, `${label}: no server created`);
  };

  const invitee = await person(app.baseUrl, "ns-refused");

  // A Guest bound to the channel no longer keeps a new server out (P3: the
  // Guest is carried into the joint).
  const withGuest = await host.room();
  await seedBoundGuest({ serverId: host.server.id, userId: (await seedUser(`ns-bound-${randomBytes(4).toString("hex")}`)).id, channelId: withGuest.id });
  const guestInvite = await seedInvite(host, withGuest.id, invitee.email);
  assert.equal(await page(app.baseUrl, invitee, guestInvite.token), true);

  // Another invite of the channel connecting.
  const busy = await host.room();
  const connector = await person(app.baseUrl, "ns-connector");
  const connectorServer = await createServer("Connector", slug(), connector.id);
  const busyInvite = await seedInvite(host, busy.id, invitee.email);
  assert.equal(await page(app.baseUrl, invitee, busyInvite.token), true);
  await expectStatus(await connect(app.baseUrl, connector, (await seedInvite(host, busy.id, connector.email)).token, connectorServer.id), 202);
  assert.equal(await page(app.baseUrl, invitee, busyInvite.token), false);
  await refused("connect_in_progress", invitee, busyInvite.token, 409, "connect_in_progress");
  assert.equal((await inviteRow(busyInvite.id)).status, "pending");

  // The same channel once its conversion committed: no job under way, the other connection still is.
  const [connecting] = await getDb().select().from(channelExternalInvites)
    .where(and(eq(channelExternalInvites.channelId, busy.id), eq(channelExternalInvites.status, "connecting")));
  assert.equal((await runConversionJobToEnd(connecting!.connectConversionJobId!)).status, "done");
  assert.equal((await inviteRow(connecting!.id)).connectPhase, "connection");
  await refused("connect_in_progress (connection step)", invitee, busyInvite.token, 409, "connect_in_progress");

  // An admin's conversion of the channel under way, no invite connecting.
  const converting = await host.room();
  await startChannelToJointConversion({ serverId: host.server.id, sourceChannelId: converting.id, createdByUserId: host.owner.id, mode: "fenced" });
  await refused("conversion under way", invitee, (await seedInvite(host, converting.id, invitee.email)).token, 409, "connect_in_progress");

  // An archived channel.
  const archived = await host.room();
  const archivedInvite = await seedInvite(host, archived.id, invitee.email);
  await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, archived.id));
  await refused("channel_archived", invitee, archivedInvite.token, 409, "channel_archived");

  // Invites the caller cannot use: one neutral 404.
  const stranger = await person(app.baseUrl, "ns-stranger");
  const elsewhere = await seedInvite(host, (await host.room()).id, invitee.email);
  await refused("another address", stranger, elsewhere.token, 404, NEUTRAL);
  await refused("unknown token", invitee, randomBytes(32).toString("hex"), 404, NEUTRAL);
});

test("a private channel with no conversion flag: the conversion starts (#wg-rbac:#50)", async ({ app }) => {
  // The retired channel_to_joint_conversion_v0 row absent altogether, as after
  // its prod deletion: the invite converts the channel.
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, RETIRED_CONVERSION_FLAG_KEY));
  await getDb().delete(featureFlags).where(eq(featureFlags.key, RETIRED_CONVERSION_FLAG_KEY));
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-no-conversion-flag");
  const room = await host.room();
  const invite = await seedInvite(host, room.id, invitee.email);
  const body = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 202) as { state: string; serverId: string };
  assert.equal(body.state, "connecting");
  assert.equal((await inviteRow(invite.id)).status, "connecting");
  const jobs = await getDb().select({ status: channelConversionJobs.status }).from(channelConversionJobs)
    .where(eq(channelConversionJobs.sourceChannelId, room.id));
  assert.equal(jobs.length, 1, "the reservation started the channel's conversion");
});

/** A joint channel of `host` with one other server (owned by a new person) connected through an external invite. */
async function jointWithOneParticipant(baseUrl: string, host: Host) {
  const room = await host.room();
  await convertToJoint(host, room.id);
  const first = await person(baseUrl, "ns-first-participant");
  const firstServer = await createServer("First Participant", slug(), first.id);
  await expectStatus(await connect(baseUrl, first, (await seedInvite(host, room.id, first.email)).token, firstServer.id), 200);
  return room;
}

test("no per-joint free-server cap when the joint's host has external channels on: a third free server is created and connected", async ({ app }) => {
  // #12580: external channels on for the joint's host replaces the 2-free-server
  // cap; a new free server is in no other external channel, so it connects.
  const host = await seedHost(app.baseUrl);
  const room = await jointWithOneParticipant(app.baseUrl, host);
  const invitee = await person(app.baseUrl, "ns-free-cap");
  const invite = await seedInvite(host, room.id, invitee.email);
  const body = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 200) as { state: string; serverId: string };
  assert.equal(body.state, "connected");
  assert.equal((await projectionOn(room.id, body.serverId))?.status, "active");
  assert.equal((await inviteRow(invite.id)).status, "accepted");
});

test("a joint already at its total server cap: joint_server_limit before creating", async ({ app }) => {
  const host = await seedHost(app.baseUrl, { plan: "pro" });
  const room = await host.room();
  await convertToJoint(host, room.id);
  const [hostProjection] = await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, room.id));
  // Paid participants up to the cap, the host included (the free-server cap stays out of it).
  for (let n = 1; n < MAX_JOINT_CHANNEL_SERVERS; n += 1) {
    const [server] = await getDb().insert(servers).values({ name: `Cap ${n}`, slug: slug(), ownerId: host.owner.id, plan: "pro" }).returning();
    const [local] = await getDb().insert(channels).values({ serverId: server!.id, name: room.name, type: "private" }).returning();
    await getDb().insert(jointChannelServers).values({ jointChannelId: hostProjection!.jointChannelId, serverId: server!.id, localChannelId: local!.id });
  }
  const invitee = await person(app.baseUrl, "ns-total-cap");
  const invite = await seedInvite(host, room.id, invitee.email);
  const refused = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 409, "joint_server_limit");
  assert.deepEqual({ side: refused.limitSide, server: refused.limitServerId }, { side: "host", server: host.server.id });
  assert.equal((await ownedServers(invitee.id)).length, 0);
  assert.equal((await inviteRow(invite.id)).status, "pending");
});

test("an AppSumo host at its hosted-joint limit, on a joint no other server has joined: joint_channel_plan_limit_reached before creating", async ({ app }) => {
  // AppSumo reads as paid for the external-channel rule, so only the joint
  // accept's hosting-slot check (the first other server) refuses here.
  const host = await seedHost(app.baseUrl);
  const key = parseAppSumoLicenseKey(randomUUID())!;
  await getDb().insert(appSumoLicenses).values({ productId: "fixture", licenseKey: key, tier: 1, status: "active", verifiedAt: new Date() });
  await getDb().insert(appSumoLicenseBindings).values({ serverId: host.server.id, productId: "fixture", originalLicenseKey: key, currentLicenseKey: key, boundByUserId: host.owner.id });
  const rooms = [await host.room(), await host.room(), await host.room()];
  for (const room of rooms) await convertToJoint(host, room.id);
  for (const room of rooms.slice(0, APPSUMO_PLAN_LIMITS[1].maxHostedJointChannels)) {
    const other = await person(app.baseUrl, "ns-appsumo-other");
    const otherServer = await createServer("Other", slug(), other.id);
    await expectStatus(await connect(app.baseUrl, other, (await seedInvite(host, room.id, other.email)).token, otherServer.id), 200);
  }
  const invitee = await person(app.baseUrl, "ns-appsumo");
  const invite = await seedInvite(host, rooms[2]!.id, invitee.email);
  const refused = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 409, "joint_channel_plan_limit_reached");
  assert.deepEqual({ side: refused.limitSide, server: refused.limitServerId }, { side: "host", server: host.server.id });
  assert.equal((await ownedServers(invitee.id)).length, 0);
  assert.equal((await inviteRow(invite.id)).status, "pending");
});

test("an unexpected error after creating (the privacy revalidation times out): the 500 names the server too (Cody)", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-after-500");
  const room = await host.room();
  const invite = await seedInvite(host, room.id, invitee.email);
  const previous: unknown = app.app.get("slackBridgePrivacyRevalidator");
  app.app.set("slackBridgePrivacyRevalidator", async () => { throw new Error("injected privacy transport timeout"); });
  try {
    const failed = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token, { name: "Timeout Newco", slug: slug() }), 500);
    const [kept] = await ownedServers(invitee.id);
    assert.ok(kept);
    assert.equal(failed.serverId, kept.id);
    assert.equal(failed.error, "Failed to create and connect a server");
    assert.equal(JSON.stringify(failed).includes("injected"), false, "no internal error detail");
    assert.equal((await inviteRow(invite.id)).status, "pending");
    assert.equal(await channelTypeOf(room.id), "private");
  } finally {
    app.app.set("slackBridgePrivacyRevalidator", previous);
  }
});

test("a free host already in an external channel: refused before creating", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const external = await host.room();
  await seedBoundGuest({ serverId: host.server.id, userId: (await seedUser(`ns-free-guest-${randomBytes(4).toString("hex")}`)).id, channelId: external.id });
  const invitee = await person(app.baseUrl, "ns-free");
  const room = await host.room();
  await convertToJoint(host, room.id);
  const invite = await seedInvite(host, room.id, invitee.email);
  const refused = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 409, "free_external_limit");
  assert.deepEqual({ side: refused.limitSide, server: refused.limitServerId }, { side: "host", server: host.server.id });
  assert.equal((await ownedServers(invitee.id)).length, 0);
  assert.equal((await inviteRow(invite.id)).status, "pending");
});

test("server-create validation answers as POST /api/servers and creates nothing", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-validation");
  const room = await host.room();
  await convertToJoint(host, room.id);
  const invite = await seedInvite(host, room.id, invitee.email);
  const taken = await createServer("Taken", slug(), (await seedUser(`ns-taken-${randomBytes(4).toString("hex")}`)).id);
  // A deleted server keeps its slug (servers_slug_unique covers every row):
  // the same 409, not a 500 from the insert (#triage:#452).
  const deleted = await createServer("Deleted", slug(), (await seedUser(`ns-deleted-${randomBytes(4).toString("hex")}`)).id);
  await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, deleted.id));

  const cases: Array<[string, unknown, number]> = [
    ["empty name", { name: "", slug: slug() }, 400],
    ["no slug", { name: "Newco" }, 400],
    ["bad slug", { name: "Newco", slug: "9-Bad Slug" }, 400],
    ["slug taken", { name: "Newco", slug: taken.slug }, 409],
    ["slug held by a deleted server", { name: "Newco", slug: deleted.slug }, 409],
  ];
  for (const [label, body, status] of cases) {
    const viaInvite = await connectNew(app.baseUrl, invitee, invite.token, body);
    const viaServers = await call(app.baseUrl, invitee, "POST", "servers", body);
    assert.equal(viaInvite.status, status, label);
    assert.deepEqual(await viaInvite.json(), await viaServers.json(), `${label}: the same answer as POST /api/servers`);
    assert.equal(viaServers.status, status, label);
  }
  assert.equal((await ownedServers(invitee.id)).length, 0);
  assert.equal((await inviteRow(invite.id)).status, "pending");
  // POST /api/servers itself still creates (the create both share).
  const created = await expectStatus(await call(app.baseUrl, invitee, "POST", "servers", { name: "Plain", slug: slug() }), 200) as { id: string };
  await assertCreatedAsOwner(created.id, invitee, "Plain");
});

test("options.newServer: only on a pending invite whose channel nothing is connecting to and no Guest is bound to", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-options");
  const room = await host.room();
  const invite = await seedInvite(host, room.id, invitee.email);
  assert.equal(await page(app.baseUrl, invitee, invite.token), true);
  await getDb().update(channelExternalInvites).set({ status: "awaiting_approval" }).where(eq(channelExternalInvites.id, invite.id));
  assert.equal(await page(app.baseUrl, invitee, invite.token), false);
  await getDb().update(channelExternalInvites).set({ status: "pending" }).where(eq(channelExternalInvites.id, invite.id));
  // Also the invitee's own connection under way.
  const own = await createServer("Own", slug(), invitee.id);
  await expectStatus(await connect(app.baseUrl, invitee, invite.token, own.id), 202);
  assert.equal(await page(app.baseUrl, invitee, invite.token), false);
});

test("a refusal after creating (a race the preflight cannot see): the caller keeps the new server, named in the error", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  const invitee = await person(app.baseUrl, "ns-race");
  const room = await host.room();
  await convertToJoint(host, room.id);
  const invite = await seedInvite(host, room.id, invitee.email);
  const name = "Race Newco";

  const err = await connectNewServerWithInvite(invite.token, invitee.id, async () => {
    const server = await createServerAsOwner({ name, slug: slug() }, invitee.id);
    // The channel is archived right after the preflight and the creation.
    await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, room.id));
    return server;
  }).then(() => null, (error: unknown) => error);
  assert.ok(err instanceof NewServerNotConnectedError, String(err));
  assert.ok(err.cause instanceof ExternalConnectError && err.cause.code === "channel_archived", String(err.cause));
  await assertCreatedAsOwner(err.serverId, invitee, name);
  assert.equal(await projectionOn(room.id, err.serverId), null);
  assert.equal((await inviteRow(invite.id)).status, "pending");
});

test("a host at its hosting limit, a private channel: connect-new-server is refused before creating, with a neutral sentence (no plan, no limit, no other channel; #wg-rbac:#61)", async ({ app }) => {
  const NEUTRAL_LIMIT = "This channel's server can't share another channel with people outside it right now. Ask the person who invited you.";
  const fill = async (host: Host, roomId: string) => {
    await convertToJoint(host, roomId);
    const other = await person(app.baseUrl, "ns-neutral-other");
    const otherServer = await createServer("Other", slug(), other.id);
    await expectStatus(await connect(app.baseUrl, other, (await seedInvite(host, roomId, other.email)).token, otherServer.id), 200);
  };
  const refusedOn = async (host: Host, code: string, usedNames: string[]) => {
    const room = await host.room();
    const invitee = await person(app.baseUrl, "ns-neutral");
    const invite = await seedInvite(host, room.id, invitee.email);
    const refused = await expectStatus(await connectNew(app.baseUrl, invitee, invite.token), 409, code);
    assert.equal(refused.error, NEUTRAL_LIMIT);
    for (const name of usedNames) assert.equal(JSON.stringify(refused).includes(name), false, JSON.stringify(refused));
    assert.deepEqual({ side: refused.limitSide, server: refused.limitServerId }, { side: "host", server: host.server.id });
    assert.equal((await ownedServers(invitee.id)).length, 0, "nothing created");
    assert.equal((await inviteRow(invite.id)).status, "pending");
  };

  // A free host: its one slot used, which is also its one external channel (the external rule refuses first).
  const free = await seedHost(app.baseUrl, { plan: "free" });
  const used = await free.room();
  await fill(free, used.id);
  await refusedOn(free, "free_external_limit", [used.name]);

  // An AppSumo host: its tier's slots used. The sentence does not tell the limit either.
  const appsumo = await seedHost(app.baseUrl);
  const key = parseAppSumoLicenseKey(randomUUID())!;
  await getDb().insert(appSumoLicenses).values({ productId: "fixture", licenseKey: key, tier: 1, status: "active", verifiedAt: new Date() });
  await getDb().insert(appSumoLicenseBindings).values({ serverId: appsumo.server.id, productId: "fixture", originalLicenseKey: key, currentLicenseKey: key, boundByUserId: appsumo.owner.id });
  const names: string[] = [];
  for (let n = 0; n < APPSUMO_PLAN_LIMITS[1].maxHostedJointChannels; n += 1) {
    const room = await appsumo.room();
    names.push(room.name);
    await fill(appsumo, room.id);
  }
  await refusedOn(appsumo, "joint_channel_plan_limit_reached", names);
});
