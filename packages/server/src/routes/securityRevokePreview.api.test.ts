import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { getDb } from "../db/index";
import { agentCredentials, agents, computers, machines, passwordResets } from "../db/schema";
import { signAccessToken } from "../middleware/auth";
import { createAgent } from "../services/agentService";
import { proofForDeviceLogin } from "../services/sessionIssueGate";
import { createSession } from "../services/sessionService";
import { createApiTest } from "../test/integration/apiTest";
import { signInForTest } from "../test/integration/credentials";
import { enrollSecondFactor, useTotpSecretKey } from "../test/integration/secondFactor";

// What a person's own security action would disconnect, read before they
// confirm it (services/securityRevokePreview.ts): GET
// /api/me/sessions/disconnect-preview (lost_device_one, lost_device_others,
// password_change) and POST /api/auth/reset-password/disconnect-preview. Each
// case reads the preview, runs the real action, and checks the preview named
// exactly what the action revoked; and that another person's approvals never
// appear.

const test = createApiTest({ skipAuthRateLimit: true });
useTotpSecretKey();

const ENV = { AGENT_BOOTSTRAP_TOKEN_PEPPER: "revoke-preview-test-pepper-0123456789abcdef", SLOCK_DEVICE_LOGIN_ENABLED: undefined } as const;
const previousEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
function applyEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
beforeAll(() => { applyEnv(ENV); });
afterAll(() => { applyEnv(previousEnv); });

type Json = Record<string, any>;
type Res = { status: number; body: Json };
type App = { baseUrl: string };
type SeedHuman = { id: string; email: string };
type Seed = { human(): Promise<SeedHuman>; server(input: { owner: SeedHuman; members?: SeedHuman[] }): Promise<{ id: string; slug: string; name: string }> };

async function call(app: App, method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const res = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) as Json };
}

const preview = (app: App, token: string, query: string) => call(app, "GET", `/api/me/sessions/disconnect-preview?${query}`, token);

async function approveGrant(app: App, bearer: string, grant: Json, pick: Json) {
  const started = await call(app, "POST", "/api/auth/device/authorize", null, { clientName: "raft-computer", grant });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const { deviceCode, userCode } = started.body as { deviceCode: string; userCode: string };
  const described = await call(app, "POST", "/api/auth/device/describe", bearer, { userCode });
  assert.equal(described.status, 200, JSON.stringify(described.body));
  const approved = await call(app, "POST", "/api/auth/device/approve", bearer, { userCode, approvalTicket: described.body.approvalTicket, ...pick });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const token = await call(app, "POST", "/api/auth/device/token", null, { deviceCode });
  assert.equal(token.status, 200, JSON.stringify(token.body));
  return token.body;
}

type Attached = { id: string; machineId: string; apiKey: string };

/** A Computer attached through a one-time grant `bearer`'s sign-in approved (`raft setup --machine`). */
async function computerApprovedBy(app: App, bearer: string, serverId: string, name: string): Promise<Attached> {
  const { attachToken } = await approveGrant(app, bearer, { kind: "computer_attach", machineName: name, hostname: name, os: "macOS" }, { serverId });
  const attached = await call(app, "POST", "/api/computer/attach", attachToken as string, {});
  assert.equal(attached.status, 201, JSON.stringify(attached.body));
  return { id: attached.body.serverMachineId, machineId: attached.body.machineId, apiKey: attached.body.apiKey };
}

/** A Computer attached straight from a session (a web one, or a device login's). */
async function computerAttachedBy(app: App, bearer: string, serverSlug: string, name: string): Promise<Attached> {
  const attached = await call(app, "POST", "/api/computer/attach", bearer, { serverSlug, name });
  assert.equal(attached.status, 201, JSON.stringify(attached.body));
  return { id: attached.body.serverMachineId, machineId: attached.body.machineId, apiKey: attached.body.apiKey };
}

async function agentKeyApprovedBy(app: App, bearer: string, agentId: string): Promise<string> {
  const token = await approveGrant(app, bearer, { kind: "agent_key" }, { agentId });
  return token.credentialId as string;
}

async function agentKeyMintedBy(app: App, bearer: string, agentId: string): Promise<string> {
  const minted = await call(app, "POST", `/api/agents/${agentId}/credentials`, bearer, {});
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  return minted.body.credentialId as string;
}

async function bindAgents(serverId: string, machineId: string, names: string[]) {
  for (const name of names) {
    const agent = await createAgent(serverId, name, { runtime: "external" });
    await getDb().update(agents).set({ machineId }).where(eq(agents.id, agent.id));
  }
}

/**
 * Live Computers, legacy machine keys (by their key: a revoke replaces it) and
 * agent keys on these servers, by id. Runner credentials (a Computer's own)
 * apart: the preview counts them with their Computer, not as agent keys.
 */
async function liveOn(serverIds: string[]) {
  const db = getDb();
  const liveComputers = await db.select({ id: computers.id }).from(computers)
    .where(and(inArray(computers.serverId, serverIds), isNull(computers.revokedAt)));
  const legacy = await db.select({ id: machines.id, key: machines.apiKeyHash }).from(machines)
    .where(and(inArray(machines.serverId, serverIds), isNull(machines.legacyKeyMigratedAt)));
  const keys = await db.select({ id: agentCredentials.id, runner: agentCredentials.issuedByMachineId }).from(agentCredentials)
    .innerJoin(agents, eq(agents.id, agentCredentials.agentId))
    .where(and(inArray(agents.serverId, serverIds), isNull(agentCredentials.revokedAt)));
  return {
    computers: new Set([...liveComputers.map((row) => row.id), ...legacy.map((row) => `${row.id}:${row.key}`)]),
    keys: new Set(keys.filter((row) => row.runner === null).map((row) => row.id)),
    runners: new Set(keys.filter((row) => row.runner !== null).map((row) => row.id)),
  };
}

/** What the action revoked: live before, not after. */
function revokedBetween(before: Awaited<ReturnType<typeof liveOn>>, after: Awaited<ReturnType<typeof liveOn>>) {
  return {
    // A legacy machine whose key changed is revoked: named by its id.
    computers: [...before.computers].filter((id) => !after.computers.has(id)).map((id) => id.split(":")[0]!).sort(),
    keys: [...before.keys].filter((id) => !after.keys.has(id)).length,
  };
}

function previewed(body: Json) {
  return { computers: (body.computers as Json[]).map((computer) => computer.id as string).sort(), keys: body.agentKeys as number };
}

/**
 * A person with two servers and four sign-ins: `current` (asking), `lost`
 * (approved a Computer with two agents, and an agent key), `kept` (attached a
 * Computer itself), `gone` (signed out earlier; approved a Computer); and a
 * device login that attached one. Another person approved one of their own
 * on their server. The device login also minted an agent key, and its
 * Computer a runner credential for an agent on it (the Computer's own: not
 * counted as an agent key).
 */
async function world(app: App, seed: Seed) {
  const human = await seed.human();
  const other = await seed.human();
  const alpha = await seed.server({ owner: human });
  const theirs = await seed.server({ owner: other });
  const beta = await seed.server({ owner: human });
  const external = await createAgent(alpha.id, `ext-${human.id.slice(0, 8)}`, { runtime: "external" });
  const current = await signInForTest(human.id);
  const lost = await signInForTest(human.id);
  const kept = await signInForTest(human.id);
  const gone = await signInForTest(human.id);

  const currentComputer = await computerApprovedBy(app, current.token, alpha.id, "my-desk");
  const lostComputer = await computerApprovedBy(app, lost.token, alpha.id, "lost-laptop");
  await bindAgents(alpha.id, lostComputer.machineId, ["lost-a", "lost-b"]);
  const lostKey = await agentKeyApprovedBy(app, lost.token, external.id);
  const keptComputer = await computerAttachedBy(app, kept.token, beta.slug, "home-mini");
  const keptKey = await agentKeyMintedBy(app, kept.token, external.id);
  const goneComputer = await computerApprovedBy(app, gone.token, beta.id, "old-tower");
  assert.equal((await call(app, "POST", "/api/auth/logout", null, { refreshToken: gone.refreshToken })).status, 200);

  const device = await createSession(await proofForDeviceLogin(human.id, current.familyId), undefined, { scope: "device" });
  const deviceBearer = signAccessToken(human.id, device.familyId);
  const deviceComputer = await computerAttachedBy(app, deviceBearer, alpha.slug, "cli-box");
  const deviceKey = await agentKeyMintedBy(app, deviceBearer, external.id);
  const onBox = await createAgent(alpha.id, `box-${human.id.slice(0, 8)}`, { runtime: "external" });
  await getDb().update(agents).set({ machineId: deviceComputer.machineId }).where(eq(agents.id, onBox.id));
  const runner = await call(app, "POST", `/internal/computer/runners/${onBox.id}/credentials`, deviceComputer.apiKey, {});
  assert.equal(runner.status, 201, JSON.stringify(runner.body));

  const otherSignIn = await signInForTest(other.id);
  const othersComputer = await computerApprovedBy(app, otherSignIn.token, theirs.id, "someone-elses");

  return {
    human, alpha, beta, current, lost, kept, gone, other, otherSignIn,
    currentComputer, lostComputer, lostKey, keptComputer, keptKey, goneComputer, deviceComputer, deviceKey, othersComputer,
    servers: [alpha.id, beta.id, theirs.id],
  };
}

test("one sign-in as lost: names its Computer, server and agents, counts its key, and is exactly what the revoke takes", async ({ app, seed }) => {
  const w = await world(app, seed);
  const res = await preview(app, w.current.token, `action=lost_device_one&familyId=${w.lost.familyId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, {
    computers: [{ kind: "computer", id: w.lostComputer.id, name: "lost-laptop", serverId: w.alpha.id, serverName: w.alpha.name, agentCount: 2 }],
    agentKeys: 1,
  });

  const before = await liveOn(w.servers);
  const revoked = await call(app, "DELETE", `/api/me/sessions/${w.lost.familyId}`, w.current.token, { reason: "lost_device" });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.deepEqual(revokedBetween(before, await liveOn(w.servers)), previewed(res.body));
});

test("one sign-in: the asking one is 400 current_session; another person's, an unknown or a signed-out one is 404 session_not_found", async ({ app, seed }) => {
  const w = await world(app, seed);
  const current = await preview(app, w.current.token, `action=lost_device_one&familyId=${w.current.familyId}`);
  assert.deepEqual([current.status, current.body.code], [400, "current_session"]);
  for (const familyId of [w.otherSignIn.familyId, w.gone.familyId, "not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
    const res = await preview(app, w.current.token, `action=lost_device_one&familyId=${familyId}`);
    assert.deepEqual([res.status, res.body.code], [404, "session_not_found"], familyId);
  }
  const none = await preview(app, w.current.token, "action=sign_out");
  assert.deepEqual([none.status, none.body.code], [400, "action_required"]);
});

test("every other sign-in as lost: theirs and the earlier signed-out one's, never the asking one's, a device login's or another person's; exactly what the revoke takes", async ({ app, seed }) => {
  const w = await world(app, seed);
  const res = await preview(app, w.current.token, "action=lost_device_others");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual((res.body.computers as Json[]).map((computer) => [computer.serverName, computer.name, computer.agentCount]),
    [[w.alpha.name, "lost-laptop", 2], [w.beta.name, "home-mini", 0], [w.beta.name, "old-tower", 0]]
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))));
  assert.equal(res.body.agentKeys, 2);

  const before = await liveOn(w.servers);
  const revoked = await call(app, "POST", "/api/me/sessions/revoke-others", w.current.token, { reason: "lost_device" });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.deepEqual(revokedBetween(before, await liveOn(w.servers)), previewed(res.body));
});

test("a password change: every sign-in's but the changing one's, and what the device login holds; exactly what the change takes", async ({ app, seed }) => {
  const w = await world(app, seed);
  const res = await preview(app, w.current.token, "action=password_change");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const ids = previewed(res.body).computers;
  assert.deepEqual(ids, [w.lostComputer.id, w.keptComputer.id, w.goneComputer.id, w.deviceComputer.id].sort());
  // The lost and kept sign-ins' keys and the device login's; the runner credential is cli-box's own.
  assert.equal(res.body.agentKeys, 3);
  const box = (res.body.computers as Json[]).find((computer) => computer.id === w.deviceComputer.id)!;
  assert.equal(box.agentCount, 1);

  const before = await liveOn(w.servers);
  const changed = await call(app, "PATCH", "/api/auth/me", w.current.token, { currentPassword: "password123", newPassword: "a-new-password-123" });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(revokedBetween(before, await liveOn(w.servers)), previewed(res.body));
});

test("a reset by email link: the link's person's everything, nothing consumed; exactly what the reset takes; a bad link is the reset's own 400", async ({ app, seed }) => {
  const w = await world(app, seed);
  const token = randomBytes(32).toString("hex");
  await getDb().insert(passwordResets).values({ userId: w.human.id, tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000) });

  const bad = await call(app, "POST", "/api/auth/reset-password/disconnect-preview", null, { token: "nope" });
  assert.deepEqual([bad.status, bad.body.code], [400, "password_reset_token_invalid"]);
  const missing = await call(app, "POST", "/api/auth/reset-password/disconnect-preview", null, {});
  assert.deepEqual([missing.status, missing.body.code], [400, "password_reset_token_invalid"]);

  const res = await call(app, "POST", "/api/auth/reset-password/disconnect-preview", null, { token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(previewed(res.body).computers,
    [w.currentComputer.id, w.lostComputer.id, w.keptComputer.id, w.goneComputer.id, w.deviceComputer.id].sort());
  assert.ok(!previewed(res.body).computers.includes(w.othersComputer.id));
  assert.equal(res.body.agentKeys, 3);

  const before = await liveOn(w.servers);
  const reset = await call(app, "POST", "/api/auth/reset-password", null, { token, password: "a-reset-password-123" });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  const after = await liveOn(w.servers);
  assert.deepEqual(revokedBetween(before, after), previewed(res.body));
  // The device Computer's runner credential went with it, as its Computer.
  assert.ok([...before.runners].some((id) => !after.runners.has(id)));
  // The other person's Computer stays.
  const [theirs] = await getDb().select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, w.othersComputer.id));
  assert.equal(theirs!.revokedAt, null);
});

test("a legacy machine key the sign-in registered is named like a Computer, and is what the revoke takes", async ({ app, seed }) => {
  const human = await seed.human();
  const server = await seed.server({ owner: human });
  const current = await signInForTest(human.id);
  const lost = await signInForTest(human.id);
  const registered = await call(app, "POST", `/api/servers/${server.id}/machines`, lost.token, { name: "legacy-box" }, { "X-Server-Id": server.id });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const machineId = registered.body.machine.id as string;
  await bindAgents(server.id, machineId, ["legacy-agent"]);
  const res = await preview(app, current.token, `action=lost_device_one&familyId=${lost.familyId}`);
  assert.deepEqual(res.body, {
    computers: [{ kind: "legacy_machine", id: machineId, name: "legacy-box", serverId: server.id, serverName: server.name, agentCount: 1 }],
    agentKeys: 0,
  });

  const before = await liveOn([server.id]);
  const revoked = await call(app, "DELETE", `/api/me/sessions/${lost.familyId}`, current.token, { reason: "lost_device" });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.deepEqual(revokedBetween(before, await liveOn([server.id])), previewed(res.body));
});

test("a reset link for a person with two-step verification on reads totals only: no names, ids or server names", async ({ app, seed }) => {
  const w = await world(app, seed);
  const named = await call(app, "GET", "/api/me/sessions/disconnect-preview?action=password_change", w.current.token);
  await enrollSecondFactor(w.human.id);
  const token = randomBytes(32).toString("hex");
  await getDb().insert(passwordResets).values({ userId: w.human.id, tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000) });

  const res = await call(app, "POST", "/api/auth/reset-password/disconnect-preview", null, { token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // The current sign-in's Computer too (a reset exempts none): one more than the change's, no agents on it.
  assert.deepEqual(res.body, {
    withheld: "second_factor",
    computers: (named.body.computers as Json[]).length + 1,
    agents: (named.body.computers as Json[]).reduce((sum, computer) => sum + (computer.agentCount as number), 0),
    agentKeys: named.body.agentKeys,
  });
  const text = JSON.stringify(res.body);
  for (const secret of ["lost-laptop", "my-desk", w.alpha.name, w.beta.name, w.lostComputer.id, w.alpha.id]) assert.ok(!text.includes(secret), secret);

  // Signed in (the second factor passed), the same person still reads names.
  assert.ok((named.body.computers as Json[]).some((computer) => computer.name === "lost-laptop"));
});
