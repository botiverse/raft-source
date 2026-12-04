/**
 * #wg-rbac:#79 step 2, end to end on real keys: a person's reset whose exit
 * the server did not see is completed by the first use of a newer runner key
 * of the agent (authenticateAgentApiKey → recordAgentApiSeen →
 * claimAgentCredentialFirstUse → revokeForResetOnFirstUse). The reset is
 * what the reset route writes (its row, with the database clock read before
 * the reset); the daemon's mints and renewals are the server's own routines.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentCredentials, agents, integrationAuditEvents, machines, serverMembers, servers, users } from "../db/schema";
import {
  AGENT_RESET_REVOKE_REASON,
  authenticateAgentApiKey,
  mintAgentCredential,
  readDatabaseNow,
  renewRunnerCredential,
} from "./agentCredentialService";
import { recordAgentOperatorEvent } from "./agentOperatorEvents";
import { recordAgentApiSeen } from "./externalAgentPresence";
import { firstUseResetRevokesSettled, RESET_RUNNER_CREDENTIALS_REVOKED_EVENT } from "./resetFirstUseRevoke";

const traced = vi.hoisted(() => [] as Array<{ name: string; attrs: Record<string, unknown> }>);
vi.mock("../tracing/semanticTrace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tracing/semanticTrace")>();
  return {
    ...actual,
    recordTraceEvent: (name: string, attrs?: Parameters<typeof actual.recordTraceEvent>[1], tracer?: Parameters<typeof actual.recordTraceEvent>[2]) => {
      traced.push({ name, attrs: (attrs ?? {}) as Record<string, unknown> });
      actual.recordTraceEvent(name, attrs, tracer);
    },
  };
});

afterEach(async () => {
  traced.length = 0;
  await closeTestDatabase();
});

let seedCounter = 0;
async function seed() {
  const tag = `first-use-${process.pid}-${seedCounter += 1}`;
  const db = getDb();
  const [owner] = await db.insert(users).values({ email: `${tag}@example.com`, name: `Owner ${tag}`, passwordHash: "hash", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "First use", slug: tag, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({ serverId: server!.id, userId: owner!.id, name: "first-use-mac", apiKeyHash: `hash-${tag}` }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id, name: "first-use-agent", status: "active", runtime: "claude", model: "sonnet", executionMode: "byoc", machineId: machine!.id, sessionId: null,
  }).returning();
  return { owner: owner!, server: server!, machine: machine!, agent: agent! };
}

type Seeded = Awaited<ReturnType<typeof seed>>;
type Key = { credentialId: string; apiKey: string };

/** The daemon's mint for a launch (or its fallback / refusal re-mint): a plain mint, no lineage. */
async function mint(s: Seeded): Promise<Key> {
  const minted = await mintAgentCredential({
    agentId: s.agent.id, scopes: ["send"], name: `runner:claude:${s.agent.id.slice(0, 8)}`,
    issuedVia: "computer", issuedByMachineId: s.machine.id, createdByUserId: null,
  });
  return { credentialId: minted.credentialId, apiKey: minted.apiKey };
}

async function renew(s: Seeded, key: Key): Promise<Key> {
  const renewal = await renewRunnerCredential({ agentId: s.agent.id, serverId: s.server.id, machineId: s.machine.id, credentialId: key.credentialId });
  assert.ok(renewal.ok, "renewed");
  return { credentialId: renewal.credentialId, apiKey: renewal.apiKey };
}

/** One agent-API request with `key`, as the auth middleware runs it; the background revoke settled. */
async function use(key: Key): Promise<"ok" | "revoked" | "unknown" | "expired"> {
  const outcome = await authenticateAgentApiKey(key.apiKey);
  if (!outcome.ok) return outcome.reason;
  const req = {
    agentCredentialId: outcome.credential.credentialId,
    actingAgentId: outcome.credential.agentId,
    serverId: outcome.credential.serverId,
    agentCredentialFirstUseUnclaimed: outcome.credential.firstUseUnclaimed === true,
    actingAgentIsExternal: false,
    ip: "127.0.0.1",
    headers: {},
  } as unknown as Request;
  await recordAgentApiSeen(req);
  await firstUseResetRevokesSettled();
  return "ok";
}

/** What the reset route writes for a person's Restart: its row, the database clock read before the reset. */
async function personResets(s: Seeded): Promise<string> {
  const resetId = randomUUID();
  const resetStartedAt = await readDatabaseNow();
  assert.ok(await recordAgentOperatorEvent({ id: resetId, serverId: s.server.id, agentId: s.agent.id, kind: "restart", actorUserId: s.owner.id, details: { resetStartedAt } }));
  return resetId;
}

async function revokedReason(key: Key): Promise<string | null> {
  const [row] = await getDb().select({ reason: agentCredentials.revokedReason }).from(agentCredentials).where(eq(agentCredentials.id, key.credentialId));
  return row!.reason;
}

function firstUseEvents() {
  return traced.filter((event) => event.name === RESET_RUNNER_CREDENTIALS_REVOKED_EVENT && event.attrs.trigger === "first_use").map((event) => event.attrs);
}

test("a rebound process keeps working through the whole sequence: reset, its renewals, more renewals; nothing is revoked", async ({ db: _db }) => {
  const s = await seed();
  const k1 = await mint(s);
  assert.equal(await use(k1), "ok", "the launch's first request (no reset: nothing to do)");
  await personResets(s);
  // The start rebound onto the running process: no key was minted; the exit was not seen.
  assert.equal(await use(k1), "ok");
  const k1r = await renew(s, k1);
  assert.equal(await use(k1r), "ok", "the renewal's first use: a renewal is never a newer key");
  assert.equal(await use(k1), "ok", "the old key in its overlap");
  const k1rr = await renew(s, k1r);
  assert.equal(await use(k1rr), "ok");
  assert.equal(await use(k1rr), "ok");
  for (const key of [k1, k1r, k1rr]) assert.equal(await revokedReason(key), null);
  assert.deepEqual(firstUseEvents(), []);
});

test("the new launch's key, first used after a reset whose exit was not seen, revokes the old key and its renewals; the new key keeps working", async ({ db: _db }) => {
  const s = await seed();
  const k1 = await mint(s);
  assert.equal(await use(k1), "ok");
  const k1r = await renew(s, k1);
  assert.equal(await use(k1r), "ok");
  const resetId = await personResets(s);
  const k2 = await mint(s);
  assert.equal(await use(k2), "ok");
  assert.equal(await revokedReason(k1), AGENT_RESET_REVOKE_REASON);
  assert.equal(await revokedReason(k1r), AGENT_RESET_REVOKE_REASON);
  assert.notEqual(await use(k1r), "ok", "the leaked key no longer works");
  assert.equal(await use(k2), "ok");
  const events = firstUseEvents();
  assert.equal(events.length, 1, "claimed once: later requests issue no claim");
  assert.deepEqual({ ...events[0], bound_age_ms: undefined }, {
    agent_id: s.agent.id, trigger: "first_use", reset_id: resetId, credential_id: k2.credentialId, outcome: "ok", revoked_count: 2, bound_age_ms: undefined,
  });
  assert.equal(typeof events[0]!.bound_age_ms, "number");
  const audits = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.eventType, "agent_credential.revoked"), eq(integrationAuditEvents.subjectId, s.agent.id),
  ));
  assert.deepEqual(audits.map((event) => event.targetId).sort(), [k1.credentialId, k1r.credentialId].sort());
  for (const event of audits) {
    assert.equal(event.actorId, s.owner.id);
    assert.equal((event.metadata as Record<string, unknown>).via, "reset_first_use");
  }
});

for (const path of ["fallback_mint", "refusal_remint"] as const) {
  test(`caveat (${path}): the rebound process's fresh mint revokes the keys it moved off, and keeps working`, async ({ db: _db }) => {
    const s = await seed();
    const k1 = await mint(s);
    assert.equal(await use(k1), "ok");
    await personResets(s);
    const k1r = await renew(s, k1);
    assert.equal(await use(k1r), "ok");
    if (path === "refusal_remint") {
      // Its key is refused (revoked elsewhere): the daemon re-mints once for the launch.
      await getDb().update(agentCredentials).set({ revokedAt: new Date(), revokedReason: "runner_not_held" }).where(eq(agentCredentials.id, k1r.credentialId));
      assert.notEqual(await use(k1r), "ok");
    }
    // fallback_mint: its renewal failed near expiry; it mints instead. Either way the daemon moves every sender to the fresh key.
    const fresh = await mint(s);
    assert.equal(await use(fresh), "ok");
    assert.equal(await revokedReason(k1), AGENT_RESET_REVOKE_REASON);
    if (path === "fallback_mint") assert.equal(await revokedReason(k1r), AGENT_RESET_REVOKE_REASON);
    assert.equal(await revokedReason(fresh), null);
    assert.equal(await use(fresh), "ok", "the process on its fresh key keeps working");
    assert.deepEqual(firstUseEvents().map((event) => [event.outcome, event.revoked_count]), [["ok", path === "fallback_mint" ? 2 : 1]]);
  });
}

test("two replicas seeing the first use at once: one claim, one revoke", async ({ db: _db }) => {
  const s = await seed();
  const k1 = await mint(s);
  await personResets(s);
  const k2 = await mint(s);
  const [a, b] = await Promise.all([authenticateAgentApiKey(k2.apiKey), authenticateAgentApiKey(k2.apiKey)]);
  assert.ok(a.ok && b.ok && a.credential.firstUseUnclaimed && b.credential.firstUseUnclaimed, "both read it unused");
  const req = (outcome: typeof a) => ({
    agentCredentialId: outcome.ok ? outcome.credential.credentialId : "", actingAgentId: s.agent.id, serverId: s.server.id,
    agentCredentialFirstUseUnclaimed: true, actingAgentIsExternal: false, ip: null, headers: {},
  } as unknown as Request);
  await Promise.all([recordAgentApiSeen(req(a)), recordAgentApiSeen(req(b))]);
  await firstUseResetRevokesSettled();
  assert.equal(await revokedReason(k1), AGENT_RESET_REVOKE_REASON);
  assert.equal(firstUseEvents().length, 1);
});

test("a key already used reads as claimed: no claim is issued for it", async ({ db: _db }) => {
  const s = await seed();
  const k1 = await mint(s);
  assert.equal(await use(k1), "ok");
  const outcome = await authenticateAgentApiKey(k1.apiKey);
  assert.ok(outcome.ok);
  assert.equal(outcome.credential.firstUseUnclaimed, undefined);
});

test("the exit path already revoked the old keys: the new key's first use is a noop under the same reset id", async ({ db: _db }) => {
  const s = await seed();
  const k1 = await mint(s);
  const resetId = await personResets(s);
  await getDb().update(agentCredentials).set({ revokedAt: new Date(), revokedReason: AGENT_RESET_REVOKE_REASON }).where(eq(agentCredentials.id, k1.credentialId));
  const k2 = await mint(s);
  assert.equal(await use(k2), "ok");
  assert.deepEqual(firstUseEvents().map((event) => [event.outcome, event.reset_id, event.revoked_count]), [["noop", resetId, 0]]);
});
