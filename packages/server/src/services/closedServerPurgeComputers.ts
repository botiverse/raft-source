// Closed-server purge, the Computers step: a purged server's Computers (its
// `daemons` rows, the machines) deleted the way the app's "Delete Computer"
// and account deletion delete them, through machineService.deleteMachine, so
// a closed server's machine key and the runner credentials its machines
// minted stop working (production 2026-12-07: a server purged that morning
// still had a Computer with a live key).
//
// Who: servers whose purge is `done` (purged_at set) and that still have a
// machine or a live Computer key with no machine (below). A server purged in a run reaches `done` in that run's delete loop
// and is swept right after it in the same run; a server purged before this
// step existed is swept by the next run. The run (closedServerPurge.ts) reaches
// a server only while the `closed_server_purge` flag gives it `delete` from a
// rule naming it (`server_rule`), exactly as the delete's own rule: a `done`
// server whose rule was removed is not touched. The flag is evaluated again
// right before the claim and before every Computer.
//
// Lease and guards: the server is claimed with the purge's own lease
// (purge_lease_until / purge_lease_token: SKIP LOCKED, released at the end),
// every Computer is one short transaction under SET LOCAL lock_timeout 2s and
// statement_timeout 10s that first re-checks, under the server row's lock,
// that the lease is still this run's and the server still `done` and
// eligible; before every Computer the run's guards (budget, quiet times, CDC
// slot, RisingWave) are checked, as before every delete batch.
//
// Per Computer, in that transaction (account deletion's delete_computers):
// the agents still bound to it are unbound and stopped (their runner
// credentials revoked: unbindAndStopAgents); runtime-profile rows naming it
// for live agents no longer on it are deleted (a snapshot rebuilt at the
// agent's next start elsewhere); then deleteMachine (the Computer credential
// rows on it revoked, `machine_deleted`, and kept for audit; the runner
// credentials it minted revoked; the machine row deleted, and its cascades);
// then an integration audit event `computer.removed` with actor `system`.
// After commit: the revoked agents' streams closed and the machine's live
// connection dropped on every replica (closeDeviceSessionKeys).
//
// Keys with no machine: a `computers` row of the server with machine_id NULL
// that is still live (never linked, or its machine deleted outside
// deleteMachine) is revoked too, after the machines, in the same run, under
// the same rule, guards and lease: revoked_via `server_purged` (shared
// ComputerRevokedVia), revoked_reason `server_purged`, audited
// `computer.key_revoked` with actor `system`. Nothing else goes with it: such
// a key authenticates nothing (findComputerByApiKeyWithReason refuses it,
// `computer_machine_unlinked`, at /daemon/connect and every Computer HTTP
// route), so it holds no connection and can mint no runner credential (a mint
// needs its machine); the runner credentials minted while it had one were
// revoked with that machine (deleteMachine) or deleted with the server's
// agents (server_rows). Revoking it makes the refusal final
// (`computer_revoked`): a key that is only unlinked is one link away from
// working.
//
// Not sent: the owner notices a person's removal sends. The server was closed
// at least 30 days ago and its channels are gone (the notices are posted in
// them), and the run has no socket server or orchestrator; a Computer of a
// closed server is never shown to anyone.
//
// Failure: a Computer that can't be deleted (an agent migration under way to
// or from it, a runtime profile still naming it, any error) is counted
// (`computers_failed`, its error code) and left; the server's other Computers
// go on, and the next run tries it again (the server still has a machine).
// A page of machine-less keys that can't be revoked is counted
// (`computers_keys_failed`) and left to the next run.
// A statement or lock timeout stops this server and ends the run, as a
// timeout in the delete does. Idempotent: a Computer already deleted is not
// listed again.
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { agentRuntimeProfiles, agents, computers, machines, servers } from "../db/schema";
import { errorClassOf } from "../tracing/semanticTrace";
import { unbindAndStopAgents } from "./computerAgents";
import {
  ClosedServerPurgeRunStop,
  closedServerPurgeCutoff,
  closedServerPurgeEligibleSql,
  isPurgeTimeout,
  LOCK_TIMEOUT,
  PURGE_LEASE_MS,
  purgeErrorCodeOf,
  purgeErrorMessageOf,
  sqlstateOf,
  STATEMENT_TIMEOUT,
  type ClosedServerPurgeGuardStop,
  type ClosedServerPurgeRunContext,
} from "./closedServerPurgeDelete";
import { closeDeviceSessionKeys } from "./deviceSessionKeys";
import { computerRevocationCauseOf, computerRevocationColumns } from "./computerRevocationCause";
import { newAuditOperationId, recordIntegrationAuditEvent, serverAuditContextMetadata } from "./integrationAuditService";
import { deleteMachine } from "./machineService";

/** Machines listed at a time for one server. */
const MACHINE_PAGE = 50;
/** Machine-less keys revoked at a time (one transaction). */
const KEY_PAGE = 50;

/** What the revoke records (revoked_reason, and the audit's `reason` and `via`). */
export const CLOSED_SERVER_PURGE_KEY_REVOKED_REASON = "server_purged";

/** A live Computer key of the server with no machine. */
function liveMachinelessKeyOf(serverId: string): SQL {
  return and(eq(computers.serverId, serverId), isNull(computers.machineId), isNull(computers.revokedAt))!;
}

/** A purged server that still has a machine or a live key with no machine: the sweep's candidates and its claim. */
export function closedServerPurgeComputersPendingSql(): SQL {
  return and(
    eq(servers.purgeState, "done"),
    isNotNull(servers.purgedAt),
    or(
      sql`exists (select 1 from ${machines} where ${machines.serverId} = ${servers.id})`,
      sql`exists (select 1 from ${computers} where ${computers.serverId} = ${servers.id} and ${computers.machineId} is null and ${computers.revokedAt} is null)`,
    ),
  )!;
}

/**
 * `swept`: every machine listed was tried (`computers_failed` says how many
 * are left); `timeout`: a Computer's statement or lock timeout (the run
 * ends); `flag_off` / `stopped` (the run's guard) / `lease_lost` /
 * `not_eligible` (reopened, or no longer `done`): this run stops touching it.
 */
export type ClosedServerPurgeComputersOutcome = "swept" | "timeout" | "flag_off" | "stopped" | "lease_lost" | "not_eligible" | "not_claimed";

export interface ClosedServerPurgeComputersResult {
  serverId: ServerId;
  outcome: ClosedServerPurgeComputersOutcome;
  stopReason?: ClosedServerPurgeGuardStop;
  /** The last failed Computer's error (purgeErrorCodeOf: a MachineDeleteConflictError's code; redacted message). */
  errorClass?: string;
  sqlstate?: string;
  errorCode?: string;
  errorMessage?: string;
  /** computers_deleted, computers_failed, computers_agents_unbound, computers_credentials_revoked, computers_keys_revoked, computers_keys_failed. */
  counts: Record<string, number>;
}

class LeaseCheckFailed extends Error {
  constructor(readonly outcome: "lease_lost" | "not_eligible") {
    super(outcome);
  }
}

/** Delete a purged server's Computers as far as this run gets (header). Throws only for an error of the run's own checks. */
export async function deleteClosedServerComputers(ctx: ClosedServerPurgeRunContext, serverId: ServerId): Promise<ClosedServerPurgeComputersResult> {
  const counts: Record<string, number> = { computers_deleted: 0, computers_failed: 0, computers_agents_unbound: 0, computers_credentials_revoked: 0, computers_keys_revoked: 0, computers_keys_failed: 0 };
  const result: ClosedServerPurgeComputersResult = { serverId, outcome: "not_claimed", counts };
  const token = randomUUID();
  if (!(await claim(ctx, serverId, token))) return result;

  try {
    let after: string | null = null;
    for (;;) {
      const cursor: string | null = after;
      const page: Array<{ id: string; name: string }> = await ctx.writer.select({ id: machines.id, name: machines.name }).from(machines)
        .where(and(eq(machines.serverId, serverId), ...(cursor ? [gt(machines.id, cursor)] : [])))
        .orderBy(asc(machines.id))
        .limit(MACHINE_PAGE);
      if (page.length === 0) break;
      after = page[page.length - 1]!.id;
      for (const machine of page) {
        await ctx.beforeBatch();
        if (!(await ctx.stillDelete(serverId))) {
          result.outcome = "flag_off";
          return result;
        }
        let done: { agentIds: string[]; unbound: number; revoked: number } | null;
        try {
          done = await ctx.writer.transaction(async (tx) => {
            await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
            await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
            await holdLease(tx, ctx, serverId, token);
            const [locked] = await tx.select({ id: machines.id }).from(machines)
              .where(and(eq(machines.id, machine.id), eq(machines.serverId, serverId))).for("update");
            if (!locked) return null;
            const unbound = await unbindAndStopAgents(tx, { machineIds: [machine.id], now: ctx.clock() });
            // Only rows naming this Computer, for live agents no longer on it (all of them, after the unbind above).
            await tx.delete(agentRuntimeProfiles).where(and(
              sql`exists (
                select 1 from ${agents}
                where ${agents.id} = ${agentRuntimeProfiles.agentId}
                  and ${agents.deletedAt} is null
                  and (${agents.machineId} is null or ${agents.machineId} <> ${machine.id})
              )`,
              or(
                eq(agentRuntimeProfiles.machineId, machine.id),
                eq(agentRuntimeProfiles.baselineMachineId, machine.id),
                eq(agentRuntimeProfiles.pendingBeforeMachineId, machine.id),
                eq(agentRuntimeProfiles.pendingAfterMachineId, machine.id),
              ),
            ));
            const { revokedCredentialAgentIds } = await deleteMachine(machine.id, { executor: tx });
            await recordIntegrationAuditEvent({
              serverId,
              eventType: "computer.removed",
              outcome: "success",
              source: "system",
              actor: { type: "system" },
              requester: null,
              target: { type: "machine", id: machine.id },
              metadata: { machineId: machine.id, machineName: machine.name },
            }, tx);
            return { agentIds: [...new Set([...unbound, ...revokedCredentialAgentIds])], unbound: unbound.length, revoked: revokedCredentialAgentIds.length };
          });
        } catch (error) {
          if (error instanceof LeaseCheckFailed) {
            result.outcome = error.outcome;
            return result;
          }
          counts.computers_failed! += 1;
          result.errorClass = errorClassOf(error);
          result.sqlstate = sqlstateOf(error);
          result.errorCode = purgeErrorCodeOf(error);
          result.errorMessage = purgeErrorMessageOf(error);
          console.warn(`[ClosedServerPurge] deleting Computer ${machine.id} of server ${serverId} failed:`, result.errorClass, result.errorCode || result.sqlstate);
          if (isPurgeTimeout(result.sqlstate)) {
            result.outcome = "timeout";
            return result;
          }
          continue;
        }
        if (!done) continue;
        counts.computers_deleted! += 1;
        counts.computers_agents_unbound! += done.unbound;
        counts.computers_credentials_revoked! += done.revoked;
        // After commit: streams of the revoked credentials closed, the machine's connection dropped, on every replica (bounded, never throws).
        await closeDeviceSessionKeys({ agentIds: done.agentIds, machineIds: [machine.id] });
      }
    }

    // Then its live keys with no machine (header), a page at a time.
    let keysAfter: string | null = null;
    for (;;) {
      const cursor: string | null = keysAfter;
      const keys: Array<{ id: string }> = await ctx.writer.select({ id: computers.id }).from(computers)
        .where(and(liveMachinelessKeyOf(serverId), ...(cursor ? [gt(computers.id, cursor)] : [])))
        .orderBy(asc(computers.id))
        .limit(KEY_PAGE);
      if (keys.length === 0) break;
      keysAfter = keys[keys.length - 1]!.id;
      await ctx.beforeBatch();
      if (!(await ctx.stillDelete(serverId))) {
        result.outcome = "flag_off";
        return result;
      }
      try {
        counts.computers_keys_revoked! += await ctx.writer.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
          await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
          await holdLease(tx, ctx, serverId, token);
          const operationId = newAuditOperationId();
          // Still live and still without a machine (an attach in between links it, and then it is the machines' step's).
          const revoked = await tx.update(computers)
            .set({
              revokedAt: ctx.clock(),
              revokedReason: CLOSED_SERVER_PURGE_KEY_REVOKED_REASON,
              ...computerRevocationColumns(computerRevocationCauseOf({ via: "server_purged" }), operationId),
            })
            .where(and(inArray(computers.id, keys.map((key) => key.id)), liveMachinelessKeyOf(serverId)))
            .returning({ id: computers.id, name: computers.name });
          for (const computer of revoked) {
            await recordIntegrationAuditEvent({
              serverId,
              eventType: "computer.key_revoked",
              outcome: "success",
              source: "system",
              actor: { type: "system" },
              requester: null,
              target: { type: "computer", id: computer.id },
              metadata: {
                computerId: computer.id,
                computerName: computer.name,
                machineId: null,
                reason: CLOSED_SERVER_PURGE_KEY_REVOKED_REASON,
                via: CLOSED_SERVER_PURGE_KEY_REVOKED_REASON,
                revokedCount: 0,
                ...serverAuditContextMetadata({ operationId }),
              },
            }, tx);
          }
          return revoked.length;
        });
      } catch (error) {
        if (error instanceof LeaseCheckFailed) {
          result.outcome = error.outcome;
          return result;
        }
        counts.computers_keys_failed! += keys.length;
        result.errorClass = errorClassOf(error);
        result.sqlstate = sqlstateOf(error);
        result.errorCode = purgeErrorCodeOf(error);
        result.errorMessage = purgeErrorMessageOf(error);
        console.warn(`[ClosedServerPurge] revoking the machine-less Computer keys of server ${serverId} failed:`, result.errorClass, result.errorCode || result.sqlstate);
        if (isPurgeTimeout(result.sqlstate)) {
          result.outcome = "timeout";
          return result;
        }
        // Left to the next run (the server is still a candidate).
        break;
      }
    }
    result.outcome = "swept";
    return result;
  } catch (error) {
    if (error instanceof ClosedServerPurgeRunStop) {
      result.outcome = "stopped";
      result.stopReason = error.reason;
      return result;
    }
    throw error;
  } finally {
    try {
      await ctx.writer.update(servers).set({ purgeLeaseUntil: null, purgeLeaseToken: null })
        .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token)));
    } catch (releaseError) {
      // The lease runs out on its own (PURGE_LEASE_MS).
      console.warn(`[ClosedServerPurge] could not release the lease on ${serverId}:`, errorClassOf(releaseError));
    }
  }
}

/** Take a purged server that still has a machine or a live key with no machine, if it is eligible and free; false when it isn't. */
async function claim(ctx: ClosedServerPurgeRunContext, serverId: ServerId, token: string): Promise<boolean> {
  return ctx.writer.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
    const now = ctx.clock();
    const [free] = await tx.select({ id: servers.id }).from(servers)
      .where(and(
        eq(servers.id, serverId),
        closedServerPurgeComputersPendingSql(),
        closedServerPurgeEligibleSql(closedServerPurgeCutoff(now)),
        or(isNull(servers.purgeLeaseUntil), lte(servers.purgeLeaseUntil, now)),
      ))
      .for("no key update", { skipLocked: true });
    if (!free) return false;
    await tx.update(servers).set({ purgeLeaseUntil: new Date(now.getTime() + PURGE_LEASE_MS), purgeLeaseToken: token })
      .where(eq(servers.id, serverId));
    return true;
  });
}

/** Under the server row's lock: the lease is still this run's and the server still purged and eligible. */
async function holdLease(tx: DatabaseExecutor, ctx: ClosedServerPurgeRunContext, serverId: ServerId, token: string): Promise<void> {
  const now = ctx.clock();
  const [held] = await tx.select({ id: servers.id }).from(servers)
    .where(and(
      eq(servers.id, serverId),
      eq(servers.purgeLeaseToken, token),
      gt(servers.purgeLeaseUntil, now),
      eq(servers.purgeState, "done"),
      closedServerPurgeEligibleSql(closedServerPurgeCutoff(now)),
    ))
    .for("no key update");
  if (held) return;
  const [mine] = await tx.select({ id: servers.id }).from(servers)
    .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token), gt(servers.purgeLeaseUntil, now)));
  throw new LeaseCheckFailed(mine ? "not_eligible" : "lease_lost");
}
