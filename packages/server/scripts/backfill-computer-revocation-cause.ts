#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * One-time backfill (#603): record why each Computer revoked before #603 was
 * revoked, from its `computer.key_revoked` audit row.
 *
 * Since #603 every revoke writes `computers.revoked_via`,
 * `revoked_subject_user_id` and `revoked_operation_id` (and
 * `revoked_by_user_id`) in the same UPDATE as `revoked_at`, through
 * services/computerRevocationCause.ts. Rows revoked earlier have
 * `revoked_via` NULL, and the Computer page says only that the key was
 * revoked. This maps each such row's audit row through the same function:
 *
 *   - `via` web / revoke_link / detach / member_removed (with its
 *     departureReason) / member_removed_by_admin / web_session_revoked /
 *     approver_session_revoked (with its trigger), as revokeComputerKeyInTransaction
 *     audits them. A web-session or approver revoke names no one (the audit
 *     row does not say whose session it was). With the account-deletion
 *     trigger it is `account_deleted`, naming the machine's registrant only
 *     when the registrant's own deletion matches it (a deletion request of
 *     theirs asked by then and not cancelled before it, or their account
 *     retired since): accountDeletion/requests.ts revoked the Computers of the
 *     deleting person's own machines that way, but the same trigger also
 *     revokes a Computer that person's web session adopted from someone else,
 *     whose registrant did not delete anything. Otherwise it names no one;
 *   - `reason: device_login_revoked` (deviceSessionKeys.ts): the session's person
 *     is the audit row's subject;
 *   - `reason: setup_reset` (serverSetupStateService.ts): the owner is its actor.
 *
 * The attacher a departure names is the row's attached_by_user_id; the
 * operation id is the audit row's `operationId`; an existing
 * revoked_by_user_id is kept. A row with no audit row, or one this does not
 * recognize, stays NULL (`_UNMAPPED`) and keeps the generic copy.
 *
 * Idempotent: it only writes rows whose revoked_via is still NULL, re-checked
 * in the UPDATE; a re-run finds only the unmapped ones.
 *
 * Usage (defaults to dry-run: one line per row, writes nothing):
 *   DATABASE_URL=<replica url> pnpm --filter @botiverse/raft-server ops:backfill-computer-revocation-cause -- \
 *     --environment production [--dry-run | --count]
 *   DATABASE_URL=<primary url> pnpm --filter @botiverse/raft-server ops:backfill-computer-revocation-cause -- \
 *     --environment production --apply --approval-reference <Raft message link> --run-id <id> [--batch 100] [--sleep-ms 200]
 * In production a dry-run or count refuses a primary (pg_is_in_recovery()
 * must be true) and --apply refuses a replica. Runbook:
 * docs/operations/computer-revocation-cause-backfill.md.
 *
 * Output: [COMPUTER_REVOCATION_BACKFILL_START]; with --dry-run or --apply one
 * _ROW line per mapped row and one _UNMAPPED line per row it cannot map;
 * _TOTAL (rows, mapped, unmapped, per via); with --apply one _UPDATED line
 * per batch; then _DONE (JSON).
 */
import "dotenv/config";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { ComputerRevokedVia } from "@botiverse/raft-shared";
import { closeDatabase, getDb, initDatabase } from "../src/db/index";
import { accountDeletionRequests, computers, integrationAuditEvents, machines, users } from "../src/db/schema";
import { computerRevocationCauseOf, type ComputerRevocationFact } from "../src/services/computerRevocationCause";

const TAG = "COMPUTER_REVOCATION_BACKFILL";

const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** One `computer.key_revoked` audit row, as the mapping reads it. */
export interface RevokeAuditRow {
  actorType: string;
  actorId: string | null;
  subjectId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

/**
 * The fact an older audit row describes, or why it describes none.
 * `deletingRegistrantUserId`: the Computer's machine's registrant, only when their own account
 * deletion matches this audit row (registrantDeletionMatches); otherwise null.
 */
export function revocationFactFromAudit(audit: RevokeAuditRow, deletingRegistrantUserId: string | null): ComputerRevocationFact | null {
  const meta = audit.metadata;
  const human = audit.actorType === "human" ? audit.actorId : null;
  switch (meta.via) {
    case "web": return human ? { via: "web", userId: human } : null;
    case "revoke_link": return { via: "revoke_link" };
    case "detach": return { via: "detach" };
    case "member_removed": return { via: "member_removed", actorUserId: human, departureReason: str(meta.departureReason) };
    case "member_removed_by_admin": return { via: "member_removed_by_admin", actorUserId: human };
    case "web_session_revoked":
    case "approver_session_revoked": {
      const trigger = str(meta.trigger);
      // Only the account-deletion trigger's own-machine revoke says whose it was: the machine's registrant.
      const sessionUserId = meta.via === "web_session_revoked" && trigger === "account_deletion_requested" ? deletingRegistrantUserId : null;
      return { via: meta.via, trigger, sessionUserId };
    }
    default:
      break;
  }
  if (meta.reason === "device_login_revoked") return { via: "device_login_revoked", sessionUserId: audit.subjectId };
  if (meta.reason === "setup_reset") return { via: "setup_reset", actorUserId: human };
  return null;
}

export interface BackfillRow {
  computerId: string;
  serverId: string;
  via: ComputerRevokedVia;
  byUserId: string | null;
  subjectUserId: string | null;
  operationId: string | null;
}

export interface Plan {
  rows: BackfillRow[];
  unmapped: Array<{ computerId: string; serverId: string; reason: "no_audit_row" | "unknown_audit_row" }>;
}

const isAccountDeletionRevoke = (audit: RevokeAuditRow): boolean =>
  audit.metadata.via === "web_session_revoked" && audit.metadata.trigger === "account_deletion_requested";

/** Clock skew allowed between a deletion request's time and its revoke's audit row. */
const DELETION_MATCH_SKEW_MS = 60_000;

/**
 * Whether the registrant's own account deletion is what this revoke went
 * with: a deletion request of theirs asked by then (the revoke runs when it
 * is asked, and again at its cleanup) and not cancelled before it, or their
 * account retired at or after it.
 */
export async function registrantDeletionMatches(userId: string, revokedAt: Date): Promise<boolean> {
  const by = new Date(revokedAt.getTime() + DELETION_MATCH_SKEW_MS);
  const since = new Date(revokedAt.getTime() - DELETION_MATCH_SKEW_MS);
  const [request] = await getDb()
    .select({ id: accountDeletionRequests.id })
    .from(accountDeletionRequests)
    .where(and(
      eq(accountDeletionRequests.userId, userId),
      lte(accountDeletionRequests.requestedAt, by),
      or(isNull(accountDeletionRequests.cancelledAt), gte(accountDeletionRequests.cancelledAt, since)),
    ))
    .limit(1);
  if (request) return true;
  const [retired] = await getDb()
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), gte(users.retiredAt, since)))
    .limit(1);
  return Boolean(retired);
}

/** Every revoked Computer with no recorded cause, mapped from its first `computer.key_revoked` audit row. */
export async function planBackfill(): Promise<Plan> {
  const db = getDb();
  const pending = await db
    .select({
      id: computers.id,
      serverId: computers.serverId,
      attachedByUserId: computers.attachedByUserId,
      revokedByUserId: computers.revokedByUserId,
      registrantUserId: machines.userId,
    })
    .from(computers)
    .leftJoin(machines, eq(machines.id, computers.machineId))
    .where(and(isNotNull(computers.revokedAt), isNull(computers.revokedVia)))
    .orderBy(asc(computers.id));
  const plan: Plan = { rows: [], unmapped: [] };
  if (pending.length === 0) return plan;
  const audits = new Map<string, RevokeAuditRow>();
  for (let i = 0; i < pending.length; i += 500) {
    const ids = pending.slice(i, i + 500).map((row) => row.id);
    const events = await db
      .select({
        targetId: integrationAuditEvents.targetId,
        actorType: integrationAuditEvents.actorType,
        actorId: integrationAuditEvents.actorId,
        subjectId: integrationAuditEvents.subjectId,
        metadata: integrationAuditEvents.metadata,
        createdAt: integrationAuditEvents.createdAt,
      })
      .from(integrationAuditEvents)
      .where(and(
        eq(integrationAuditEvents.eventType, "computer.key_revoked"),
        eq(integrationAuditEvents.targetType, "computer"),
        inArray(integrationAuditEvents.targetId, ids),
      ))
      .orderBy(asc(integrationAuditEvents.createdAt));
    // The first one: a key is revoked once; a later repair audits nothing for it.
    for (const event of events) if (event.targetId && !audits.has(event.targetId)) audits.set(event.targetId, event);
  }
  for (const row of pending) {
    const audit = audits.get(row.id);
    if (!audit) {
      plan.unmapped.push({ computerId: row.id, serverId: row.serverId, reason: "no_audit_row" });
      continue;
    }
    const deleting = row.registrantUserId && isAccountDeletionRevoke(audit) && await registrantDeletionMatches(row.registrantUserId, audit.createdAt)
      ? row.registrantUserId
      : null;
    const fact = revocationFactFromAudit(audit, deleting);
    if (!fact) {
      plan.unmapped.push({ computerId: row.id, serverId: row.serverId, reason: "unknown_audit_row" });
      continue;
    }
    const cause = computerRevocationCauseOf(fact);
    plan.rows.push({
      computerId: row.id,
      serverId: row.serverId,
      via: cause.via,
      byUserId: row.revokedByUserId ?? cause.byUserId,
      subjectUserId: cause.subject === "attacher" ? row.attachedByUserId : cause.subject.userId,
      operationId: str(audit.metadata.operationId),
    });
  }
  return plan;
}

/** Writes one row's cause, only if it is still unrecorded. True when it wrote. */
async function writeRow(row: BackfillRow): Promise<boolean> {
  const updated = await getDb()
    .update(computers)
    .set({ revokedVia: row.via, revokedByUserId: row.byUserId, revokedSubjectUserId: row.subjectUserId, revokedOperationId: row.operationId })
    .where(and(eq(computers.id, row.computerId), isNotNull(computers.revokedAt), isNull(computers.revokedVia)))
    .returning({ id: computers.id });
  return updated.length > 0;
}

export type Mode = "dry-run" | "count" | "apply";

export interface RunOptions {
  mode: Mode;
  batchSize: number;
  sleepMs: number;
  log: (line: string) => void;
}

export interface RunResult {
  rows: number;
  mapped: number;
  unmapped: number;
  byVia: Record<string, number>;
  updated: number;
}

export async function run(options: RunOptions): Promise<RunResult> {
  const plan = await planBackfill();
  const byVia: Record<string, number> = {};
  for (const row of plan.rows) byVia[row.via] = (byVia[row.via] ?? 0) + 1;
  if (options.mode !== "count") {
    for (const row of plan.rows) {
      options.log(`[${TAG}_ROW] computer=${row.computerId} server=${row.serverId} via=${row.via} by=${row.byUserId ?? "-"} subject=${row.subjectUserId ?? "-"} operation=${row.operationId ?? "-"}`);
    }
    for (const row of plan.unmapped) options.log(`[${TAG}_UNMAPPED] computer=${row.computerId} server=${row.serverId} reason=${row.reason}`);
  }
  options.log(`[${TAG}_TOTAL] rows=${plan.rows.length + plan.unmapped.length} mapped=${plan.rows.length} unmapped=${plan.unmapped.length} by_via=${JSON.stringify(byVia)}`);
  let updated = 0;
  if (options.mode === "apply") {
    for (let i = 0; i < plan.rows.length; i += options.batchSize) {
      const batch = plan.rows.slice(i, i + options.batchSize);
      let wrote = 0;
      for (const row of batch) if (await writeRow(row)) wrote += 1;
      updated += wrote;
      options.log(`[${TAG}_UPDATED] batch=${i / options.batchSize + 1} rows=${batch.length} written=${wrote}`);
      if (i + options.batchSize < plan.rows.length && options.sleepMs > 0) await sleep(options.sleepMs);
    }
  }
  return { rows: plan.rows.length + plan.unmapped.length, mapped: plan.rows.length, unmapped: plan.unmapped.length, byVia, updated };
}

type Environment = "local" | "staging" | "production";

export interface CliOptions {
  environment: Environment;
  mode: Mode;
  approvalReference: string | null;
  runId: string | null;
  batchSize: number;
  sleepMs: number;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let environment: string | null = null;
  const options = { mode: "dry-run" as Mode, approvalReference: null as string | null, runId: null as string | null, batchSize: 100, sleepMs: 200 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "--environment") environment = argv[++i] ?? "";
    else if (arg === "--dry-run") options.mode = "dry-run";
    else if (arg === "--count") options.mode = "count";
    else if (arg === "--apply") options.mode = "apply";
    else if (arg === "--approval-reference") options.approvalReference = argv[++i] ?? "";
    else if (arg === "--run-id") options.runId = argv[++i] ?? "";
    else if (arg === "--batch") options.batchSize = Number(argv[++i]);
    else if (arg === "--sleep-ms") options.sleepMs = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (environment !== "local" && environment !== "staging" && environment !== "production") {
    throw new Error("--environment must be local, staging or production");
  }
  const apply = options.mode === "apply";
  if (apply && !options.approvalReference?.trim()) throw new Error("--apply requires --approval-reference <the human approval message>");
  if (apply && !/^[A-Za-z0-9._:-]{1,100}$/.test(options.runId ?? "")) throw new Error("--apply requires --run-id <id> ([A-Za-z0-9._:-], at most 100)");
  if (!apply && (options.approvalReference !== null || options.runId !== null)) throw new Error("--approval-reference and --run-id are only for --apply");
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 1000) throw new Error("--batch must be 1..1000");
  if (!Number.isInteger(options.sleepMs) || options.sleepMs < 0 || options.sleepMs > 60_000) throw new Error("--sleep-ms must be 0..60000");
  return { environment, ...options };
}

/** Production reads go to a replica; production writes to the primary. */
export function checkEndpoint(environment: Environment, mode: Mode, inRecovery: boolean): string | null {
  if (environment !== "production") return null;
  if (mode !== "apply" && !inRecovery) return `a production ${mode} reads a replica: DATABASE_URL is a primary`;
  if (mode === "apply" && inRecovery) return "--apply writes to the primary: DATABASE_URL is a replica";
  return null;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  await initDatabase(databaseUrl, undefined, { log: () => {} });
  try {
    const { rows: [endpoint] } = await getDb().execute<{ replica: boolean }>(sql`SELECT pg_is_in_recovery() AS replica`);
    const refusal = checkEndpoint(options.environment, options.mode, endpoint?.replica === true);
    if (refusal) throw new Error(refusal);
    console.log(`[${TAG}_START] ${JSON.stringify({
      mode: options.mode, environment: options.environment, replica: endpoint?.replica ?? null,
      approvalReference: options.approvalReference, runId: options.runId, batch: options.batchSize, sleepMs: options.sleepMs,
      startedAt: new Date().toISOString(),
    })}`);
    const result = await run({ mode: options.mode, batchSize: options.batchSize, sleepMs: options.sleepMs, log: (line) => console.log(line) });
    console.log(`[${TAG}_DONE] ${JSON.stringify({ mode: options.mode, runId: options.runId, ...result })}`);
    if (options.mode !== "apply") console.log(`${options.mode}; pass --apply --approval-reference <message> --run-id <id> to write`);
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
