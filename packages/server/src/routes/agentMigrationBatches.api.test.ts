// Batch migration card (#wg-agent-migration:#31, contract v2 §1–§4, §9):
// prepare's checks, the confirm page's read, confirmation and withdraw, through
// the real routes and services with a stub orchestrator (Computers' state,
// disks, workspace scans and runtime answers set per test).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentMigrationBatchItems, agentMigrationBatches, agentMigrations, agents, integrationAuditEvents } from "../db/schema";
import { signAccessToken } from "../middleware/auth";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { DELEGABLE_CARD_ROUTES, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { proofForDeviceLogin } from "../services/sessionIssueGate";
import { createSession } from "../services/sessionService";
import {
  AgentMigrationBatchRefusal,
  agentMigrationBatchManifestSha256,
  planAgentMigrationBatch,
  withdrawAgentMigrationBatch,
} from "../services/agentMigrationBatch";
import { createApiTest } from "../test/integration/apiTest";
import { formatAgentMigrationRunningWorkersWarning } from "@botiverse/raft-shared";
import { planAgentMigrationBatchCard, precheckMark } from "../services/agentMigrationBatchCard";
import { disableBatchFlag, seedBatchWorld, type BatchWorld } from "../test/agentMigrationBatchFixture";
import { signInForTest } from "../test/integration/credentials";

const test = createApiTest();
const GIB = 1024 ** 3;

async function call(app: { baseUrl: string }, w: BatchWorld, token: string, method: "GET" | "POST", path: string, body?: unknown) {
  const response = await fetch(`${app.baseUrl}/api/agent-migration-batches${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": w.server.id, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await response.json().catch(() => null) as Record<string, any> | null;
  return { status: response.status, body: json ?? {} };
}

async function refusal(promise: Promise<unknown>): Promise<AgentMigrationBatchRefusal> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AgentMigrationBatchRefusal) return err;
    throw err;
  }
  assert.fail("expected a batch refusal");
}

/** Three agents on A, each with a measured workspace (a scan of A). */
async function threeOnA(w: BatchWorld, bytes = GIB) {
  const list = [await w.agent("a1", w.A.id), await w.agent("a2", w.A.id), await w.agent("a3", w.A.id)];
  w.state.scans.set(w.A.id, new Map(list.map((agent) => [agent.id, bytes])));
  return list;
}

test("prepare: 1–10 moves, multi-source to multi-target in one card; 11 refused BATCH_TOO_LARGE; duplicates, wrong source, busy agents refused", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const now = new Date();
  const plan = (items: unknown, extra: { expiresInMinutes?: unknown } = {}) => planAgentMigrationBatch({ serverId: w.server.id, preparedByAgentId: w.ops.id, items, now, ...extra });

  // §9.2: A/B → X and C… → Y, seven moves in one card, run in the listed order.
  const onA = [await w.agent("ma", w.A.id), await w.agent("mb", w.A.id), await w.agent("mc", w.A.id)];
  const onB = [await w.agent("md", w.B.id), await w.agent("me", w.B.id), await w.agent("mf", w.B.id), await w.agent("mg", w.B.id)];
  const seven = [
    ...onA.map((agent) => ({ agent: `@${agent.name}`, from: w.A.name, to: w.X.name })),
    ...onB.map((agent, i) => ({ agent: agent.name, from: w.B.name, to: i < 2 ? w.X.name : w.Y.name })),
  ];
  const planned = await plan(seven);
  assert.equal(planned.manifest.items.length, 7);
  assert.deepEqual(planned.manifest.items.map((item) => item.agentId), [...onA, ...onB].map((agent) => agent.id));
  assert.equal(planned.manifestSha256, agentMigrationBatchManifestSha256(planned.manifest));
  assert.equal(planned.expiresAt.getTime() - now.getTime(), 60 * 60_000, "60 minutes by default");

  const eleven = Array.from({ length: 11 }, (_, i) => ({ agent: `x${i}`, from: w.A.name, to: w.X.name }));
  const tooLarge = await refusal(plan(eleven));
  assert.equal(tooLarge.code, "BATCH_TOO_LARGE");
  assert.equal(tooLarge.details?.maxItems, 10);
  assert.equal((await refusal(plan([]))).code, "BATCH_INVALID");
  assert.equal((await refusal(plan(seven.slice(0, 1), { expiresInMinutes: 5 }))).code, "BATCH_INVALID");
  assert.equal((await refusal(plan(seven.slice(0, 1), { expiresInMinutes: 1441 }))).code, "BATCH_INVALID");
  assert.equal((await refusal(plan([seven[0], seven[0]]))).code, "BATCH_DUPLICATE_AGENT");
  const mismatch = await refusal(plan([{ agent: onA[0]!.name, from: w.B.name, to: w.X.name }]));
  assert.equal(mismatch.code, "BATCH_SOURCE_MISMATCH");
  assert.equal((await refusal(plan([{ agent: onA[0]!.name, from: w.A.name, to: w.A.name }]))).code, "TARGET_COMPUTER_MATCHES_SOURCE");
  assert.equal((await refusal(plan([{ agent: onA[0]!.name, from: w.A.name, to: "nowhere" }]))).code, "TARGET_COMPUTER_NOT_IN_SERVER");

  // One active batch per agent: a pending card holds its agents; once it expires or is withdrawn, they are free.
  const held = await w.prepare(seven.slice(0, 2));
  const busy = await refusal(plan([seven[1]!]));
  assert.equal(busy.code, "BATCH_AGENT_IN_OTHER_BATCH");
  assert.equal(busy.details?.batchId, held.id);
  await withdrawAgentMigrationBatch({ serverId: w.server.id, batchId: held.id, actor: { type: "agent", id: w.ops.id }, now: new Date() });
  assert.equal((await plan([seven[1]!])).manifest.items.length, 1);
  const items = await getDb().select().from(agentMigrationBatchItems).where(eq(agentMigrationBatchItems.batchId, held.id));
  assert.deepEqual(items.map((item) => item.state), ["skipped", "skipped"], "a withdrawn card's items hold no agent");

  const [prepared] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.eventType, "agent.migration_batch_prepared"), eq(integrationAuditEvents.targetId, held.id)));
  assert.equal(prepared?.actorType, "agent");
  assert.equal(prepared?.actorId, w.ops.id);

  // Behind the flag: off, prepare is refused.
  await disableBatchFlag();
  assert.equal((await refusal(plan(seven.slice(2, 3)))).code, "FEATURE_DISABLED");
});

test("GET: members who can read the card's conversation see the live checks; anyone else 404", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1, a2] = await threeOnA(w);
  const batch = await w.prepare([a1!, a2!].map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })));

  const seen = await call(app, w, w.memberToken, "GET", `/${batch.id}`);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.batch.state, "pending");
  assert.equal(seen.body.batch.manifestSha256, batch.manifestSha256);
  assert.equal(seen.body.precheck.items.length, 2);
  // A plain member may not move agents they did not create: shown per item, before they try.
  assert.ok(seen.body.precheck.items.every((item: any) => item.checks.find((check: any) => check.check === "permission").status === "fail"));
  const owner = await call(app, w, w.ownerToken, "GET", `/${batch.id}`);
  assert.equal(owner.body.precheck.ok, true, JSON.stringify(owner.body.precheck));

  assert.equal((await call(app, w, w.outsiderToken, "GET", `/${batch.id}`)).status, 404, "a member outside the card's conversation");
  assert.equal((await call(app, w, w.ownerToken, "GET", `/${randomUUID()}`)).status, 404);
  await disableBatchFlag();
  const off = await call(app, w, w.ownerToken, "GET", `/${batch.id}`);
  assert.equal(off.status, 404);
  assert.equal(off.body.code, "FEATURE_DISABLED");
});

test("checks: per-target disk adds up (each fits alone, together not), unmeasured workspace, offline target, unverified runtime — each blocks and names its move", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const list = await threeOnA(w, 3 * GIB);
  const other = await w.agent("b1", w.B.id);
  w.state.scans.set(w.B.id, new Map([[other.id, GIB]]));
  // X: 15 GiB free of 100; headroom 5 GiB. One 3 GiB move fits (8 needed); three need 14… and a fourth to Y is apart.
  w.state.disk.set(w.X.id, { availableBytes: 12 * GIB, totalBytes: 100 * GIB });
  const batch = await w.prepare([
    ...list.map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })),
    { agent: other.name, from: w.B.name, to: w.Y.name },
  ]);
  const confirm = () => call(app, w, w.ownerToken, "POST", `/${batch.id}/confirm`, { manifestSha256: batch.manifestSha256 });

  // §9.1: three moves that each fit alone (3 + 5 ≤ 12) but not together (9 + 5 > 12).
  let answer = await confirm();
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "BATCH_PRECHECK_FAILED");
  const disk = (item: any) => item.checks.find((check: any) => check.check === "target_disk");
  const items = answer.body.details.precheck.items;
  assert.deepEqual(items.map((item: any) => item.ok), [false, false, false, true]);
  for (const item of items.slice(0, 3)) {
    assert.equal(disk(item).code, "MIGRATION_TARGET_DISK_FULL");
    assert.equal(disk(item).details.aggregated, true);
    assert.equal(disk(item).details.workspaceBytes, 9 * GIB);
  }
  w.state.disk.set(w.X.id, { availableBytes: 20 * GIB, totalBytes: 100 * GIB });

  // §9.5: a move with no measured size whose live measure fails blocks its target, never counted as 0.
  w.state.scans.delete(w.B.id);
  answer = await confirm();
  assert.equal(answer.body.code, "BATCH_PRECHECK_FAILED");
  const unmeasured = answer.body.details.precheck.items[3];
  assert.equal(unmeasured.checks.find((check: any) => check.check === "workspace_size").code, "WORKSPACE_SIZE_UNKNOWN");
  assert.equal(disk(unmeasured).code, "WORKSPACE_SIZE_UNKNOWN");
  assert.deepEqual(answer.body.details.precheck.items.slice(0, 3).map((item: any) => item.ok), [true, true, true]);
  w.state.scans.set(w.B.id, new Map([[other.id, GIB]]));

  // §9.3: an offline target.
  w.state.offline.add(w.Y.id);
  answer = await confirm();
  assert.equal(answer.body.details.precheck.items[3].checks.find((check: any) => check.check === "target_online").code, "TARGET_COMPUTER_OFFLINE");
  w.state.offline.delete(w.Y.id);

  // Q2: a runtime the target could not verify blocks the batch (moved on its own instead).
  w.state.preflight = null;
  answer = await confirm();
  assert.equal(answer.body.code, "BATCH_PRECHECK_FAILED");
  assert.ok(answer.body.details.precheck.items.every((item: any) => item.checks.find((check: any) => check.check === "runtime").code === "TARGET_RUNTIME_UNVERIFIED"));
  w.state.preflight = { kind: "needs_login" };
  answer = await confirm();
  assert.equal(answer.body.details.precheck.items[0].checks.find((check: any) => check.check === "runtime").code, "TARGET_RUNTIME_NOT_READY");
  w.state.preflight = { kind: "usable" };

  answer = await confirm();
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  assert.equal(answer.body.state, "running");
});

test("workspace size: a live measure of the source first, what its last move packed (months ago) only when the source cannot be measured, neither → WORKSPACE_SIZE_UNKNOWN", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1] = await threeOnA(w);
  // It came to A from B months ago, packing 7 GiB then; A measures 1 GiB now.
  const longAgo = new Date(Date.now() - 120 * 24 * 60 * 60_000);
  await getDb().execute(sql`ALTER TABLE agent_migrations DISABLE TRIGGER agent_migration_completed_receipt_required`);
  try {
    await getDb().insert(agentMigrations).values({
      serverId: w.server.id, agentId: a1!.id, sourceMachineId: w.B.id, targetMachineId: w.A.id, targetKind: "computer",
      sourceMachineNameSnapshot: w.B.name, targetMachineNameSnapshot: w.A.name, state: "completed", initiatedByUserId: w.owner.id,
      contractVersion: 2, grantKey: `batch-size:${randomUUID()}`, prepDeadlineAt: longAgo, transferDeadlineAt: longAgo, arrivalDeadlineAt: longAgo,
      transferSummary: {
        includedFileCount: 10, includedBytes: 7 * GIB, excludedRegenerableCount: 0,
        excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
        keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
      },
      createdAt: longAgo, arrivedAt: longAgo, completedAt: longAgo,
    });
  } finally {
    await getDb().execute(sql`ALTER TABLE agent_migrations ENABLE TRIGGER agent_migration_completed_receipt_required`);
  }
  const batch = await w.prepare([{ agent: a1!.name, from: w.A.name, to: w.X.name }]);
  const size = async () => {
    const seen = await call(app, w, w.ownerToken, "GET", `/${batch.id}`);
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    return seen.body.precheck.items[0].checks.find((check: any) => check.check === "workspace_size");
  };
  assert.deepEqual((await size()).details, { bytes: GIB }, "the fresh measure wins over the old packed size");
  w.state.scans.delete(w.A.id);
  assert.deepEqual((await size()).details, { bytes: 7 * GIB }, "the source cannot be measured: the last packed size");
  await getDb().delete(agentMigrations).where(eq(agentMigrations.agentId, a1!.id));
  assert.equal((await size()).code, "WORKSPACE_SIZE_UNKNOWN");
});

test("workspace size: the precheck asks each source to measure only the batch's agents on it (#wg-agent-migration:#41)", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1, a2, notMoving] = await threeOnA(w);
  const onB = await w.agent("b1", w.B.id);
  w.state.scans.set(w.B.id, new Map([[onB.id, GIB]]));
  const batch = await w.prepare([
    { agent: a1!.name, from: w.A.name, to: w.X.name },
    { agent: onB.name, from: w.B.name, to: w.X.name },
    { agent: a2!.name, from: w.A.name, to: w.Y.name },
  ]);
  w.state.scanRequests.length = 0;
  const seen = await call(app, w, w.ownerToken, "GET", `/${batch.id}`);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  // One scan per source, naming only its moving agents; the agent staying on A is not measured.
  assert.deepEqual(
    w.state.scanRequests.map((request) => [request.machineId, [...(request.agentIds ?? [])].sort()]).sort(),
    [[w.A.id, [a1!.id, a2!.id].sort()], [w.B.id, [onB.id]]].sort(),
  );
  assert.ok(!w.state.scanRequests.some((request) => request.agentIds?.includes(notMoving!.id)));
  assert.deepEqual(seen.body.precheck.items.map((item: any) => item.checks.find((check: any) => check.check === "workspace_size").details), [{ bytes: GIB }, { bytes: GIB }, { bytes: GIB }]);
});

test("running Workers: a `workers_running` warn names them (a conversation only to a reader of it), never blocks, and the card's mark stays pass", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1, a2] = await threeOnA(w);
  w.state.scans.set(w.A.id, new Map([[a1!.id, GIB], [a2!.id, GIB], [w.ops.id, GIB]]));
  // The ops channel (the owner reads it, the ops agent is in it) and a conversation nobody can resolve.
  const readable = `#${w.channel.name}`;
  w.state.runningWorkers.set(w.ops.id, [{ id: "w1", conversation: readable }, { id: "w2", conversation: "#nowhere:#9" }]);
  w.state.runningWorkers.set(a1!.id, [{ id: "w3", conversation: "#nowhere:#7" }]);
  const batch = await w.prepare([w.ops, a1!, a2!].map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })));

  const seen = await call(app, w, w.ownerToken, "GET", `/${batch.id}`);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.precheck.ok, true, "a warning never blocks");
  const warnOf = (index: number) => seen.body.precheck.items[index].checks.find((check: any) => check.check === "workers_running");
  const ops = warnOf(0);
  assert.equal(ops.status, "warn");
  assert.deepEqual(ops.details.workers, [{ id: "w1", conversation: readable }, { id: "w2", conversation: null }]);
  assert.equal(ops.message, formatAgentMigrationRunningWorkersWarning([{ id: "w1", conversation: readable }, { id: "w2", conversation: null }]));
  assert.match(ops.message, /^2 Workers are running: w1 \(#ops-[0-9a-f]+\), w2\. Moving ends them and cuts off their unfinished turn;/u);
  assert.deepEqual(warnOf(1).details.workers, [{ id: "w3", conversation: null }], "a conversation the viewer cannot read is not named");
  assert.equal(warnOf(2), undefined, "no Workers: no check");
  assert.ok(seen.body.precheck.items.every((item: any) => item.ok));

  // The card's mark at prepare (no viewer): pass, and the warning names no conversation.
  const a4 = await w.agent("a4", w.A.id);
  w.state.scans.set(w.A.id, new Map([[a1!.id, GIB], [a2!.id, GIB], [w.ops.id, GIB], [a4.id, GIB]]));
  w.state.runningWorkers.set(a4.id, [{ id: "w5", conversation: readable }]);
  const plan = await planAgentMigrationBatchCard({
    serverId: w.server.id, requesterAgentId: w.ops.id, orchestrator: w.orchestrator, now: new Date(),
    action: { type: "agent:migrate_batch", items: [{ agent: a4.name, from: w.A.name, to: w.Y.name }] },
  });
  const checks = plan.precheck.items[0]!.checks;
  assert.deepEqual(checks.find((check) => check.check === "workers_running")?.details, { workers: [{ id: "w5", conversation: null }] });
  // Prepare does not ask the target (runtime `unverified`): the mark is what the other checks make it, the warning adds nothing.
  const without = { ...plan.precheck.items[0]!, checks: checks.filter((check) => check.check !== "workers_running") };
  assert.deepEqual(precheckMark(plan.precheck.items[0]!), precheckMark(without));
  const passing = { ...plan.precheck.items[0]!, checks: checks.map((check) => (check.check === "runtime" ? { check: "runtime" as const, status: "pass" as const } : check)) };
  assert.deepEqual(precheckMark(passing), { precheck: "pass" }, "a warn is settled");
});

test("confirm: a person's own session only (BATCH_CONFIRM_HUMAN_ONLY), migrateAgents on every move, the list shown, live, once", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1, a2, a3] = await threeOnA(w);
  const batch = await w.prepare([a1!, a2!].map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })));
  const body = { manifestSha256: batch.manifestSha256 };

  // §9.6: an agent's key (the CLI's, a Worker's) never confirms, the preparer's included.
  const { apiKey } = await mintAgentCredential({ agentId: w.ops.id, scopes: ["read", "send", "server"], name: "ops-key", issuedVia: "computer", createdByUserId: null });
  const byAgent = await call(app, w, apiKey, "POST", `/${batch.id}/confirm`, body);
  assert.equal(byAgent.status, 403);
  assert.equal(byAgent.body.code, "BATCH_CONFIRM_HUMAN_ONLY");
  // The refusal ends in a step: the person confirms; the withdraw by its form (this refusal runs before the batch is read).
  assert.equal(byAgent.body.suggestedNextAction, "Ask the person the card names to open it and confirm. If you prepared this card, take it back with: raft action withdraw --message <card message id>");

  const byMember = await call(app, w, w.memberToken, "POST", `/${batch.id}/confirm`, body);
  assert.equal(byMember.status, 403);
  assert.equal(byMember.body.code, "BATCH_PERMISSION_DENIED");
  assert.deepEqual(byMember.body.details.items, [0, 1]);
  assert.equal((await call(app, w, w.outsiderToken, "POST", `/${batch.id}/confirm`, body)).status, 404);

  const stale = await call(app, w, w.ownerToken, "POST", `/${batch.id}/confirm`, { manifestSha256: "0".repeat(64) });
  assert.equal(stale.body.code, "BATCH_MANIFEST_STALE");

  // §9.3: an agent moved elsewhere since the card: stale, prepare again.
  await getDb().update(agents).set({ machineId: w.B.id }).where(eq(agents.id, a2!.id));
  const moved = await call(app, w, w.ownerToken, "POST", `/${batch.id}/confirm`, body);
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, "BATCH_MANIFEST_STALE");
  assert.equal(moved.body.details.precheck.items[1].checks.find((check: any) => check.check === "source_matches").status, "fail");
  await getDb().update(agents).set({ machineId: w.A.id }).where(eq(agents.id, a2!.id));

  // Two confirmations at once: one wins.
  const [first, second] = await Promise.all([
    call(app, w, w.ownerToken, "POST", `/${batch.id}/confirm`, body),
    call(app, w, w.adminToken, "POST", `/${batch.id}/confirm`, body),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [202, 409]);
  assert.equal([first, second].find((answer) => answer.status === 409)?.body.code, "BATCH_NOT_PENDING");
  const [row] = await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batch.id));
  assert.equal(row?.state, "running");
  assert.ok(row?.confirmedByUserId === w.owner.id || row?.confirmedByUserId === w.admin.id);
  const [confirmed] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.eventType, "agent.migration_batch_confirmed"), eq(integrationAuditEvents.targetId, batch.id)));
  // §9.1 audit: the person who confirmed and the agent that prepared, both on record.
  assert.equal(confirmed?.actorType, "human");
  assert.equal(confirmed?.actorId, row?.confirmedByUserId);
  assert.equal(confirmed?.requesterType, "agent");
  assert.equal(confirmed?.requesterId, w.ops.id);
  assert.equal(row?.preparedByAgentId, w.ops.id);

  // §9.3: past its expiry it cannot be confirmed.
  const late = await w.prepare([{ agent: a3!.name, from: w.A.name, to: w.X.name }], { expiresInMinutes: 10, now: new Date(Date.now() - 11 * 60_000) });
  const expired = await call(app, w, w.ownerToken, "POST", `/${late.id}/confirm`, { manifestSha256: late.manifestSha256 });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.code, "BATCH_EXPIRED");
});

test("withdraw: the preparing agent or a server owner or admin only", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const [a1] = await threeOnA(w);
  const batch = await w.prepare([{ agent: a1!.name, from: w.A.name, to: w.X.name }]);
  const withdraw = (actor: { type: "agent" | "user"; id: string }) => withdrawAgentMigrationBatch({ serverId: w.server.id, batchId: batch.id, actor, now: new Date() });
  const other = await w.agent("other-ops", w.B.id);
  assert.equal((await refusal(withdraw({ type: "agent", id: other.id }))).code, "BATCH_WITHDRAW_FORBIDDEN");
  assert.equal((await refusal(withdraw({ type: "user", id: w.member.id }))).status, 403);
  assert.equal((await withdraw({ type: "user", id: w.admin.id })).state, "cancelled");
  assert.equal((await refusal(withdraw({ type: "agent", id: w.ops.id }))).code, "BATCH_NOT_PENDING");
});

test("stop: only a person's own session reaches it — an agent's key and a device sign-in are refused before the handler", async ({ app }) => {
  // POST …/stop is cat2 `never` delegable (test/routeAuthorityClassification.ts). Unlike confirm it has no check of
  // its own: requireAuth holds it. An `sk_agent_*` bearer is no person's token (401); a device login's session passes
  // only its own routes; a card runs only routes of DELEGABLE_CARD_ROUTES. These pin that none of them lets a non-person stop a batch.
  const w = await seedBatchWorld(app);
  const [a1, a2] = await threeOnA(w);
  const batch = await w.prepare([a1!, a2!].map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })));
  const confirmed = await call(app, w, w.ownerToken, "POST", `/${batch.id}/confirm`, { manifestSha256: batch.manifestSha256 });
  assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
  const stopPath = `/api/agent-migration-batches/${batch.id}/stop`;
  assert.equal(DELEGABLE_CARD_ROUTES["POST /api/agent-migration-batches/:batchId/stop" as DelegableRouteKey], undefined, "not a route a card may run");

  // The preparing agent's own key (the CLI's, a Worker's).
  const { apiKey: opsKey } = await mintAgentCredential({ agentId: w.ops.id, scopes: ["read", "send", "server"], name: "ops-key", issuedVia: "computer", createdByUserId: null });
  // The confirmer's device login (the CLI's sign-in as a person).
  const web = await signInForTest(w.owner.id);
  const device = await createSession(await proofForDeviceLogin(w.owner.id, web.familyId), undefined, { scope: "device" });
  const deviceToken = signAccessToken(w.owner.id, device.familyId);

  const refused = [
    ["agent key", opsKey, 401, "auth_required"],
    ["device session", deviceToken, 403, "device_session_not_allowed"],
  ] as const;
  for (const [name, token, status, code] of refused) {
    const answer = await call(app, w, token, "POST", `/${batch.id}/stop`);
    assert.deepEqual([answer.status, answer.body.code], [status, code], `${name}: ${JSON.stringify(answer.body)}`);
  }
  const [row] = await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batch.id));
  assert.equal(row?.stoppedByUserId, null, "nothing stopped it");
  assert.deepEqual((await getDb().select().from(agentMigrationBatchItems).where(eq(agentMigrationBatchItems.batchId, batch.id))).map((item) => item.state), ["pending", "pending"]);

  // The person themself, signed in on the web.
  const stopped = await call(app, w, w.ownerToken, "POST", `/${batch.id}/stop`);
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
  const [after] = await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batch.id));
  assert.equal(after?.stoppedByUserId, w.owner.id);
});
