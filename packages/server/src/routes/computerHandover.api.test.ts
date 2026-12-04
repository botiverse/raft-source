import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { computerAttacherHandovers, computers, integrationAuditEvents, machines, notificationOutbox, serverMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { addMember } from "../services/serverService";
import { signInForTest } from "../test/integration/credentials";
import { REGISTRANT_MOVES_NOTICE } from "../services/computerHandoverService";
import type { createSeed } from "../test/integration/seed";

// Hand over a Computer, the designation half (#599 PR B, computerHandoverService.ts):
// GET / POST / DELETE /api/servers/:id/machines/:machineId/handover. Who may designate (the Attached by,
// or the revoke-key right), who may be designated (non-Guest, passes the fresh-attach rule, not the
// Attached by; an admin may designate themselves), the version floor, one open handover per Computer,
// cancel and decline, the audit events, the notices (with the runtime sign-in warning) and who sees it.

const test = createApiTest();

type Json = Record<string, any>;
type Seed = ReturnType<typeof createSeed>;

async function call(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const serverId = /^\/api\/servers\/([^/]+)\//.exec(path)?.[1];
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Json };
}

const handoverPath = (serverId: string, machineId: string) => `/api/servers/${serverId}/machines/${machineId}/handover`;

/** A machine reporting `version`, with a live Computer `attacherId` attached. */
async function seedComputer(serverId: string, attacherId: string, name: string, version: string | null = COMPUTER_HANDOVER_MIN_COMPUTER_VERSION) {
  const [machine] = await getDb().insert(machines).values({
    serverId, userId: attacherId, name, apiKeyHash: `hash-${randomUUID()}`, runtimes: ["claude"], computerVersion: version,
  }).returning();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, machineId: machine!.id, apiKeyHash: "h", apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`, attachedByUserId: attacherId,
  }).returning();
  return { machine: machine!, computer: computer! };
}

async function setRole(serverId: string, userId: string, role: "admin" | "guest", guestChannelId?: string) {
  await getDb().update(serverMembers).set({ role, ...(guestChannelId ? { guestChannelId } : {}) })
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

async function handoverRows(computerId: string) {
  return getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.computerId, computerId)).orderBy(computerAttacherHandovers.createdAt);
}

async function audits(serverId: string, eventType: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, serverId), eq(integrationAuditEvents.eventType, eventType)))
    .orderBy(integrationAuditEvents.createdAt);
}

async function notices(receiverId: string) {
  const rows = await getDb().select({ eventKey: notificationOutbox.eventKey, category: notificationOutbox.category, payload: notificationOutbox.payload })
    .from(notificationOutbox)
    .where(and(eq(notificationOutbox.receiverId, receiverId), like(notificationOutbox.eventKey, "computer_handover:%")));
  return rows.map((row) => ({ ...row, eventKey: row.eventKey ?? "", title: String((row.payload as Json).title), body: String((row.payload as Json).body) }));
}

/** A server: its owner, two admins, the Attached by (a member), a plain member, and the Attached by's Computer. */
async function seedServer(seed: Seed) {
  const owner = await seed.human({ name: "Server Owner" });
  const admin = await seed.human({ name: "Ada Admin" });
  const admin2 = await seed.human({ name: "Bea Admin" });
  const attacher = await seed.human({ name: "Attacher" });
  const member = await seed.human({ name: "Plain Member" });
  const server = await seed.server({ owner, members: [admin, admin2, attacher, member] });
  await setRole(server.id, admin.id, "admin");
  await setRole(server.id, admin2.id, "admin");
  const { machine, computer } = await seedComputer(server.id, attacher.id, "studio-mac");
  const token = async (userId: string) => (await signInForTest(userId)).token;
  return { owner, admin, admin2, attacher, member, server, machine, computer, token };
}

test("the Attached by hands it over to an admin: one live row for 24 hours, audited, the designee told, every viewer sees it", async ({ app, seed }) => {
  const { admin, attacher, member, server, machine, computer, token } = await seedServer(seed);

  const before = await call(app.baseUrl, await token(attacher.id), "GET", handoverPath(server.id, machine.id));
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body, {
    handover: null, canDesignate: true, canCancel: false, upgradeRequired: false, minimumComputerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION,
  });

  const started = Date.now();
  const res = await call(app.baseUrl, await token(attacher.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.handover.to.id, admin.id);
  assert.equal(res.body.handover.to.displayName, "Ada Admin");
  assert.equal(res.body.handover.fromUserId, attacher.id);
  assert.equal(res.body.handover.createdBy, attacher.id);
  assert.equal(res.body.canCancel, true);

  const [row] = await handoverRows(computer.id);
  assert.ok(row);
  assert.equal(row.fromUserId, attacher.id);
  assert.equal(row.toUserId, admin.id);
  assert.equal(row.createdBy, attacher.id);
  assert.equal(row.consumedAt, null);
  assert.equal(row.canceledAt, null);
  const ttl = row.expiresAt.getTime() - started;
  assert.ok(ttl > 24 * 3600_000 - 60_000 && ttl <= 24 * 3600_000 + 60_000, `expires in 24 h, got ${ttl}`);
  // Nothing about the Computer itself changes at designation.
  const [after] = await getDb().select({ attachedByUserId: computers.attachedByUserId, apiKeyHash: computers.apiKeyHash }).from(computers).where(eq(computers.id, computer.id));
  assert.deepEqual(after, { attachedByUserId: attacher.id, apiKeyHash: "h" });

  const [requested] = await audits(server.id, "computer.handover_requested");
  assert.equal(requested!.actorId, attacher.id);
  assert.equal(requested!.subjectId, admin.id);
  assert.equal(requested!.targetId, computer.id);
  assert.deepEqual(requested!.metadata, {
    handoverId: row.id, machineId: machine.id, computerId: computer.id, computerName: "studio-mac",
    fromUserId: attacher.id, toUserId: admin.id, expiresAt: row.expiresAt.toISOString(), actorRole: "member",
  });

  const toDesignee = await notices(admin.id);
  assert.equal(toDesignee.length, 1);
  assert.equal(toDesignee[0]!.category, "system_notice");
  assert.match(toDesignee[0]!.body, /studio-mac/);
  assert.match(toDesignee[0]!.body, new RegExp(`raft-computer handover accept /${server.slug} on that machine`));
  assert.match(toDesignee[0]!.body, /Claude and Codex sign-ins to your own/, "the accept step suggests switching to their own sign-ins");
  assert.ok(toDesignee[0]!.body.includes(REGISTRANT_MOVES_NOTICE), "the attacher registered the machine: it says the machine moves too, before the accept");
  assert.deepEqual(await notices(attacher.id), [], "the Attached by did it themselves: no notice");

  // A plain member sees it is pending and for whom; may neither designate nor cancel.
  const seen = await call(app.baseUrl, await token(member.id), "GET", handoverPath(server.id, machine.id));
  assert.equal(seen.status, 200);
  assert.equal(seen.body.handover.to.id, admin.id);
  assert.equal(seen.body.canDesignate, false);
  assert.equal(seen.body.canCancel, false);
  assert.deepEqual(await notices(member.id), [], "nobody else is told");
});

test("an admin designates someone else, or themselves: the Attached by is told with the runtime sign-in warning naming the Computer", async ({ app, seed }) => {
  const { admin, admin2, attacher, server, machine, token } = await seedServer(seed);

  const res = await call(app.baseUrl, await token(admin.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin2.id });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const toAttacher = await notices(attacher.id);
  assert.equal(toAttacher.length, 1);
  assert.match(toAttacher[0]!.body, /Ada Admin asked to hand over studio-mac to Bea Admin/);
  assert.match(toAttacher[0]!.body, /Your Claude and Codex sign-ins on studio-mac stay in use there after the handover: sign out of them on that machine\./);
  assert.equal((await notices(admin2.id)).length, 1);

  // An admin may designate themselves (they still sign in on the machine to accept).
  const self = await call(app.baseUrl, await token(admin.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
  assert.equal(self.status, 201, JSON.stringify(self.body));
  assert.equal(self.body.handover.to.id, admin.id);
  assert.deepEqual((await notices(admin.id)).filter((n) => n.eventKey.includes(":requested:")), [], "no notice to oneself");
  assert.equal((await notices(attacher.id)).length, 2, "the Attached by is told again");
});

test("who may designate: the Attached by or the revoke-key right; never a plain member, a Guest or an outsider", async ({ app, seed }) => {
  const { owner, admin, member, server, machine, computer, token } = await seedServer(seed);
  const guest = await seed.human({ name: "Guest" });
  const channel = await seed.channel({ server, members: [member] });
  await addMember(server.id, guest.id);
  await setRole(server.id, guest.id, "guest", channel.id);
  const outsider = await seed.human({ name: "Outsider" });

  const plain = await call(app.baseUrl, await token(member.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
  assert.equal(plain.status, 403);
  assert.equal(plain.body.code, "handover_forbidden");
  for (const [label, userId] of [["guest", guest.id], ["outsider", outsider.id]] as const) {
    const res = await call(app.baseUrl, await token(userId), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
    assert.ok(res.status === 403 || res.status === 404, `${label}: ${res.status} ${JSON.stringify(res.body)}`);
    const read = await call(app.baseUrl, await token(userId), "GET", handoverPath(server.id, machine.id));
    assert.ok(read.status === 403 || read.status === 404, `${label} reads nothing: ${read.status}`);
  }
  assert.deepEqual(await handoverRows(computer.id), []);

  const byOwner = await call(app.baseUrl, await token(owner.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
  assert.equal(byOwner.status, 201, JSON.stringify(byOwner.body));
});

test("who may be designated: not a Guest, an agent, an outsider, a plain member (no fresh attach) or the Attached by", async ({ app, seed }) => {
  const { owner, attacher, member, server, machine, computer, token } = await seedServer(seed);
  const guest = await seed.human({ name: "Guest" });
  const channel = await seed.channel({ server, members: [member] });
  await addMember(server.id, guest.id);
  await setRole(server.id, guest.id, "guest", channel.id);
  const outsider = await seed.human({ name: "Outsider" });
  const agent = await createAgent(server.id, "helper", { runtime: "external", creatorType: "user", creatorId: member.id });
  const ownerToken = await token(owner.id);

  for (const [label, id] of [["guest", guest.id], ["agent", agent.id], ["outsider", outsider.id], ["plain member", member.id]] as const) {
    const res = await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: id });
    assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, "handover_designee_ineligible", label);
  }
  const self = await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: attacher.id });
  assert.equal(self.status, 400);
  assert.equal(self.body.code, "handover_designee_is_attacher");
  const malformed = await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: "nope" });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, "handover_invalid");
  assert.deepEqual(await handoverRows(computer.id), []);
  assert.deepEqual(await audits(server.id, "computer.handover_requested"), []);
});

test("a Computer below the handover version, or reporting none, is refused with the minimum version; the page says so before anyone is designated", async ({ app, seed }) => {
  const { admin, attacher, server, token } = await seedServer(seed);
  // 1.25.15 shipped `handover accept` without its approval code (#16619): refused like any older one.
  for (const [label, version] of [["older", "1.25.13"], ["no-approval-code", "1.25.15"], ["unknown", null]] as const) {
    const { machine, computer } = await seedComputer(server.id, attacher.id, `old-${label}`, version);
    const state = await call(app.baseUrl, await token(attacher.id), "GET", handoverPath(server.id, machine.id));
    assert.equal(state.status, 200);
    assert.equal(state.body.upgradeRequired, true, label);
    assert.equal(state.body.minimumComputerVersion, COMPUTER_HANDOVER_MIN_COMPUTER_VERSION);
    const res = await call(app.baseUrl, await token(attacher.id), "POST", handoverPath(server.id, machine.id), { toUserId: admin.id });
    assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, "computer_upgrade_required");
    assert.match(res.body.error, new RegExp(`Upgrade this Computer first.*${COMPUTER_HANDOVER_MIN_COMPUTER_VERSION.replaceAll(".", "\\.")}`));
    assert.deepEqual(await handoverRows(computer.id), []);
  }
  // Staging and rc builds of the minimum version are offered a handover.
  for (const version of ["1.25.16-staging.3", "1.25.16-rc.1"]) {
    const { machine } = await seedComputer(server.id, attacher.id, `pre-${version}`, version);
    const state = await call(app.baseUrl, await token(attacher.id), "GET", handoverPath(server.id, machine.id));
    assert.equal(state.body.upgradeRequired, false, version);
  }
});

test("one pending handover per Computer: a new designation cancels the old one and tells its designee; an expired one closes as expired", async ({ app, seed }) => {
  const { owner, admin, admin2, server, machine, computer, token } = await seedServer(seed);
  const ownerToken = await token(owner.id);

  assert.equal((await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: admin.id })).status, 201);
  assert.equal((await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: admin2.id })).status, 201);
  const [first, second] = await handoverRows(computer.id);
  assert.equal(first!.cancelReason, "superseded");
  assert.ok(first!.canceledAt);
  assert.equal(second!.toUserId, admin2.id);
  assert.equal(second!.canceledAt, null);
  const [canceled] = await audits(server.id, "computer.handover_canceled");
  assert.equal((canceled!.metadata as Json).by, "superseded");
  assert.equal((canceled!.metadata as Json).handoverId, first!.id);
  const toOld = (await notices(admin.id)).filter((n) => n.eventKey.includes(":superseded:"));
  assert.equal(toOld.length, 1);
  assert.match(toOld[0]!.body, /studio-mac/);

  // Past its expiry it is no longer pending; the next designation closes it as expired.
  await getDb().update(computerAttacherHandovers).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(computerAttacherHandovers.id, second!.id));
  const stale = await call(app.baseUrl, ownerToken, "GET", handoverPath(server.id, machine.id));
  assert.equal(stale.body.handover, null);
  assert.equal((await call(app.baseUrl, ownerToken, "POST", handoverPath(server.id, machine.id), { toUserId: admin.id })).status, 201);
  const rows = await handoverRows(computer.id);
  assert.equal(rows[1]!.cancelReason, "expired");
  const [expired] = await audits(server.id, "computer.handover_expired");
  assert.equal((expired!.metadata as Json).handoverId, second!.id);
  assert.equal(rows.filter((row) => !row.canceledAt && !row.consumedAt).length, 1);
});

test("cancel: the Attached by, the designator, a manager; the designee declines; each other party is told; anyone else is refused", async ({ app, seed }) => {
  const { owner, admin, admin2, attacher, member, server, machine, computer, token } = await seedServer(seed);
  const designate = async (by: string, to: string) => {
    const res = await call(app.baseUrl, await token(by), "POST", handoverPath(server.id, machine.id), { toUserId: to });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  };
  const cancel = (by: string) => token(by).then((t) => call(app.baseUrl, t, "DELETE", handoverPath(server.id, machine.id)));

  await designate(admin.id, admin2.id);
  const refused = await cancel(member.id);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "handover_forbidden");

  // The designee declines: the Attached by and the designator are told.
  const declined = await cancel(admin2.id);
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.handover, null);
  assert.equal((await handoverRows(computer.id))[0]!.cancelReason, "declined");
  const [declinedAudit] = await audits(server.id, "computer.handover_canceled");
  assert.equal((declinedAudit!.metadata as Json).by, "designee");
  for (const id of [attacher.id, admin.id]) {
    const told = (await notices(id)).filter((n) => n.eventKey.includes(":canceled:"));
    assert.equal(told.length, 1, id);
    assert.match(told[0]!.body, /Bea Admin declined to take over studio-mac/);
  }
  assert.deepEqual((await notices(admin2.id)).filter((n) => n.eventKey.includes(":canceled:")), []);

  // Nothing pending now.
  assert.equal((await cancel(attacher.id)).status, 404);

  // The Attached by cancels; another admin (the right, not a party) cancels.
  await designate(admin.id, admin2.id);
  assert.equal((await cancel(attacher.id)).status, 200);
  await designate(attacher.id, admin2.id);
  const byManager = await cancel(owner.id);
  assert.equal(byManager.status, 200);
  const bys = (await audits(server.id, "computer.handover_canceled")).map((event) => (event.metadata as Json).by);
  assert.deepEqual(bys, ["designee", "attacher", "manager"]);
  const toDesignee = (await notices(admin2.id)).filter((n) => n.eventKey.includes(":canceled:"));
  assert.equal(toDesignee.length, 2);
  assert.match(toDesignee[1]!.body, /canceled handing over studio-mac to you/);
});

test("the removal impact lists the live Computers a person handed over, for their leave dialog's sign-in line", async ({ app, seed }) => {
  const { admin, attacher, server, computer, token } = await seedServer(seed);
  const impactPath = `/api/servers/${server.id}/members/${attacher.id}/removal-impact`;
  const before = await call(app.baseUrl, await token(attacher.id), "GET", impactPath);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body.handedOverComputers, []);

  // As accepting will leave it: the row consumed and the Computer attached by the designee.
  await getDb().insert(computerAttacherHandovers).values({
    computerId: computer.id, fromUserId: attacher.id, toUserId: admin.id, createdBy: attacher.id,
    expiresAt: new Date(Date.now() + 3600_000), consumedAt: new Date(),
  });
  await getDb().update(computers).set({ attachedByUserId: admin.id }).where(eq(computers.id, computer.id));
  const after = await call(app.baseUrl, await token(attacher.id), "GET", impactPath);
  assert.equal(after.body.blocking, false);
  assert.deepEqual(after.body.handedOverComputers, [{ id: computer.id, machineId: computer.machineId, name: "studio-mac" }]);
});
