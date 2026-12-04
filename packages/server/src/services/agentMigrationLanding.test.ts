import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentMigrations, agents, machines, servers, users } from "../db/schema";
import {
  agentMigrationGeneration,
  completeAgentMigrationAutoStart,
  markAgentMigrationTargetImportArrived,
  recordAgentMigrationSourceWorkspaceArchived,
  type AgentMigrationRow,
} from "./agentMigrationService";
import { beginArrivingTestAgentMigration } from "../test/agentMigrationFixture";
import {
  __clearMigrationLandingForTests,
  MIGRATION_LANDING_EVIDENCE_RECHECK_MS,
  MigrationLandingEvidenceGate,
  migrationCannotRespondEvidence,
  migrationCannotRespondReason,
  noteMigrationLandingEvidence,
  watchMigrationLanding,
  type MigrationLandingEffects,
} from "./agentMigrationLanding";
import { agentMigrationLogOutcome } from "./agentMigrationLogService";

// #proj-raft-computer:#135 item 4 (Tenny 13b228ca): a completed Computer move
// is marked "can't respond" only on positive evidence from its target, at most
// once per move (one notice per person), cleared by a later completed turn
// without a notice; the state stays `completed` throughout.

const TRANSFER_SUMMARY = {
  includedFileCount: 1,
  includedBytes: 10,
  excludedRegenerableCount: 0,
  excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
  keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
} as const;

async function seed(targetOwnerIsInitiator: boolean, tag = "a") {
  const db = getDb();
  const t = `${tag}-${targetOwnerIsInitiator}`;
  const [initiator] = await db.insert(users).values({ email: `landing-initiator-${t}@example.com`, name: `initiator-${t}`, passwordHash: "hash", emailVerified: true }).returning();
  const [computerOwner] = targetOwnerIsInitiator
    ? [initiator!]
    : await db.insert(users).values({ email: `landing-computer-owner-${t}@example.com`, name: `computer-owner-${t}`, passwordHash: "hash", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "Landing", slug: `landing-${t}`, ownerId: initiator!.id }).returning();
  const [source] = await db.insert(machines).values({ serverId: server!.id, userId: initiator!.id, name: "source", apiKeyHash: `src-${t}` }).returning();
  const [target] = await db.insert(machines).values({ serverId: server!.id, userId: computerOwner!.id, name: "target-box", apiKeyHash: `tgt-${t}` }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id, name: `moved-agent-${t}`, status: "active", runtime: "claude", model: "sonnet", executionMode: "byoc", machineId: source!.id,
  }).returning();
  return { initiator: initiator!, computerOwner: computerOwner!, source: source!, target: target!, agent: agent! };
}

async function completeMove(fixture: Awaited<ReturnType<typeof seed>>, now: Date): Promise<AgentMigrationRow> {
  const arriving = await beginArrivingTestAgentMigration({
    agentId: fixture.agent.id, targetMachineId: fixture.target.id, initiatedByUserId: fixture.initiator.id, now,
  });
  await getDb().update(agentMigrations).set({ transferSummary: TRANSFER_SUMMARY }).where(eq(agentMigrations.id, arriving.id));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: arriving.id, migrationGeneration: agentMigrationGeneration(arriving), serverId: arriving.serverId, targetMachineId: fixture.target.id, now,
  });
  const arrival = await markAgentMigrationTargetImportArrived({
    migrationId: arriving.id, migrationGeneration: archived.migrationGeneration, serverId: arriving.serverId, targetMachineId: fixture.target.id, now,
  });
  assert.equal(arrival.migration.state, "starting");
  return await completeAgentMigrationAutoStart({ migrationId: arriving.id, agentId: fixture.agent.id, targetMachineId: fixture.target.id, now });
}

function recordingEffects(seers: ReadonlySet<string> = new Set()) {
  const notices: Array<{ ownerUserId: string; computerName: string; runtime: string; reason: string }> = [];
  let emitted = 0;
  const effects: MigrationLandingEffects = {
    emitUpdated: async () => { emitted += 1; },
    postNotice: async ({ agentId: _agentId, ...notice }) => { notices.push(notice); return true; },
    seesTargetAccounts: async (_serverId, _machineId, userId) => seers.has(userId),
  };
  return { effects, notices, emitted: () => emitted };
}

async function row(id: string): Promise<AgentMigrationRow> {
  const [found] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, id));
  assert.ok(found);
  return found;
}

test("a failed first turn on the target marks the move once, tells the starter and the Computer's owner once each; a completed turn clears it silently", async ({ db: _db }) => {
  __clearMigrationLandingForTests();
  const fixture = await seed(false);
  const now = new Date();
  const completed = await completeMove(fixture, now);
  assert.equal(completed.state, "completed");
  const { effects, notices, emitted } = recordingEffects();
  const note = (machineId: string, evidence: Parameters<typeof noteMigrationLandingEvidence>[1]["evidence"]) =>
    noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId, evidence }, effects);

  // Evidence from another Computer is not about this move.
  assert.equal(await note(fixture.source.id, { kind: "cannot_respond", reason: "first_turn_failed" }), "other_machine");

  assert.equal(await note(fixture.target.id, { kind: "cannot_respond", reason: "first_turn_failed" }), "marked");
  let marked = await row(completed.id);
  assert.equal(marked.state, "completed", "the state stays completed: receipts, cleanup and every reader are unchanged");
  assert.equal(marked.revision, completed.revision, "the daemon's migration generation does not move");
  assert.equal(migrationCannotRespondReason(marked), "first_turn_failed");
  assert.equal(agentMigrationLogOutcome(marked.state), "completed");
  assert.deepEqual(notices.map((notice) => notice.ownerUserId).sort(), [fixture.initiator.id, fixture.computerOwner.id].sort());
  assert.deepEqual(notices.map((notice) => [notice.computerName, notice.runtime, notice.reason]), [["target-box", "claude", "first_turn_failed"], ["target-box", "claude", "first_turn_failed"]]);

  // More evidence for the same move: no second mark, no second notice.
  assert.equal(await note(fixture.target.id, { kind: "cannot_respond", reason: "needs_login" }), "unchanged");
  assert.equal(notices.length, 2);

  // A completed turn later: cleared, no notice, and the watch ends.
  assert.equal(await note(fixture.target.id, { kind: "turn_completed" }), "cleared");
  marked = await row(completed.id);
  assert.equal(migrationCannotRespondReason(marked), null);
  assert.deepEqual([marked.autoStartFailureStage, marked.autoStartFailureCode], ["after_arrival", "responding"]);
  assert.equal(notices.length, 2);
  assert.equal(emitted(), 2);
  assert.equal(await note(fixture.target.id, { kind: "cannot_respond", reason: "first_turn_failed" }), "not_watched", "a later failure is not about the move");
});

test("a move whose first turn completes is never marked; nothing happening is no evidence", async ({ db: _db }) => {
  __clearMigrationLandingForTests();
  const fixture = await seed(true);
  const completed = await completeMove(fixture, new Date());
  const { effects, notices, emitted } = recordingEffects();
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "turn_completed" } }, effects), "confirmed");
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "cannot_respond", reason: "usage_limit" } }, effects), "not_watched");
  // A failure handled after the completed turn while the watch is still there
  // (two frames' handlers racing, or a watch written again) finds the row responding.
  await watchMigrationLanding(completed);
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "cannot_respond", reason: "first_turn_failed" } }, effects), "unchanged");
  assert.equal(migrationCannotRespondReason(await row(completed.id)), null);
  assert.equal(notices.length, 0);
  assert.equal(emitted(), 0, "nothing to tell anyone");

  // Without its watch (lost or expired), evidence marks nothing: the move stays "moved".
  __clearMigrationLandingForTests();
  const other = await seed(false, "b");
  const otherMove = await completeMove(other, new Date());
  __clearMigrationLandingForTests();
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: other.agent.id, machineId: other.target.id, evidence: { kind: "cannot_respond", reason: "needs_login" } }, effects), "not_watched");
  assert.equal(migrationCannotRespondReason(await row(otherMove.id)), null);
  assert.equal(notices.length, 0);
});

test("evidence about an older move, once a newer move of the agent exists, marks nothing", async ({ db: _db }) => {
  __clearMigrationLandingForTests();
  const fixture = await seed(true, "n");
  const first = await completeMove(fixture, new Date(Date.now() - 60_000));
  // A newer move row (a later move started meanwhile), inserted behind the watch's back.
  await getDb().insert(agentMigrations).values({
    ...Object.fromEntries(Object.entries(first).filter(([column]) => !["id", "supportRef", "grantKey", "createdAt", "updatedAt"].includes(column))),
    state: "prep",
    grantKey: `grant-newer-${first.id}`,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as typeof agentMigrations.$inferInsert);
  const { effects, notices } = recordingEffects();
  const outcome = await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "cannot_respond", reason: "needs_login" } }, effects);
  assert.equal(outcome, "ended");
  assert.equal(migrationCannotRespondReason(await row(first.id)), null);
  assert.equal(notices.length, 0);
});

test("the Computer's owner who also started the move gets one notice", async ({ db: _db }) => {
  __clearMigrationLandingForTests();
  const fixture = await seed(true);
  await completeMove(fixture, new Date());
  const { effects, notices } = recordingEffects();
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "cannot_respond", reason: "needs_login" } }, effects), "marked");
  assert.deepEqual(notices.map((notice) => notice.ownerUserId), [fixture.initiator.id]);
});

test("why is the target's account state: its owner reads it, a starter who may not see its runtime accounts reads not_ready (Warden ec05ad82)", async ({ db: _db }) => {
  __clearMigrationLandingForTests();
  const fixture = await seed(false, "s");
  await completeMove(fixture, new Date());
  const { effects, notices } = recordingEffects(new Set([fixture.computerOwner.id]));
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: fixture.agent.id, machineId: fixture.target.id, evidence: { kind: "cannot_respond", reason: "usage_limit" } }, effects), "marked");
  assert.deepEqual(
    notices.map((notice) => [notice.ownerUserId === fixture.computerOwner.id ? "computer-owner" : "starter", notice.reason]).sort(),
    [["computer-owner", "usage_limit"], ["starter", "not_ready"]],
  );

  // A registrant who is no longer its attacher (and holds no editMachines) is asked too: not_ready.
  __clearMigrationLandingForTests();
  const former = await seed(false, "u");
  await completeMove(former, new Date());
  const formerNotices = recordingEffects();
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: former.agent.id, machineId: former.target.id, evidence: { kind: "cannot_respond", reason: "needs_login" } }, formerNotices.effects), "marked");
  assert.deepEqual(formerNotices.notices.map((notice) => notice.reason), ["not_ready", "not_ready"]);

  // A starter who may see them (an admin, or the Computer's attacher) reads the reason.
  __clearMigrationLandingForTests();
  const admin = await seed(false, "t");
  await completeMove(admin, new Date());
  const seen = recordingEffects(new Set([admin.initiator.id, admin.computerOwner.id]));
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: admin.agent.id, machineId: admin.target.id, evidence: { kind: "cannot_respond", reason: "credential_invalid" } }, seen.effects), "marked");
  assert.deepEqual(seen.notices.map((notice) => notice.reason), ["credential_invalid", "credential_invalid"]);
});

test("activity evidence: a sign-in or key start failure, or a sign-in or usage-limit hold; never a rate limit", () => {
  assert.equal(migrationCannotRespondEvidence("runtime_login_required", null), "needs_login");
  assert.equal(migrationCannotRespondEvidence("provider_api_key_invalid", null), "credential_invalid");
  assert.equal(migrationCannotRespondEvidence(null, { reason: "credential_invalid", since: 1 }), "credential_invalid");
  assert.equal(migrationCannotRespondEvidence(null, { reason: "provider_limit", detail: "quota_exhausted", since: 1 }), "usage_limit");
  assert.equal(migrationCannotRespondEvidence(null, { reason: "provider_limit", detail: "transient_rate_limit", untilMs: 100_000, since: 1 }), null);
  assert.equal(migrationCannotRespondEvidence("runtime_spawn_failed", null), null);
  assert.equal(migrationCannotRespondEvidence(null, null), null);
});

test("a hold restated on every frame: one look in flight per agent, the same evidence at most once a minute, nothing offered dropped (Tenny 6952ffea)", async () => {
  let nowMs = 1_000;
  const timers: Array<{ atMs: number; run: () => void }> = [];
  const looks: Array<{ agentId: string; key: string; done: () => void }> = [];
  const gate = new MigrationLandingEvidenceGate(
    (agentId, evidence) => new Promise<void>((resolve) => { looks.push({ agentId, key: `${evidence.machineId}:${evidence.reason}`, done: resolve }); }),
    () => nowMs,
    (run, delayMs) => { timers.push({ atMs: nowMs + delayMs, run }); },
  );
  const finish = async (index: number) => {
    looks[index].done();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = (ms: number) => {
    nowMs += ms;
    for (const timer of timers.splice(0).sort((a, b) => a.atMs - b.atMs)) {
      if (timer.atMs <= nowMs) timer.run();
      else timers.push(timer);
    }
  };
  const held = { machineId: "target", reason: "usage_limit" } as const;

  gate.offer("agent", held);
  gate.offer("agent", held);
  gate.offer("agent", held);
  assert.deepEqual(looks.map((look) => look.key), ["target:usage_limit"], "one look in flight: no second read, no second timer");
  await finish(0);
  assert.equal(looks.length, 1, "restated during the look: not looked at again at once");
  advance(MIGRATION_LANDING_EVIDENCE_RECHECK_MS);
  assert.equal(looks.length, 2, "but once the interval is over, though no frame followed");
  looks.splice(0, 2)[1].done();
  await new Promise((resolve) => setImmediate(resolve));
  advance(MIGRATION_LANDING_EVIDENCE_RECHECK_MS);
  assert.equal(looks.length, 0, "nothing offered since: nothing looked at");
  gate.offer("agent", null);
  gate.offer("agent", held);
  assert.equal(looks.length, 1);
  gate.offer("other-agent", held);
  assert.equal(looks.length, 2, "per agent");

  // Evidence about another Computer while a look is in flight is kept, and looked at when it ends.
  gate.offer("agent", { machineId: "new-target", reason: "needs_login" });
  assert.equal(looks.length, 2);
  nowMs += 10_000;
  await finish(0);
  assert.deepEqual(looks.slice(2).map((look) => look.key), ["new-target:needs_login"], "not dropped by the look in flight");
  // Offered during a look, then a frame without it: the agent recovered, nothing stale is looked at.
  gate.offer("agent", { machineId: "new-target", reason: "credential_invalid" });
  gate.offer("agent", null);
  await finish(2);
  assert.equal(looks.length, 3, "dropped by the frame without it");

  // The same hold restated inside the interval: not looked at again until it is over, then once, with no further frame.
  gate.offer("agent", held);
  assert.equal(looks.length, 4, "the frame without the hold ended the interval: looked at at once");
  await finish(3);
  gate.offer("agent", held);
  gate.offer("agent", held);
  assert.equal(looks.length, 4);
  advance(MIGRATION_LANDING_EVIDENCE_RECHECK_MS - 1);
  assert.equal(looks.length, 4);
  advance(1);
  assert.deepEqual(looks.slice(4).map((look) => look.key), ["target:usage_limit"], "rechecked once the interval is over, though no frame followed");
  await finish(4);
  advance(MIGRATION_LANDING_EVIDENCE_RECHECK_MS);
  assert.equal(looks.length, 5, "nothing offered since: nothing looked at");

  // A look that fails still ends: the next one is not stuck behind it.
  let calls = 0;
  const failing = new MigrationLandingEvidenceGate(async () => {
    calls += 1;
    if (calls === 1) throw new Error("redis down");
  }, () => nowMs, () => {});
  failing.offer("agent", held);
  await new Promise((resolve) => setImmediate(resolve));
  failing.offer("agent", { machineId: "target", reason: "credential_invalid" });
  assert.equal(calls, 2);
});
