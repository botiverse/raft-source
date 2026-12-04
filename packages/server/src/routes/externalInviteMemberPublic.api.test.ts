import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelConversionJobs, channelExternalInvites, channelServerConnectRequests, channels, serverMembers, servers } from "../db/schema";
import { addHuman, createChannel } from "../services/channelService";
import { createServer } from "../services/serverService";
import { EXTERNAL_INVITE_DAILY_CAP } from "../services/externalInviteService";
import { approveServerConnectRequest, connectServerWithInvite } from "../services/externalInviteConnectService";
import { createApiTest } from "../test/integration/apiTest";
import { captureEmails, login, seedUser, seedWorld, sha256, tokenOf } from "../test/externalInviteFixture";

// Members' invites (sent_to_host_member) on a public channel: a send of only
// those leaves it public and takes no part of the daily cap; connecting a
// server with one makes the channel private, which only an owner or admin of
// the host in the channel may do, and only when they confirm (makePrivate).
const test = createApiTest();

type World = Awaited<ReturnType<typeof seedWorld>>;

async function typeOf(channelId: string) {
  return (await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, channelId)))[0]!.type;
}

/** A public channel of a paid host (its free plan's one external channel is seedWorld's room) with the admin and the member in it. */
async function publicRoom(world: World) {
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, world.server.id));
  const room = await createChannel(world.server.id, `ext-mpub-${world.tag}`, undefined, "channel", { type: "user", id: world.owner.id });
  await addHuman(room.id, world.admin.id);
  await addHuman(room.id, world.member.id);
  return room;
}

/** The owner sends members already in `channelId` their invite ("Invite to connect"); each one's token by address. */
async function inviteMembers(world: World, channelId: string, emails: string[]): Promise<Map<string, string>> {
  const mail = captureEmails();
  try {
    const response = await world.call("owner", "POST", `${channelId}/external-invites`, { emails, connectInviteMemberEmails: emails });
    assert.equal(response.status, 200, await response.clone().text());
    return new Map(mail.deliveries.map((delivery) => [String(delivery.to), tokenOf(delivery)] as const));
  } finally {
    mail.stop();
  }
}

async function post(baseUrl: string, email: string, path: string, body: unknown) {
  const mail = captureEmails();
  try {
    return await fetch(`${baseUrl}/api/external-invites/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await login(baseUrl, email)}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } finally {
    mail.stop();
  }
}

async function page(baseUrl: string, email: string, token: string) {
  const response = await fetch(`${baseUrl}/api/external-invites/${token}`, { headers: { Authorization: `Bearer ${await login(baseUrl, email)}` } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { publicChannel?: { canMakePrivate: boolean }; options: { guest: boolean; connect: { servers: Array<{ id: string }> }; newServer: boolean } };
}

async function expectRefusal(response: Response, status: number, code: string) {
  const body = (await response.json()) as { code?: string; error?: string };
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.code, code);
  return body;
}

async function inviteOf(token: string) {
  const [row] = await getDb().select().from(channelExternalInvites).where(eq(channelExternalInvites.tokenHash, sha256(token)));
  return row!;
}

test("a member's invite on a public channel: the page says it is public and whether they may make it private; private and joint channels say nothing", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const room = await publicRoom(world);
  const tokens = await inviteMembers(world, room.id, [world.member.email, world.admin.email]);
  assert.equal(await typeOf(room.id), "channel", "members' invites leave it public");

  const asMember = await page(app.baseUrl, world.member.email, tokens.get(world.member.email)!);
  assert.deepEqual(asMember.publicChannel, { canMakePrivate: false });
  assert.equal(asMember.options.guest, false);
  const asAdmin = await page(app.baseUrl, world.admin.email, tokens.get(world.admin.email)!);
  assert.deepEqual(asAdmin.publicChannel, { canMakePrivate: true });

  const privateTokens = await inviteMembers(world, world.room.id, [world.member.email]);
  assert.equal((await page(app.baseUrl, world.member.email, privateTokens.get(world.member.email)!)).publicChannel, undefined);
});

test("a member who is not an owner or admin of the host is refused every connect on a public channel (channel_public_admin_required), nothing written, it stays public", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const room = await publicRoom(world);
  const own = await createServer("Member's own", `ext-mpub-own-${world.tag}`, world.member.id);
  const token = (await inviteMembers(world, room.id, [world.member.email])).get(world.member.email)!;

  const single = await expectRefusal(await post(app.baseUrl, world.member.email, `${token}/connect`, { serverId: own.id, makePrivate: true }), 403, "channel_public_admin_required");
  assert.equal(single.error, `#${room.name} is public: ask an admin to make it private first.`);
  await expectRefusal(await post(app.baseUrl, world.member.email, `${token}/connect-servers`, { servers: [own.id], makePrivate: true }), 403, "channel_public_admin_required");
  const before = await getDb().select({ id: servers.id }).from(servers).innerJoin(serverMembers, eq(serverMembers.serverId, servers.id)).where(eq(serverMembers.userId, world.member.id));
  const created = await post(app.baseUrl, world.member.email, `${token}/connect-new-server`, { name: "New one", slug: `ext-mpub-new-${randomBytes(4).toString("hex")}`, makePrivate: true });
  const body = await expectRefusal(created, 403, "channel_public_admin_required");
  assert.equal((body as { serverId?: string }).serverId, undefined, "no server created");
  const after = await getDb().select({ id: servers.id }).from(servers).innerJoin(serverMembers, eq(serverMembers.serverId, servers.id)).where(eq(serverMembers.userId, world.member.id));
  assert.equal(after.length, before.length);

  assert.equal(await typeOf(room.id), "channel");
  const row = await inviteOf(token);
  assert.deepEqual({ status: row.status, sourceState: row.sourceState }, { status: "pending", sourceState: null }, "nothing written");
});

test("an owner or admin of the host connecting with a member's invite on a public channel must confirm (channel_public_confirm_required); with makePrivate the reservation makes it private", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const room = await publicRoom(world);
  const own = await createServer("Admin's own", `ext-mpub-aown-${world.tag}`, world.admin.id);
  const token = (await inviteMembers(world, room.id, [world.admin.email])).get(world.admin.email)!;

  const unconfirmed = await expectRefusal(await post(app.baseUrl, world.admin.email, `${token}/connect`, { serverId: own.id }), 409, "channel_public_confirm_required");
  assert.match(unconfirmed.error!, /is public: connecting a server makes it private/);
  await expectRefusal(await post(app.baseUrl, world.admin.email, `${token}/connect`, { serverId: own.id, makePrivate: "yes" }), 409, "channel_public_confirm_required");
  await expectRefusal(await post(app.baseUrl, world.admin.email, `${token}/connect-servers`, { servers: [own.id] }), 409, "channel_public_confirm_required");
  await expectRefusal(await post(app.baseUrl, world.admin.email, `${token}/connect-new-server`, { name: "Unconfirmed", slug: `ext-mpub-unc-${randomBytes(4).toString("hex")}` }), 409, "channel_public_confirm_required");
  assert.equal(await typeOf(room.id), "channel", "refused: still public");
  assert.equal((await inviteOf(token)).status, "pending");

  const confirmed = await post(app.baseUrl, world.admin.email, `${token}/connect`, { serverId: own.id, makePrivate: true });
  assert.equal(confirmed.status, 202, await confirmed.clone().text());
  assert.equal(await typeOf(room.id), "private", "made private by the reservation");
  const row = await inviteOf(token);
  assert.deepEqual({ status: row.status, server: row.connectServerId }, { status: "connecting", server: own.id });
});

test("an admin of the host on a public channel: a server that would need an approval is refused (an approval never makes it private), as is the approval request", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const room = await publicRoom(world);
  const elsewhereOwner = await seedUser(`ext-mpub-eo-${world.tag}`);
  const elsewhere = await createServer("Elsewhere", `ext-mpub-else-${world.tag}`, elsewhereOwner.id);
  await getDb().insert(serverMembers).values({ serverId: elsewhere.id, userId: world.admin.id, role: "member" });
  const token = (await inviteMembers(world, room.id, [world.admin.email])).get(world.admin.email)!;

  const multi = await post(app.baseUrl, world.admin.email, `${token}/connect-servers`, { servers: [{ serverId: elsewhere.id, approverUserId: elsewhereOwner.id }], makePrivate: true });
  assert.equal(multi.status, 200, await multi.clone().text());
  const [outcome] = ((await multi.json()) as { servers: Array<{ state: string; code?: string }> }).servers;
  assert.deepEqual({ state: outcome!.state, code: outcome!.code }, { state: "refused", code: "channel_public_admin_required" });
  await expectRefusal(await post(app.baseUrl, world.admin.email, `${token}/request-approval`, { serverId: elsewhere.id, approverUserId: elsewhereOwner.id }), 403, "channel_public_admin_required");
  assert.deepEqual(await getDb().select().from(channelServerConnectRequests).where(eq(channelServerConnectRequests.channelId, room.id)), []);
  assert.equal(await typeOf(room.id), "channel");
});

test("members' invites take no part of the daily cap: a send of members at a full cap still adds and emails them; an outsider is refused", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  // The cap's worth of outsiders' invites today, as rows.
  await getDb().insert(channelExternalInvites).values(Array.from({ length: EXTERNAL_INVITE_DAILY_CAP }, (_, index) => ({
    channelId: world.room.id,
    hostServerId: world.server.id,
    email: `cap-${index}-${world.tag}@example.com`,
    tokenHash: sha256(randomBytes(32).toString("hex")),
    invitedByUserId: world.owner.id,
    expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    origin: "external_invite" as const,
  })));
  const members = [];
  for (let index = 0; index < 5; index += 1) {
    const user = await seedUser(`ext-capm-${index}-${world.tag}`);
    await getDb().insert(serverMembers).values({ serverId: world.server.id, userId: user.id, role: "member" });
    members.push(user);
  }
  const mail = captureEmails();
  try {
    const response = await world.call("owner", "POST", `${world.room.id}/external-invites`, { emails: members.map((member) => member.email) });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { added: string[]; sent: Array<{ email: string }> };
    assert.deepEqual(body.added.sort(), members.map((member) => member.email).sort());
    assert.deepEqual(mail.deliveries.map((delivery) => delivery.to).sort(), members.map((member) => member.email).sort());
    // A resend of a member's invite takes no part either.
    const [memberRow] = await getDb().select({ id: channelExternalInvites.id }).from(channelExternalInvites)
      .where(and(eq(channelExternalInvites.channelId, world.room.id), eq(channelExternalInvites.email, members[0]!.email)));
    assert.equal((await world.call("owner", "POST", `${world.room.id}/external-invites/${memberRow!.id}/resend`)).status, 200);
    const outsider = await world.call("owner", "POST", `${world.room.id}/external-invites`, { emails: [`late-${world.tag}@example.com`] });
    assert.equal(outsider.status, 429, await outsider.clone().text());
    assert.equal(((await outsider.json()) as { code: string }).code, "daily_cap");
  } finally {
    mail.stop();
  }
});

// F5 (#wg-rbac:#126): a member's pending invite is no external relation, so
// an owner or admin may make the channel public between a connect's lock-free
// read (private, no makePrivate) and its reservation. Decided again under the
// channel row lock: refused as a public channel's connect, still public, no
// conversion started. The flip runs in the reservation's last step before its
// transaction (the privacy revalidation).
const flipPublic = (channelId: string) => async () => {
  await getDb().update(channels).set({ type: "channel" }).where(eq(channels.id, channelId));
  return [];
};

async function jobsOf(channelId: string) {
  return getDb().select({ id: channelConversionJobs.id }).from(channelConversionJobs).where(eq(channelConversionJobs.sourceChannelId, channelId));
}

test("made public between a member's connect read and its reservation: refused under the lock, left public, no conversion", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const own = await createServer("Member's own", `ext-mpub-f5-${world.tag}`, world.member.id);
  const token = (await inviteMembers(world, world.room.id, [world.member.email])).get(world.member.email)!;
  assert.equal(await typeOf(world.room.id), "private");

  await assert.rejects(
    connectServerWithInvite(token, world.member.id, own.id, { revalidateExternalPrivacy: flipPublic(world.room.id) }),
    (err: { code?: string }) => err.code === "channel_public_admin_required",
  );
  assert.equal(await typeOf(world.room.id), "channel", "still public");
  assert.deepEqual(await jobsOf(world.room.id), [], "no conversion started");
  assert.equal((await inviteOf(token)).status, "pending");
});

test("made public between an admin's connect read and its reservation: confirm required under the lock, nothing started", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const own = await createServer("Admin's own", `ext-mpub-f5a-${world.tag}`, world.admin.id);
  const token = (await inviteMembers(world, world.room.id, [world.admin.email])).get(world.admin.email)!;

  await assert.rejects(
    connectServerWithInvite(token, world.admin.id, own.id, { revalidateExternalPrivacy: flipPublic(world.room.id) }),
    (err: { code?: string }) => err.code === "channel_public_confirm_required",
  );
  assert.equal(await typeOf(world.room.id), "channel");
  assert.deepEqual(await jobsOf(world.room.id), []);
});

test("an approval of a request made while private, the channel public since: refused channel_public_admin_required, before or under the lock; the approver may still reject it", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const elsewhereOwner = await seedUser(`ext-mpub-f5o-${world.tag}`);
  const elsewhere = await createServer("Elsewhere", `ext-mpub-f5e-${world.tag}`, elsewhereOwner.id);
  await getDb().insert(serverMembers).values({ serverId: elsewhere.id, userId: world.member.id, role: "member" });
  const token = (await inviteMembers(world, world.room.id, [world.member.email])).get(world.member.email)!;
  const asked = await post(app.baseUrl, world.member.email, `${token}/request-approval`, { serverId: elsewhere.id, approverUserId: elsewhereOwner.id });
  assert.equal(asked.status, 201, await asked.clone().text());
  const { requestId } = (await asked.json()) as { requestId: string };

  // Under the lock: made public after the approval read the request.
  await assert.rejects(
    approveServerConnectRequest(requestId, elsewhereOwner.id, { revalidateExternalPrivacy: flipPublic(world.room.id) }),
    (err: { code?: string }) => err.code === "channel_public_admin_required",
  );
  assert.equal(await typeOf(world.room.id), "channel");
  assert.deepEqual(await jobsOf(world.room.id), []);
  // Public already when the approval reads it: the same answer, over the route.
  await expectRefusal(await post(app.baseUrl, elsewhereOwner.email, `../server-connect-requests/${requestId}/approve`, {}), 403, "channel_public_admin_required");
  assert.deepEqual(await jobsOf(world.room.id), []);
  const [pending] = await getDb().select({ status: channelServerConnectRequests.status }).from(channelServerConnectRequests).where(eq(channelServerConnectRequests.id, requestId));
  assert.equal(pending!.status, "pending");
  // Still the approver's to reject.
  const rejected = await post(app.baseUrl, elsewhereOwner.email, `../server-connect-requests/${requestId}/reject`, {});
  assert.equal(rejected.status, 200, await rejected.clone().text());
});
