import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { inArray } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelExternalInvites, servers } from "../db/schema";
import { acceptJointChannelInvite, addHuman, createChannel, createJointChannel } from "../services/channelService";
import { runChannelConversionJob, startChannelToJointConversion } from "../services/channelConversionService";
import { createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { createHttpClient } from "../test/integration/http";
import { login, seedUser, sha256 } from "../test/externalInviteFixture";
import { setJointFlags } from "../test/jointSourceExitScenario";

/**
 * A connected (participant) server's owner who is in the joint channel may add
 * members from that server's copy: GET /api/channels/:id and the list both
 * deliver channelCapabilities.addChannelMembers, whichever way the server
 * joined (joint invite, connect-my-servers, an external invite's /connect).
 * The host side is pinned in channels.joint.api.test.ts.
 */
const test = createApiTest();

type Viewer = { id: string };

async function addCapability(baseUrl: string, who: Viewer, server: { id: string }, channelId: string) {
  const client = createHttpClient(baseUrl).as(who, server);
  const one = await client.get(`/api/channels/${channelId}`);
  const text = await one.text();
  assert.equal(one.status, 200, text);
  const row = (await (await client.get("/api/channels")).json() as Array<Record<string, any>>).find((r) => r.id === channelId);
  return { get: (JSON.parse(text) as Record<string, any>).channelCapabilities?.addChannelMembers, list: row?.channelCapabilities?.addChannelMembers };
}

test("a participant server's owner, and a member who connects a server they own (connect-my-servers), may add members from their copy", async ({ app, db, seed }) => {
  await setJointFlags(db, false);
  const hostOwner = await seed.human(), peerOwner = await seed.human(), x = await seed.human();
  const h = await seed.server({ owner: hostOwner });
  const p = await seed.server({ owner: peerOwner, members: [x] });
  const s = await seed.server({ owner: x });
  await db.update(servers).set({ plan: "founder" }).where(inArray(servers.id, [h.id, p.id, s.id]));
  const created = await createJointChannel({ hostServerId: h.id, createdByUserId: hostOwner.id, name: `pc-${h.slug}`.slice(0, 40),
    targetServerSlug: p.slug, invitedPeople: [`@${peerOwner.name}`], userIds: [] });
  const pLocal = (await acceptJointChannelInvite({ inviteId: created.invites[0]!.id, targetServerId: p.id, acceptedByUserId: peerOwner.id })).id;
  await addHuman(pLocal, x.id);

  assert.deepEqual(await addCapability(app.baseUrl, peerOwner, p, pLocal), { get: true, list: true });

  const done = await createHttpClient(app.baseUrl).as(x, p).request(`/api/channels/${pLocal}/connect-my-servers`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverIds: [s.id] }),
  });
  const body = await done.json() as { servers: Array<{ serverId: string; state: string; channelId?: string }> };
  const sLocal = body.servers.find((r) => r.serverId === s.id);
  assert.equal(sLocal?.state, "connected", JSON.stringify(body));
  assert.deepEqual(await addCapability(app.baseUrl, x, s, sLocal!.channelId!), { get: true, list: true });
});

test("an invitee who connects a server they own with an external invite may add members from its copy", async ({ app }) => {
  const tag = randomBytes(4).toString("hex");
  const person = async (label: string) => {
    const user = await seedUser(`${label}-${randomBytes(4).toString("hex")}`);
    return { ...user, token: await login(app.baseUrl, user.email) };
  };
  const owner = await person("pc-host-owner"), invitee = await person("pc-invitee");
  const host = await createServer("PC Host", `pc-host-${tag}`, owner.id);
  const target = await createServer("PC Target", `pc-target-${tag}`, invitee.id);
  const room = await createChannel(host.id, `pc-room-${tag}`, undefined, "private", { type: "user", id: owner.id });
  const job = await startChannelToJointConversion({ serverId: host.id, sourceChannelId: room.id, createdByUserId: owner.id, mode: "fenced" });
  assert.equal((await runChannelConversionJob(job.id)).status, "done");
  const token = randomBytes(32).toString("hex");
  await getDb().insert(channelExternalInvites).values({ channelId: room.id, hostServerId: host.id, email: invitee.email, tokenHash: sha256(token),
    invitedByUserId: owner.id, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) });

  const response = await fetch(`${app.baseUrl}/api/external-invites/${token}/connect`, {
    method: "POST",
    headers: { Authorization: `Bearer ${invitee.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ serverId: target.id }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const connected = JSON.parse(text) as { state: string; channelId: string };
  assert.equal(connected.state, "connected");
  assert.deepEqual(await addCapability(app.baseUrl, invitee, target, connected.channelId), { get: true, list: true });
});
