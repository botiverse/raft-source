import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agents, featureFlagRules, featureFlags, machines, serverMembers, users } from "../db/schema";
import { deleteAgent, resetAgentSession } from "../services/agentService";
import { agentScreenKey, AGENT_SCREEN_TTL_SECONDS, readAgentScreen, writeAgentScreen } from "../services/agentScreenService";
import { createServer } from "../services/serverService";
import { beginArrivingTestAgentMigration } from "../test/agentMigrationFixture";
import { installFakeRedis } from "../test/fakeRedis";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

// docs/contracts/agent-screen.md, the read and the key: `GET /api/agents/:id/screen`
// is for whoever may read the agent's activity log; a member who may not, and a
// member of another server, are refused (not answered with nothing); the flag off
// is 404 agent_screen_off whatever is stored. One Redis key per agent,
// overwritten, its 24-hour TTL reset on each write; shown only from the agent's
// current Computer; deleted on the agent's archive, a session reset and a move
// to another Computer. Redis down: the write is dropped, the read is "no screen".

const test = createApiTest();
const SESSION = "bottega-session-1";

let fake: ReturnType<typeof installFakeRedis> | null = null;
/** The one Redis every replica talks to; installed once the app is up, so only this test's calls reach it. */
function redis(options: { failing?: boolean; hanging?: boolean } = {}) {
  fake?.restore();
  fake = installFakeRedis(options);
  return fake;
}
afterEach(() => {
  fake?.restore();
  fake = null;
});


async function person(name: string) {
  const [row] = await getDb().insert(users).values({
    email: `${name}-${randomUUID().slice(0, 8)}@slock.test`,
    name: `${name}${randomUUID().slice(0, 6)}`,
    displayName: name,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return row!;
}

async function seed(slug: string, opts: { on: boolean }) {
  const db = getDb();
  const owner = await person("owner");
  const member = await person("member");
  const outsider = await person("outsider");
  const server = await createServer(`Screen ${slug}`, `${slug}-${randomUUID().slice(0, 6)}`, owner.id);
  const elsewhere = await createServer(`Elsewhere ${slug}`, `${slug}-else-${randomUUID().slice(0, 6)}`, outsider.id);
  await db.insert(serverMembers).values([{ serverId: server.id, userId: member.id, role: "member" }]);
  await db.insert(featureFlags).values({ key: AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  if (opts.on) await db.insert(featureFlagRules).values({ flagKey: AGENT_RUNTIME_OAR_BOTTEGA_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id] });
  const [machine] = await db.insert(machines).values({
    serverId: server.id, userId: owner.id, name: `${slug}-computer`, apiKeyHash: `unused-${slug}-${randomUUID()}`, runtimes: ["bottega"],
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "active", runtime: "bottega", model: "default", sessionId: SESSION,
    executionMode: "byoc", machineId: machine!.id, creatorType: "user", creatorId: owner.id,
  }).returning();
  const screen = {
    step: 4, budget: 64_000, promptTokens: 9_000, capturedAt: "2026-11-30T10:00:00.000Z",
    windows: [{ id: "w1", app: "notes", title: "Plan", holding: "", onScreen: true, focused: true, changedAt: 4, tokens: 8, lines: ["ship the screen view"] }],
  };
  assert.equal(await writeAgentScreen({ agentId: agent!.id, serverId: server.id, machineId: machine!.id, sessionId: SESSION, screen }), "stored");
  return {
    server, elsewhere, machine: machine!, agent: agent!, screen, ownerId: owner.id,
    tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email), outsider: await tokenForHuman(outsider.email) },
  };
}

const read = (baseUrl: string, agentId: string, token: string, serverId: string) => fetch(`${baseUrl}/api/agents/${agentId}/screen`, {
  headers: { Authorization: `Bearer ${token}`, "X-Server-Id": serverId },
});

test("the activity log's readers read the screen with its time; a member who may not and another server's member are refused, never answered with an empty screen", async ({ app }) => {
  redis();
  const s = await seed("scr-read", { on: true });
  const ok = await read(app.baseUrl, s.agent.id, s.tokens.owner, s.server.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  const body = (await ok.json()) as Record<string, unknown>;
  assert.deepEqual({ ...body, receivedAt: typeof body.receivedAt }, { status: "known", screen: s.screen, receivedAt: "string" });

  const member = await read(app.baseUrl, s.agent.id, s.tokens.member, s.server.id);
  assert.equal(member.status, 403);
  assert.equal(((await member.json()) as { code?: string; screen?: unknown }).screen, undefined);

  // Another server's member, from their own server (as a joint channel's member is): the agent is not theirs.
  const fromElsewhere = await read(app.baseUrl, s.agent.id, s.tokens.outsider, s.elsewhere.id);
  assert.equal(fromElsewhere.status, 404);
  assert.equal(((await fromElsewhere.json()) as { screen?: unknown }).screen, undefined);
  // And naming the agent's server, which they are no member of.
  const asIfMember = await read(app.baseUrl, s.agent.id, s.tokens.outsider, s.server.id);
  assert.ok(asIfMember.status === 403 || asIfMember.status === 404, `refused, got ${asIfMember.status}`);
  assert.equal(((await asIfMember.json()) as { screen?: unknown }).screen, undefined);
});

test("the flag off: 404 agent_screen_off, and the stored screen is not read", async ({ app }) => {
  redis();
  const s = await seed("scr-off", { on: false });
  const off = await read(app.baseUrl, s.agent.id, s.tokens.owner, s.server.id);
  assert.equal(off.status, 404);
  const body = (await off.json()) as { code?: string; screen?: unknown };
  assert.equal(body.code, "agent_screen_off");
  assert.equal(body.screen, undefined);
});

test("one key per agent, overwritten, its 24-hour TTL reset on each write; only the current Computer's screen is shown", async ({ db }) => {
  void db;
  const r = redis();
  const s = await seed("scr-row", { on: true });
  r.clock.now += 20 * 60 * 60 * 1_000;
  assert.equal(await writeAgentScreen({ agentId: s.agent.id, serverId: s.server.id, machineId: s.machine.id, sessionId: SESSION, screen: { ...s.screen, step: 9, capturedAt: "2026-11-30T10:01:00.000Z", windows: [{ ...s.screen.windows[0]!, lines: ["second"], cut: { at: 1, lines: 9 } }] } }), "stored");
  assert.equal(r.strings.size, 1, "one key, no history");
  const entry = r.strings.get(agentScreenKey(s.agent.id))!;
  assert.equal(entry.expiresAtMs - r.clock.now, AGENT_SCREEN_TTL_SECONDS * 1_000, "the TTL starts again at the write");
  assert.equal(AGENT_SCREEN_TTL_SECONDS, 24 * 60 * 60);
  assert.equal(JSON.parse(entry.value).machineId, s.machine.id);
  const known = await readAgentScreen(s.agent.id, { machineId: s.machine.id, sessionId: SESSION });
  assert.deepEqual(known.status === "known" ? [known.screen.windows[0]!.lines, known.screen.windows[0]!.cut, known.screen.step] : null, [["second"], { at: 1, lines: 9 }, 9]);
  assert.equal((await readAgentScreen(s.agent.id, { machineId: randomUUID(), sessionId: SESSION })).status, "none", "another Computer's screen is not this one's");
  assert.equal((await readAgentScreen(s.agent.id, { machineId: s.machine.id, sessionId: "another-session" })).status, "none", "another session's screen is not this one's");
  assert.equal((await readAgentScreen(s.agent.id, { machineId: s.machine.id, sessionId: SESSION, deletedAt: new Date() })).status, "none", "an archived agent has none");
  r.clock.now += AGENT_SCREEN_TTL_SECONDS * 1_000;
  assert.equal((await readAgentScreen(s.agent.id, { machineId: s.machine.id, sessionId: SESSION })).status, "none", "gone with its TTL");
});

test("Redis down: the write is dropped (unavailable, nothing thrown), the read and the route say no screen", async ({ app }) => {
  redis();
  const s = await seed("scr-down", { on: true });
  redis({ failing: true });
  assert.equal(await writeAgentScreen({ agentId: s.agent.id, serverId: s.server.id, machineId: s.machine.id, sessionId: SESSION, screen: s.screen }), "unavailable");
  assert.deepEqual(await readAgentScreen(s.agent.id, { machineId: s.machine.id, sessionId: SESSION }), { status: "none" });
  const answer = await read(app.baseUrl, s.agent.id, s.tokens.owner, s.server.id);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { status: "none" });
  // An archive, a reset with Redis down still go through (the key is left to its TTL).
  await resetAgentSession(s.agent.id);
  await deleteAgent(s.agent.id);
});

test("a session reset, the agent's archive and its move to another Computer delete its key", async ({ db }) => {
  void db;
  redis();
  const reset = await seed("scr-reset", { on: true });
  assert.equal(fake!.strings.has(agentScreenKey(reset.agent.id)), true);
  await resetAgentSession(reset.agent.id);
  assert.equal(fake!.strings.has(agentScreenKey(reset.agent.id)), false, "the reset deletes it");

  const archived = await seed("scr-archive", { on: true });
  assert.equal(fake!.strings.has(agentScreenKey(archived.agent.id)), true);
  await deleteAgent(archived.agent.id);
  assert.equal(fake!.strings.has(agentScreenKey(archived.agent.id)), false);

  const moved = await seed("scr-move", { on: true });
  assert.equal(fake!.strings.has(agentScreenKey(moved.agent.id)), true);
  const now = new Date();
  await getDb().update(machines).set({ lastHeartbeat: now }).where(eq(machines.id, moved.machine.id));
  await getDb().update(agents).set({ status: "inactive" }).where(eq(agents.id, moved.agent.id));
  const [target] = await getDb().insert(machines).values({
    serverId: moved.server.id, userId: moved.ownerId, name: "scr-move-target", apiKeyHash: `unused-scr-move-${randomUUID()}`, runtimes: ["bottega"], lastHeartbeat: now,
  }).returning();
  await beginArrivingTestAgentMigration({ agentId: moved.agent.id, targetMachineId: target!.id, initiatedByUserId: moved.ownerId, now });
  assert.equal(fake!.strings.has(agentScreenKey(moved.agent.id)), false, "the flip deletes it");
});

test("a missed delete brings back no stale screen: with Redis failing at the archive and the reset, the key stays, and the read still says none", async ({ app }) => {
  const r = redis();
  const reset = await seed("scr-miss-reset", { on: true });
  r.mode.failing = true;
  await resetAgentSession(reset.agent.id);
  r.mode.failing = false;
  assert.equal(r.strings.has(agentScreenKey(reset.agent.id)), true, "the delete was missed");
  assert.deepEqual(await (await read(app.baseUrl, reset.agent.id, reset.tokens.owner, reset.server.id)).json(), { status: "none" }, "the reset session's screen is not served");
  // Once the session after the reset is reported, its screen is served.
  await getDb().update(agents).set({ sessionId: "session-after-reset" }).where(eq(agents.id, reset.agent.id));
  assert.equal(await writeAgentScreen({ agentId: reset.agent.id, serverId: reset.server.id, machineId: reset.machine.id, sessionId: "session-after-reset", screen: reset.screen }), "stored");
  assert.equal(((await (await read(app.baseUrl, reset.agent.id, reset.tokens.owner, reset.server.id)).json()) as { status: string }).status, "known");

  const archived = await seed("scr-miss-archive", { on: true });
  r.mode.failing = true;
  await deleteAgent(archived.agent.id);
  r.mode.failing = false;
  assert.equal(r.strings.has(agentScreenKey(archived.agent.id)), true, "the delete was missed");
  // Its machine and session stay as they were: only the archive decides.
  await getDb().update(agents).set({ machineId: archived.machine.id, sessionId: SESSION }).where(eq(agents.id, archived.agent.id));
  assert.deepEqual(await (await read(app.baseUrl, archived.agent.id, archived.tokens.owner, archived.server.id)).json(), { status: "none" }, "an archived agent's screen is not served");
});

test("Redis that never answers: the archive, the reset and the flip return after the 1 s bound, the read says none, the write is dropped", async ({ app }) => {
  const r = redis();
  const s = await seed("scr-hang", { on: true });
  r.mode.hanging = true;
  const timed = async <T>(work: () => Promise<T>) => {
    const started = Date.now();
    const value = await work();
    return { value, ms: Date.now() - started };
  };
  const write = await timed(() => writeAgentScreen({ agentId: s.agent.id, serverId: s.server.id, machineId: s.machine.id, sessionId: SESSION, screen: s.screen }));
  assert.equal(write.value, "unavailable");
  assert.ok(write.ms < 3_000, `write bounded: ${write.ms} ms`);
  const answer = await timed(() => read(app.baseUrl, s.agent.id, s.tokens.owner, s.server.id));
  assert.equal(answer.value.status, 200);
  assert.deepEqual(await answer.value.json(), { status: "none" });
  assert.ok(answer.ms < 3_000, `read bounded: ${answer.ms} ms`);
  assert.ok((await timed(() => resetAgentSession(s.agent.id))).ms < 3_000, "reset bounded");

  r.mode.hanging = false;
  const moved = await seed("scr-hang-move", { on: true });
  const now = new Date();
  await getDb().update(machines).set({ lastHeartbeat: now }).where(eq(machines.id, moved.machine.id));
  await getDb().update(agents).set({ status: "inactive" }).where(eq(agents.id, moved.agent.id));
  const [target] = await getDb().insert(machines).values({
    serverId: moved.server.id, userId: moved.ownerId, name: "scr-hang-target", apiKeyHash: `unused-scr-hang-${randomUUID()}`, runtimes: ["bottega"], lastHeartbeat: now,
  }).returning();
  r.mode.hanging = true;
  const flip = await timed(() => beginArrivingTestAgentMigration({ agentId: moved.agent.id, targetMachineId: target!.id, initiatedByUserId: moved.ownerId, now }));
  assert.equal(flip.value.state, "arriving", "the flip returned");
  assert.ok((await timed(() => deleteAgent(s.agent.id))).ms < 3_000, "archive bounded");
});
