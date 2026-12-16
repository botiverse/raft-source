// Closed-server purge, `delete` mode: clearing one closed server for good
// (design "Purging closed servers 30 days after closing" v6, "What is
// cleared, and how" and "Running it safely"). Irreversible: every step
// here deletes production data. The run that calls it (closedServerPurge.ts)
// reaches it only for a server the `closed_server_purge` flag gives the
// variant `delete` through a rule naming that server, never by default; the
// flag is evaluated again before every batch (ctx.stillDelete), so a kill
// switch or a changed rule stops the purge at the next batch.
//
// Who: exactly the servers count mode counts (closedServerPurgeEligibleSql:
// `kind = 'normal'`, closed more than 30 days ago), not yet purged.
//
// Lease: a run claims a server (purge_lease_until, purge_lease_token on
// servers; SKIP LOCKED, so two runs never wait on each other), and every
// batch transaction first takes the server row FOR NO KEY UPDATE and checks
// that the lease is still this run's, that the server is still eligible
// (defensive: a closed server is never reopened, close_server is the only
// writer of servers.deleted_at and the runtime role cannot clear it; one no
// longer eligible is not touched, and its purge_state is cleared) and not
// purged. Each
// batch is one short transaction under SET LOCAL lock_timeout 2s and
// statement_timeout 10s; the run's guards (budget, quiet times, message cap,
// CDC slot, RisingWave) are checked before every batch.
//
// One server's failure is that server's: any error in its steps (a
// statement or lock timeout, an app refusing, a foreign key outside the
// channel step) backs the server off for PURGE_ERROR_RETRY_MS (lease pushed
// out, no token; purge_state stays the step, so the retry resumes there) and
// the run goes on to the next server; a timeout still ends the run (the
// primary is under load), but the next run starts past that server. Only an
// error of the run itself (its guard reading, the flag's) leaves the server
// as it was, its lease released.
//
// Progress: servers.purge_state is the step the server is on; every step is
// idempotent (it deletes what is still there), so a crash or a stop resumes
// at the step and simply finds less. Kept throughout (keptChannelsOf):
// joint projections, migration receipt channels, `joint` channels, a channel
// a joint channel names as canonical, and every channel under one of those:
// other servers still see what is in them. Except a joint no other server
// keeps alive (jointKeptAliveSql: another open server with an active
// projection, or one closed less than 30 days ago with any projection; the 30
// days are the window for disputes and manual fixes, a closed server is never
// reopened): this server's purge deletes it, whole (step 2). The steps, in order:
//  1. apps: each first-party app's purgeServer(`delete`) until nothing is
//     left, told the kept channels (keepChannelIds: KeptChannels.apps, the
//     above without its copies of the joints it has left, and the storage
//     channels of every joint the server is still in, where its joint
//     messages stay, and the channels of an orphaned joint step 2 leaves
//     whole: one an open server still sees, or one a closed member the flag
//     holds, heldJointChannels): an app object homed in one stays
//     (Artifacts: its items and, by cascade, all their parts; bytes are left
//     to the app's own jobs).
//  2. channels: first the joints no other server keeps alive
//     (purgeOrphanedJoints): every channel of each, wherever it is (the
//     canonical channel on the joint storage server, every member's copies),
//     cleared as below; the other purged members' Artifacts homed in it go
//     first, through their apps. Planned under the joint's lifecycle lock:
//     a joint with a channel an open server still sees
//     (JointDeletion.liveCopies: not soft-deleted, on an open server; a
//     closed server's copy never blocks), or with a member closed 30 days or
//     more, not purged, that the flag does not give `delete`
//     (JointDeletion.closedPeers: the per-server flag is a hold, v1.64.0
//     static review L7), is not touched at all and blocks the server
//     (joints_blocked_live_copy, joints_blocked_closed_peer; the
//     closed_server_purge.delete.joint_blocked and .held events), and the
//     server's own app objects homed in it stay (step 1 kept them); else its
//     open invites end first (cancelJointInvites) and the server's own app
//     objects homed in it go, with the purged members'. Then the server's own channels: channel by
//     channel, children (threads, task conversations)
//     before their parent, the kept ones skipped. For each channel:
//     messages in batches by (created_at, id), each batch one transaction
//     that removes the batch's attachments' holds
//     (removeAttachmentObjectHoldsWithExecutor), deletes those attachment
//     rows (their preview cache and comment refs by cascade), clears
//     tasks.message_id, deletes the messages (translations, reactions,
//     mentions, timeline, inbox facts, notification outbox, saves, action
//     cards by cascade; search is in-row) and then queues each object nothing
//     refers to any more for the attachment GC, an object with a copy in the
//     old CDN bucket like any other (owner decision, 2026-11-10: the old
//     bucket is treated as gone; this job sends it nothing). So an object's
//     bytes are only ever deleted (by runAttachmentLifecycleSweep) after the
//     commit that removed every row derived from it; an object still held
//     elsewhere (a forwarded copy has its own hold) is not queued. Then the
//     channel's remaining attachments, workflow instances, tasks (only those
//     whose conversation is gone), lounge row, external invites and connect
//     requests, and the channel row (the rest of its rows go by cascade).
//     A channel ever bound to a bridge (Slack) first loses its bridge rows,
//     leaves first (closedServerPurgeBridgeBlockers.ts: bindings in any
//     state, inbound events, deliveries, links, facts), ROW_BATCH rows a
//     batch (a delivery partition with its deliveries in one), then is
//     cleared like any other. A channel this version can't clear is left as
//     it is and counted: a Guest's channel (server_members.guest_channel_id: the
//     membership is kept, and freeing a Guest's channel is a product
//     decision), one with a conversion under way (the source of a
//     channel_conversion_jobs row still pending, running or failed, or a
//     thread or task conversation of one: the conversion owns it, and the
//     job would go with it by cascade), refused by any other foreign key
//     (23503: the batch rolls back), or with a child left.
//     Then the server goes to `blocked` and is retried a day later from
//     step 1 (what it kept for a blocked joint may be the purge's by then);
//     the steps after the channels wait for it.
//  3. object_events: the server's object events by server_id in batches,
//     each with the object_inbox_states of the same objects.
//  4. agents: the server's agents' agent_activity_summary_v2 rows.
//  5. scrub: the tombstone's name and avatar; the slug stays reserved; the
//     avatars are in the old CDN bucket (avatars/server-<id>/,
//     avatars/<id>/) and are not deleted, only counted
//     (old_bucket_avatars_skipped); then `rows_deleted`, purged_at still
//     NULL.
//  6. rows_deleted: the finish (closedServerPurgeFinish.ts), in the same
//     claim: hosted runtimes, the WeChat bridge, the classified server rows,
//     credential revokes, the system uninstall of every app install, the
//     Slack bridge, the agents' tombstones. When every step is done:
//     purged_at and `done`; while one waits (a failed provider revoke, an
//     agent mid-migration), the server stays in `rows_deleted` and waits
//     PURGE_FINISH_RETRY_MS (lease, no token), so a server an earlier
//     version left there is picked up the same way.
// Never deleted: the servers row, billing and audit rows, migration receipt
// channels, joint channels another server keeps alive.
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import type { Database, DatabaseExecutor } from "../db/index";
import {
  agentLounges,
  attachments,
  channelConversionJobs,
  channelExternalInvites,
  channels,
  channelServerConnectRequests,
  messages,
  serverMembers,
  servers,
  tasks,
  workflowInstances,
} from "../db/schema";
import type { FirstPartyApp } from "../platform/apps";
import {
  claimObjectGcIfUnreferencedWithExecutor,
  resolveAttachmentLifecycleDatabaseNow,
} from "./attachmentLifecycleService";
import { removeAttachmentObjectHoldsWithExecutor } from "./attachmentObjectHoldService";
import { CLOSED_SERVER_PURGE_AFTER_MS, closedPeersOf, closedServerPurgeCutoff, jointDeletionOf, orphanedJointChannelsOf, keptChannelsOf, stillOrphaned, type JointDeletion, type KeptChannels } from "./closedServerKeptChannels";
import { OPEN_EXTERNAL_INVITE_STATUSES } from "./externalChannelLimitService";
import { lockJointLifecycle } from "./jointLifecycleLock";
import { uuidArray } from "./visibilityService";
import { errorClassOf } from "../tracing/semanticTrace";
import { channelHasBridgeRows, clearChannelBridgeRows } from "./closedServerPurgeBridgeBlockers";
import { CLOSED_SERVER_PURGE_FINISH_STEPS, finishClosedServerPurge, type ClosedServerPurgeFinishStep } from "./closedServerPurgeFinish";
import type { ClosedServerPurgeRevokers } from "./closedServerPurgeRevoke";
import { announceJointInvitesChanged } from "./listChangedRealtime";

const DAY_MS = 24 * 3_600_000;
// A server is purged this long after it was closed: one constant with the joint keep rule's (jointKeptAliveSql).
export { CLOSED_SERVER_PURGE_AFTER_MS, closedServerPurgeCutoff } from "./closedServerKeptChannels";

/**
 * The servers a purge is for, count and delete alike: `kind = 'normal'`,
 * closed (`deleted_at`) before `cutoff` (now - CLOSED_SERVER_PURGE_AFTER_MS).
 */
export function closedServerPurgeEligibleSql(cutoff: Date): SQL {
  return and(eq(servers.kind, "normal"), isNotNull(servers.deletedAt), lt(servers.deletedAt, cutoff))!;
}


export const STATEMENT_TIMEOUT = "10s";
export const LOCK_TIMEOUT = "2s";
/** How long a claim holds a server: longer than a run (5 minutes) and its last batch. */
export const PURGE_LEASE_MS = 10 * 60_000;
/** How long a `blocked` server waits before it is tried again. */
export const PURGE_BLOCKED_RETRY_MS = DAY_MS;
/** How long a `rows_deleted` server with a finish step not done waits before it is tried again. */
export const PURGE_FINISH_RETRY_MS = DAY_MS;
/** How long a server whose purge failed (its own error) waits before it is tried again. */
export const PURGE_ERROR_RETRY_MS = DAY_MS;
const APP_BATCH = 100;
const CHANNEL_PAGE = 500;
const ROW_BATCH = 1_000;
/** Adaptive message batches (AndyLok): start at 200, double under 1 s (cap 1,000), halve over 3 s. */
export const MESSAGE_BATCH_START = 200;
const MESSAGE_BATCH_MAX = 1_000;
const MESSAGE_BATCH_MIN = 25;
const SCRUBBED_SERVER_NAME = "Closed server";

export type ClosedServerPurgeState = "apps" | "channels" | "object_events" | "agents" | "scrub" | "blocked" | "rows_deleted" | "done";

/**
 * A server the delete may still work on: not purged and not `done`
 * (`rows_deleted` is open: the finish picks it up). Candidates, the claim and
 * every batch's re-check use it.
 */
export function closedServerPurgeOpenSql(): SQL {
  return and(isNull(servers.purgedAt), or(isNull(servers.purgeState), ne(servers.purgeState, "done")))!;
}

/** Why a run stopped before the work ran out (thrown by the run's guard). */
export type ClosedServerPurgeGuardStop =
  | "budget"
  | "quiet_time"
  | "message_cap"
  | "slot_paused"
  | "slot_stopped"
  | "slot_wal_status"
  | "slot_missing"
  | "rw_overloaded";

export class ClosedServerPurgeRunStop extends Error {
  constructor(readonly reason: ClosedServerPurgeGuardStop) {
    super(`closed-server purge stopped: ${reason}`);
    this.name = "ClosedServerPurgeRunStop";
  }
}

/** The lease is gone or the server is no longer eligible: this run stops touching it. */
class LeaseCheckFailed extends Error {
  constructor(readonly outcome: "lease_lost" | "not_eligible") {
    super(outcome);
  }
}

/** The flag no longer gives this server `delete`: this run stops touching it. */
class FlagTurnedOff extends Error {}

/** An error of the run's own checks (guard reading, flag), not of the server: it doesn't back the server off. */
class RunCheckFailed extends Error {
  constructor(readonly original: unknown) {
    super("closed-server purge run check failed");
  }
}

const STATEMENT_TIMEOUT_SQLSTATE = "57014";
const LOCK_TIMEOUT_SQLSTATE = "55P03";
/** A statement or lock timeout: the run's stop rule, as in count mode. */
export const isPurgeTimeout = (sqlstate: string) => sqlstate === STATEMENT_TIMEOUT_SQLSTATE || sqlstate === LOCK_TIMEOUT_SQLSTATE;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const codeOf = (layer: unknown): unknown => (layer && typeof layer === "object" ? (layer as { code?: unknown }).code : undefined);

/**
 * The layer of a (wrapped) error that says what failed: the first with a
 * SQLSTATE `code` within five `cause`s (drizzle wraps the driver's error,
 * and its own message is the SQL text with its parameters), else the
 * innermost layer reached.
 */
export function purgeErrorOrigin(error: unknown): unknown {
  let current: unknown = error;
  let innermost: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = codeOf(current);
    if (typeof code === "string" && SQLSTATE.test(code)) return current;
    innermost = current;
    current = (current as { cause?: unknown }).cause;
  }
  return innermost;
}

export function sqlstateOf(error: unknown): string {
  const code = codeOf(purgeErrorOrigin(error));
  return typeof code === "string" && SQLSTATE.test(code) ? code : "";
}

export const PURGE_ERROR_MESSAGE_MAX = 200;
/** Where a value may start: a quote, bracket, `=`, `@`, `:` (a URL, a DSN, `type uuid: …`), a backslash, `<`/`>`, `$`. */
const PURGE_ERROR_VALUE_START = /["'`()[\]{}=@:\\<>$]/;
const PURGE_ERROR_SECONDARY_FIELD = /\b(?:DETAIL|HINT|CONTEXT|QUERY|WHERE)\b/;
const PURGE_ERROR_SQL_START = /\b(?:select\b|insert\s+into\b|delete\s+from\b|update\s+\S+\s+set\b|with\s+\S+\s+as\b|values\b)/i;

/**
 * The origin's message, for a trace (#55, Tenny): what names the failure,
 * never a value from a server's rows, the SQL or its parameters. A safe
 * prefix, not a scrub (quotes, apostrophes and nested parentheses defeat
 * pattern-by-pattern redaction):
 * - drizzle's `Failed query: <sql> params: …`: nothing (the driver's error,
 *   in `cause`, is the origin);
 * - the first line, up to the first character a value can start with
 *   (PURGE_ERROR_VALUE_START), any DETAIL/HINT/CONTEXT/QUERY/WHERE, or SQL;
 *   Postgres, PgBouncer and socket errors put the reason first and the value
 *   after (`invalid input syntax for type uuid: "…"` -> `invalid input
 *   syntax for type uuid`, `duplicate key value violates unique constraint
 *   "…"` -> its prefix, `unsupported pkt type: 80` -> `unsupported pkt type`);
 * - a word with a digit run of 4+ -> `<n>`; a word of 24+ characters
 *   (a token, an id) -> `<redacted>`;
 * - at most PURGE_ERROR_MESSAGE_MAX characters.
 * A bare value in prose before any of those characters (an app's own error
 * text) is the case it can't tell; purge errors are driver errors. Never
 * throws: a message it can't read is "".
 */
export function purgeErrorMessageOf(error: unknown): string {
  try {
    const origin = purgeErrorOrigin(error);
    const message: unknown = origin instanceof Error ? origin.message : origin;
    if (typeof message !== "string" || /\bfailed query\b/i.test(message)) return "";
    // Bounded before any pattern runs.
    let text = message.slice(0, 4 * PURGE_ERROR_MESSAGE_MAX).split(/[\r\n\u2028\u2029]/)[0] ?? "";
    for (const stop of [PURGE_ERROR_VALUE_START, PURGE_ERROR_SECONDARY_FIELD, PURGE_ERROR_SQL_START]) {
      const at = text.search(stop);
      // An `@` is inside its value (`someone@host`): the whole word goes.
      if (at >= 0) text = text[at] === "@" ? text.slice(0, at).replace(/\S*$/, "") : text.slice(0, at);
    }
    const words = text.split(/\s+/).filter(Boolean).map((word) => (/\d{4,}/.test(word) ? "<n>" : word.length >= 24 ? "<redacted>" : word));
    const collapsed = words.join(" ").replace(/[\s,;.-]+$/, "");
    return collapsed.length > PURGE_ERROR_MESSAGE_MAX ? `${collapsed.slice(0, PURGE_ERROR_MESSAGE_MAX - 1)}…` : collapsed;
  } catch {
    return "";
  }
}

/** The origin's own code when it is not a SQLSTATE (a socket's `ECONNRESET`, …); empty when it has none or it isn't a bare code. Never throws. */
export function purgeErrorCodeOf(error: unknown): string {
  try {
    const code = codeOf(purgeErrorOrigin(error));
    return typeof code === "string" && !SQLSTATE.test(code) && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : "";
  } catch {
    return "";
  }
}

const FOREIGN_KEY_VIOLATION = "23503";

export interface ClosedServerPurgeRunContext {
  writer: Database;
  clock: () => Date;
  apps: readonly FirstPartyApp[];
  /** Throws ClosedServerPurgeRunStop when the run must stop; awaited before every batch. */
  beforeBatch: () => Promise<void>;
  /** Whether the flag still gives this server `delete`; asked before every batch, after beforeBatch. */
  stillDelete: (serverId: ServerId) => Promise<boolean>;
  /** What the run may still delete (shared by its servers). */
  messagesLeft: number;
  /** The adaptive message batch size, carried across servers. */
  messageBatch: number;
  /** Test seam: the rows a bridge-clearing batch deletes from one table (default ROW_BATCH). */
  bridgeRowBatch?: number;
  hooks?: ClosedServerPurgeHooks;
  /** The finish's steps (default CLOSED_SERVER_PURGE_FINISH_STEPS). */
  finishSteps?: readonly ClosedServerPurgeFinishStep[];
  /** The provider revoke calls the finish makes (closedServerPurgeRevoke.ts). */
  revokers?: ClosedServerPurgeRevokers;
}

/** Test seams: called at the named points of a server's purge. */
export interface ClosedServerPurgeHooks {
  afterClaim?(serverId: ServerId): Promise<void>;
  /** In every batch's transaction, after the lease check, before its work; `state` is the step. */
  inBatch?(serverId: ServerId, state: ClosedServerPurgeState): Promise<void>;
}

/**
 * `done`: purged (purged_at set); `rows_deleted`: a finish step is not done,
 * the server waits PURGE_FINISH_RETRY_MS; `failed`: this server's own error,
 * the server backed off PURGE_ERROR_RETRY_MS; `flag_off`: the flag stopped
 * giving it `delete`.
 */
export type ClosedServerPurgeOutcome = "done" | "rows_deleted" | "blocked" | "failed" | "flag_off" | "stopped" | "lease_lost" | "not_eligible" | "not_claimed";

export interface ClosedServerPurgeServerResult {
  serverId: ServerId;
  outcome: ClosedServerPurgeOutcome;
  /** purge_state after this run's work on it. */
  state: ClosedServerPurgeState | null;
  /** purge_state the claim found (resumed at), null when not claimed. */
  claimedState?: ClosedServerPurgeState | null;
  stopReason?: ClosedServerPurgeGuardStop;
  /** `failed`: the error's class and SQLSTATE (empty when it has none). */
  errorClass?: string;
  sqlstate?: string;
  /** `failed`: the origin's non-SQLSTATE code and redacted message (purgeErrorCodeOf, purgeErrorMessageOf), empty when none. */
  errorCode?: string;
  errorMessage?: string;
  /** `failed`: the step it failed in: purge_state, or `rows_deleted.<finish step>`. */
  errorStep?: string;
  counts: Record<string, number>;
  /**
   * The joints this run left untouched because an open server
   * still sees one of their channels (JointDeletion.liveCopies), or a closed
   * member not yet purged is not given `delete` by the flag
   * (JointDeletion.closedPeers): the joint, and each such server with how
   * many of its channels (one closed_server_purge.delete.joint_blocked event
   * each).
   */
  blockedJoints?: Array<{
    jointId: string;
    /** `live_copy`: an open server still sees a channel of it; `closed_peer_held`: a closed member the flag doesn't give `delete` (`channels` 0). */
    reason: "live_copy" | "closed_peer_held";
    servers: Array<{ serverId: ServerId; channels: number }>;
  }>;
  /**
   * With blockedJoints: whole days since the server's 30-day cutoff
   * (servers.deleted_at + CLOSED_SERVER_PURGE_AFTER_MS) at this run, how long
   * the joints have held its purge past when it was due (Tenny, #55 01b73f2c:
   * a blocked joint holds the server's whole purge, retried daily).
   */
  heldDaysPastCutoff?: number;
}

const rowsOf = <T>(result: unknown) => (result as { rows: T[] }).rows;
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/[^a-z0-9_]/g, "_");

/**
 * Purge one closed server as far as this run gets. Never throws for the
 * server's own sake: a lost lease, a server no longer eligible (its progress
 * cleared), the flag turned off, the run's stop (outcome `stopped`, with its
 * reason: the caller ends the run) and the server's own error (`failed`:
 * backed off PURGE_ERROR_RETRY_MS; the caller ends the run on a timeout) are
 * answers. Only an error of the run's own checks is rethrown, the lease
 * released.
 */
export async function purgeClosedServer(ctx: ClosedServerPurgeRunContext, serverId: ServerId): Promise<ClosedServerPurgeServerResult> {
  const counts: Record<string, number> = {};
  const add = (key: string, n: number) => {
    counts[key] = (counts[key] ?? 0) + n;
  };
  const token = randomUUID();
  const result: ClosedServerPurgeServerResult = { serverId, outcome: "not_claimed", state: null, counts };

  const claimed = await claim(ctx, serverId, token);
  if (!claimed) return result;
  result.state = claimed;
  result.claimedState = claimed;
  let state: ClosedServerPurgeState = claimed;
  /** The finish step under way (its error's `errorStep`). */
  const finishProgress = { step: "" };

  /** One batch: its own transaction, the lease and eligibility checked under the server row's lock first. */
  const batch = async <T>(work: (tx: DatabaseExecutor) => Promise<T>): Promise<T> => {
    let deleteStill: boolean;
    try {
      await ctx.beforeBatch();
      deleteStill = await ctx.stillDelete(serverId);
    } catch (error) {
      if (error instanceof ClosedServerPurgeRunStop) throw error;
      throw new RunCheckFailed(error);
    }
    if (!deleteStill) throw new FlagTurnedOff();
    return ctx.writer.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
      const now = ctx.clock();
      const [held] = await tx.select({ id: servers.id }).from(servers)
        .where(and(
          eq(servers.id, serverId),
          eq(servers.purgeLeaseToken, token),
          gt(servers.purgeLeaseUntil, now),
          closedServerPurgeOpenSql(),
          closedServerPurgeEligibleSql(closedServerPurgeCutoff(now)),
        ))
        .for("no key update");
      if (!held) {
        const [mine] = await tx.select({ id: servers.id }).from(servers)
          .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token), gt(servers.purgeLeaseUntil, now)));
        throw new LeaseCheckFailed(mine ? "not_eligible" : "lease_lost");
      }
      await ctx.hooks?.inBatch?.(serverId, state);
      const [walBefore] = rowsOf<{ lsn: string }>(await tx.execute(sql`SELECT pg_current_wal_lsn()::text AS lsn`));
      const answer = await work(tx);
      const [wal] = rowsOf<{ bytes: number | string }>(await tx.execute(sql`SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), ${walBefore!.lsn}::pg_lsn)::float8 AS bytes`));
      add("wal_bytes", Math.max(0, Number(wal?.bytes ?? 0)));
      add("batches", 1);
      return answer;
    });
  };
  const setState = (tx: DatabaseExecutor, next: ClosedServerPurgeState) =>
    tx.update(servers).set({ purgeState: next }).where(eq(servers.id, serverId));

  try {
    await ctx.hooks?.afterClaim?.(serverId);
    // What other servers still see, kept by every step (header).
    const kept = await batch((tx) => keptChannelsOf(tx, serverId, ctx.clock()));

    if (state === "apps") {
      // Also every channel of a joint a closed member the flag holds (heldJointChannels): the joint step leaves it whole.
      const keepForApps = [...new Set([...kept.apps, ...await heldJointChannels(serverId, kept, ctx.clock(), (peer) => ctx.stillDelete(peer), batch)])];
      for (const app of ctx.apps) {
        if (!app.purgeServer) continue;
        for (;;) {
          const answer = await batch((executor) => app.purgeServer!(serverId, { executor, limit: APP_BATCH, mode: "delete", keepChannelIds: keepForApps }));
          for (const [key, n] of Object.entries(answer.counts)) add(`app_${snake(app.id)}_${snake(key)}`, n);
          if (!answer.remaining) break;
        }
      }
      state = "channels";
      await batch((tx) => setState(tx, state));
    }

    if (state === "channels") {
      // The joints no one else keeps alive first, while the server's own copy still finds them (purgeOrphanedJoints).
      const blockedJoints: NonNullable<ClosedServerPurgeServerResult["blockedJoints"]> = [];
      const jointsBlocked = await purgeOrphanedJoints(ctx, serverId, kept, batch, add, blockedJoints);
      if (blockedJoints.length > 0) {
        result.blockedJoints = blockedJoints;
        const [closed] = await batch((tx) => tx.select({ deletedAt: servers.deletedAt }).from(servers).where(eq(servers.id, serverId)));
        const due = (closed?.deletedAt?.getTime() ?? ctx.clock().getTime()) + CLOSED_SERVER_PURGE_AFTER_MS;
        result.heldDaysPastCutoff = Math.max(0, Math.floor((ctx.clock().getTime() - due) / DAY_MS));
      }
      const blocked = await purgeChannels(ctx, serverId, kept, batch, add) || jointsBlocked;
      if (blocked) {
        state = "blocked";
        await batch((tx) => tx.update(servers).set({
          purgeState: "blocked",
          purgeLeaseUntil: new Date(ctx.clock().getTime() + PURGE_BLOCKED_RETRY_MS),
          purgeLeaseToken: null,
        }).where(eq(servers.id, serverId)));
        result.outcome = "blocked";
        result.state = state;
        return result;
      }
      state = "object_events";
      await batch((tx) => setState(tx, state));
    }

    if (state === "object_events") {
      for (;;) {
        const n = await batch(async (tx) => {
          const chunk = rowsOf<{ id: string; object_kind: string; object_id: string }>(await tx.execute(sql`
            SELECT id::text, object_kind, object_id FROM object_events
             WHERE server_id = ${serverId} ORDER BY seq LIMIT ${ROW_BATCH}`));
          if (chunk.length === 0) return 0;
          const pairs = [...new Map(chunk.map((row) => [`${row.object_kind}\u0000${row.object_id}`, row])).values()];
          const states = rowsOf<unknown>(await tx.execute(sql`
            DELETE FROM object_inbox_states
             WHERE server_id = ${serverId}
               AND (object_kind, object_id) IN (${sql.join(pairs.map((row) => sql`(${row.object_kind}, ${row.object_id})`), sql`, `)})
            RETURNING 1`));
          add("object_inbox_states_deleted", states.length);
          const deleted = rowsOf<unknown>(await tx.execute(sql`
            DELETE FROM object_events WHERE id IN (${sql.join(chunk.map((row) => sql`${row.id}::uuid`), sql`, `)}) RETURNING 1`));
          add("object_events_deleted", deleted.length);
          return chunk.length;
        });
        if (n < ROW_BATCH) break;
      }
      state = "agents";
      await batch((tx) => setState(tx, state));
    }

    if (state === "agents") {
      for (;;) {
        const n = await batch(async (tx) => {
          const deleted = rowsOf<unknown>(await tx.execute(sql`
            DELETE FROM agent_activity_summary_v2 WHERE id IN (
              SELECT summary.id FROM agent_activity_summary_v2 summary
                JOIN agents agent ON agent.id = summary.agent_id
               WHERE agent.server_id = ${serverId}
               LIMIT ${ROW_BATCH})
            RETURNING 1`));
          add("agent_activity_summaries_deleted", deleted.length);
          return deleted.length;
        });
        if (n < ROW_BATCH) break;
      }
      state = "scrub";
      await batch((tx) => setState(tx, state));
    }

    if (state === "scrub") {
      await batch(async (tx) => {
        const [avatars] = rowsOf<{ n: number }>(await tx.execute(sql`
          SELECT ((SELECT count(*) FROM servers WHERE id = ${serverId} AND avatar_url IS NOT NULL)
                + (SELECT count(*) FROM agents WHERE server_id = ${serverId} AND avatar_url IS NOT NULL))::int AS n`));
        add("old_bucket_avatars_skipped", Number(avatars?.n ?? 0));
        const now = ctx.clock();
        await tx.update(servers).set({
          name: SCRUBBED_SERVER_NAME,
          avatarUrl: null,
          // The lease stays: the finish goes on under it.
          purgeState: "rows_deleted",
          updatedAt: now,
        }).where(eq(servers.id, serverId));
      });
      state = "rows_deleted";
    }

    // The finish (header, step 6): purged_at only when every step is done.
    const finished = await finishClosedServerPurge({ serverId, batch, add, clock: ctx.clock, keepChannelIds: kept.all, revokers: ctx.revokers, progress: finishProgress }, ctx.finishSteps ?? CLOSED_SERVER_PURGE_FINISH_STEPS);
    finishProgress.step = "";
    if (finished) {
      await batch(async (tx) => {
        const now = ctx.clock();
        await tx.execute(sql`INSERT INTO activity_erased_servers(server_id, purged_at)
          VALUES (${serverId}, ${now.toISOString()}) ON CONFLICT (server_id) DO NOTHING`);
        await tx.execute(sql`INSERT INTO activity_erased_agents(agent_id, server_id)
          SELECT id, server_id FROM agents WHERE server_id = ${serverId}
          ON CONFLICT (agent_id) DO NOTHING`);
        return tx.update(servers).set({ purgeState: "done", purgedAt: now, purgeLeaseUntil: null, purgeLeaseToken: null, updatedAt: now })
          .where(eq(servers.id, serverId));
      });
      state = "done";
    } else {
      await batch((tx) => tx.update(servers).set({
        purgeLeaseUntil: new Date(ctx.clock().getTime() + PURGE_FINISH_RETRY_MS),
        purgeLeaseToken: null,
      }).where(eq(servers.id, serverId)));
    }
    result.outcome = state === "done" ? "done" : "rows_deleted";
    result.state = state;
    return result;
  } catch (error) {
    result.state = state;
    // Each write below is best effort: if it fails, the lease runs out on its own (PURGE_LEASE_MS).
    const settle = async (what: string, write: () => Promise<unknown>) => {
      try {
        await write();
      } catch (writeError) {
        console.warn(`[ClosedServerPurge] could not ${what} ${serverId}:`, writeError instanceof Error ? writeError.name : "unknown");
      }
    };
    if (error instanceof LeaseCheckFailed) {
      result.outcome = error.outcome;
      if (error.outcome === "not_eligible") {
        // No longer eligible (defensive: a closed server is never reopened, close_server being the only writer of
        // servers.deleted_at): its progress goes, so a later purge starts again from the apps.
        result.state = null;
        await settle("clear the progress of", () => ctx.writer.update(servers)
          .set({ purgeState: null, purgeLeaseUntil: null, purgeLeaseToken: null })
          .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token), closedServerPurgeOpenSql())));
      } else {
        // Not ours any more: release only what is still ours.
        await settle("release the lease on", () => release(ctx, serverId, token));
      }
      return result;
    }
    if (error instanceof ClosedServerPurgeRunStop) {
      // The run stops here; the server resumes at its state in a later run.
      result.outcome = "stopped";
      result.stopReason = error.reason;
      await settle("release the lease on", () => release(ctx, serverId, token));
      return result;
    }
    if (error instanceof FlagTurnedOff) {
      result.outcome = "flag_off";
      await settle("release the lease on", () => release(ctx, serverId, token));
      return result;
    }
    if (error instanceof RunCheckFailed) {
      await settle("release the lease on", () => release(ctx, serverId, token));
      throw error.original;
    }
    // The server's own error: it waits, the run goes on without it (header).
    result.outcome = "failed";
    result.errorClass = errorClassOf(error);
    result.sqlstate = sqlstateOf(error);
    result.errorCode = purgeErrorCodeOf(error);
    result.errorMessage = purgeErrorMessageOf(error);
    result.errorStep = state === "rows_deleted" && finishProgress.step ? `rows_deleted.${finishProgress.step}` : state;
    await settle("back off", () => ctx.writer.update(servers)
      .set({ purgeLeaseUntil: new Date(ctx.clock().getTime() + PURGE_ERROR_RETRY_MS), purgeLeaseToken: null })
      .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token))));
    return result;
  }
}

/** Take the server if it is eligible, unpurged and free (or its lease has run out); null when it isn't. */
async function claim(ctx: ClosedServerPurgeRunContext, serverId: ServerId, token: string): Promise<ClosedServerPurgeState | null> {
  return ctx.writer.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
    const now = ctx.clock();
    const [free] = await tx.select({ state: servers.purgeState }).from(servers)
      .where(and(
        eq(servers.id, serverId),
        closedServerPurgeOpenSql(),
        closedServerPurgeEligibleSql(closedServerPurgeCutoff(now)),
        or(isNull(servers.purgeLeaseUntil), lte(servers.purgeLeaseUntil, now)),
      ))
      .for("no key update", { skipLocked: true });
    if (!free) return null;
    // A new purge starts with the apps, and so does a blocked one: what step 1 kept for a joint that blocked it may
    // be the purge's now (another member's purge deleted the joint meanwhile; the apps step is idempotent).
    const state: ClosedServerPurgeState = free.state === null || free.state === "blocked" ? "apps" : free.state;
    await tx.update(servers).set({
      purgeState: state,
      purgeLeaseUntil: new Date(now.getTime() + PURGE_LEASE_MS),
      purgeLeaseToken: token,
    }).where(eq(servers.id, serverId));
    return state;
  });
}

async function release(ctx: ClosedServerPurgeRunContext, serverId: ServerId, token: string): Promise<void> {
  await ctx.writer.update(servers).set({ purgeLeaseUntil: null, purgeLeaseToken: null })
    .where(and(eq(servers.id, serverId), eq(servers.purgeLeaseToken, token)));
}

type Batch = <T>(work: (tx: DatabaseExecutor) => Promise<T>) => Promise<T>;
type Add = (key: string, n: number) => void;

interface ChannelRow {
  id: string;
  parentChannelId: string | null;
  type: string;
}

/** Step 2. True when some channel was left (blocked); false when every channel it may clear is gone. */
async function purgeChannels(ctx: ClosedServerPurgeRunContext, serverId: ServerId, kept: KeptChannels, batch: Batch, add: Add): Promise<boolean> {
  const isKept = (channel: ChannelRow): "joint" | "receipt" | null => {
    const parent = channel.parentChannelId;
    if (channel.type === "joint" || kept.joint.has(channel.id) || (parent && kept.joint.has(parent))) return "joint";
    if (kept.receipt.has(channel.id) || (parent && kept.receipt.has(parent))) return "receipt";
    return null;
  };

  let blocked = false;
  // Children (threads, task conversations) first, then top-level channels; keyset on (is top-level, id).
  let after: { top: boolean; id: string } | null = null;
  for (;;) {
    const cursor: { top: boolean; id: string } | null = after;
    const page: ChannelRow[] = await batch((tx) => tx.select({ id: channels.id, parentChannelId: channels.parentChannelId, type: channels.type })
      .from(channels)
      .where(and(
        eq(channels.serverId, serverId),
        ...(cursor ? [sql`((${channels.parentChannelId} IS NULL), ${channels.id}) > (${cursor.top}, ${cursor.id}::uuid)`] : []),
      ))
      .orderBy(sql`(${channels.parentChannelId} IS NULL)`, asc(channels.id))
      .limit(CHANNEL_PAGE));
    if (page.length === 0) break;
    const last = page[page.length - 1]!;
    after = { top: last.parentChannelId === null, id: last.id };
    for (const channel of page) {
      const keep = isKept(channel);
      if (keep) {
        add(`channels_skipped_${keep}`, 1);
        continue;
      }
      const outcome = await purgeChannel(ctx, channel.id, batch, add);
      if (outcome !== "deleted") {
        blocked = true;
        add("channels_blocked", 1);
        add(`channels_blocked_${outcome}`, 1);
      }
    }
  }
  return blocked;
}

type ChannelOutcome = "deleted" | "guest" | "conversion" | "fk" | "child";

/** A joint's last transaction found a channel it could not delete: rolled back, the joint is left (blocked). */
class JointNotFinished extends Error {
  constructor(readonly outcome: ChannelOutcome | "more" | "drained") {
    super(`joint not finished: ${outcome}`);
  }
}

/**
 * Step 2, before the server's own channels: the joints no other server keeps
 * alive (KeptChannels.orphanedJoints, jointKeptAliveSql), each deleted as a
 * whole wherever its channels are (the canonical channel and its threads and
 * task conversations on the joint storage server, every member's copies),
 * channel by channel with purgeChannel, under this server's lease, batches
 * and message cap. Read again before each joint's deletes (stillOrphaned)
 * and under the joint row's lock in its last transaction. Resumable: the
 * server's own projection row, by which orphanedJointsOf finds the joint, goes
 * last, in the same transaction as the canonical channel (JointDeletion's
 * order). The other members already purged first lose their Artifacts homed
 * in the joint (their apps' purgeServer, told everything they keep but the
 * joint), as this server's apps step did with its own. True when a joint was
 * left (blocked).
 */
async function purgeOrphanedJoints(
  ctx: ClosedServerPurgeRunContext,
  serverId: ServerId,
  kept: KeptChannels,
  batch: Batch,
  add: Add,
  blockedJoints: NonNullable<ClosedServerPurgeServerResult["blockedJoints"]>,
): Promise<boolean> {
  let blocked = false;
  for (const joint of kept.orphanedJoints) {
    // The closed members not yet purged, and which of them the flag gives `delete` (ctx.stillDelete), read before
    // the plan's transaction; one that turned up since (closed past its 30 days meanwhile) holds the joint.
    const peers = await batch((tx) => closedPeersOf(tx, joint.jointId, serverId, ctx.clock()));
    const peersDeleting = new Set<ServerId>();
    for (const peer of peers) if (await ctx.stillDelete(peer)) peersDeleting.add(peer);
    const plan = await batch(async (tx) => {
      // Serialized with an invite's accept and an external connect, which take it before adding a projection (jointLifecycleLock.ts).
      await lockJointLifecycle(tx, joint.jointId);
      if (!(await stillOrphaned(tx, joint.jointId, serverId, ctx.clock()))) return null;
      const planned = await jointDeletionOf(tx, joint, serverId, ctx.clock());
      const heldPeers = planned.closedPeers.filter((peer) => !peersDeleting.has(peer));
      // A channel an open server still sees, or a closed member the flag holds: nothing of the joint is touched, invites included.
      if (planned.liveCopies.length === 0 && heldPeers.length === 0) await cancelJointInvites(tx, planned, add);
      return { ...planned, heldPeers };
    });
    if (!plan) {
      add("joints_kept", 1);
      continue;
    }
    if (plan.liveCopies.length > 0) {
      const byServer = new Map<ServerId, number>();
      for (const copy of plan.liveCopies) byServer.set(copy.serverId, (byServer.get(copy.serverId) ?? 0) + 1);
      blockedJoints.push({ jointId: joint.jointId, reason: "live_copy", servers: [...byServer].map(([blocker, channels]) => ({ serverId: blocker, channels })) });
      blocked = true;
      add("joints_blocked", 1);
      add("joints_blocked_live_copy", 1);
      add("joint_live_copies", plan.liveCopies.length);
      continue;
    }
    if (plan.heldPeers.length > 0) {
      blockedJoints.push({ jointId: joint.jointId, reason: "closed_peer_held", servers: plan.heldPeers.map((peer) => ({ serverId: peer, channels: 0 })) });
      blocked = true;
      add("joints_blocked", 1);
      add("joints_blocked_closed_peer", 1);
      continue;
    }
    // This server's own app objects homed in the joint first (its apps step kept them while the joint was blocked,
    // keptChannelsOf), then the other members' already purged, whose purge will not visit them again. Each told
    // what it keeps by the apps step's own rule, the joints a held closed member blocks included (heldJointChannels;
    // Tenny, #55 f6b428d6: else deleting J1 would take what of the server is homed in a still-held J2), less this
    // joint. Accepted residue: a peer's flag turned from `delete` between the apps step and the joint step's plan
    // leaves the joint whole with the objects already gone; only a person changing the flag opens that window.
    for (const peer of [serverId, ...plan.purgedPeers]) {
      const peerKept = await batch((tx) => keptChannelsOf(tx, peer, ctx.clock()));
      const peerHeld = await heldJointChannels(peer, peerKept, ctx.clock(), (other) => ctx.stillDelete(other), batch);
      for (const app of ctx.apps) {
        if (!app.purgeServer) continue;
        for (;;) {
          const answer = await batch(async (executor) => {
            const keep = [...new Set([...(await keptChannelsOf(executor, peer, ctx.clock())).apps, ...peerHeld])].filter((id) => !plan.all.has(id));
            return app.purgeServer!(peer, { executor, limit: APP_BATCH, mode: "delete", keepChannelIds: keep });
          });
          for (const [key, n] of Object.entries(answer.counts)) add(`joint_peer_app_${snake(app.id)}_${snake(key)}`, n);
          if (!answer.remaining) break;
        }
      }
    }
    let left = false;
    for (const channelId of [...plan.children, ...plan.peerCopies]) {
      const outcome = await purgeChannel(ctx, channelId, batch, add);
      if (outcome !== "deleted") {
        left = true;
        add(`joint_channels_blocked_${outcome}`, 1);
      }
    }
    const last = [...(plan.ownCopy ? [plan.ownCopy] : []), plan.canonicalChannelId];
    if (!left) {
      for (const channelId of last) {
        const outcome = await purgeChannel(ctx, channelId, batch, add, { keepRow: true });
        if (outcome !== "drained") {
          left = true;
          add(`joint_channels_blocked_${outcome}`, 1);
        }
      }
    }
    if (!left) {
      try {
        const finished = await batch(async (tx) => {
          await tx.execute(sql`SELECT id FROM joint_channels WHERE id = ${joint.jointId}::uuid FOR UPDATE`);
          if (!(await stillOrphaned(tx, joint.jointId, serverId, ctx.clock()))) return false;
          for (const channelId of last) {
            const outcome = await finishChannel(tx, channelId, add);
            if (outcome !== "deleted") throw new JointNotFinished(outcome);
          }
          return true;
        });
        add(finished ? "joints_deleted" : "joints_kept", 1);
      } catch (error) {
        if (error instanceof JointNotFinished) add(`joint_channels_blocked_${error.outcome}`, 1);
        else if (sqlstateOf(error) === FOREIGN_KEY_VIOLATION) add("joint_channels_blocked_fk", 1);
        else throw error;
        left = true;
      }
    }
    if (left) {
      blocked = true;
      add("joints_blocked", 1);
    }
  }
  return blocked;
}

/**
 * The channels of each orphaned joint (KeptChannels.orphanedJoints) a closed
 * member not yet purged holds: one the flag (`isDelete`) does not give
 * `delete` (JointDeletion.closedPeers; v1.64.0 static review L7). The joint
 * step leaves such a joint whole, so the apps step and the count keep what
 * of the server is homed in it, as keptChannelsOf keeps a joint an open
 * server still sees (L6). Here, not in keptChannelsOf, which reads no flag.
 * `read`: the caller's batch or read-only transaction.
 */
export async function heldJointChannels(
  serverId: ServerId,
  kept: KeptChannels,
  now: Date,
  isDelete: (peer: ServerId) => Promise<boolean>,
  read: <T>(work: (tx: DatabaseExecutor) => Promise<T>) => Promise<T>,
): Promise<string[]> {
  if (kept.orphanedJoints.length === 0) return [];
  const appsKept = new Set(kept.apps);
  const joints = await read((tx) => orphanedJointChannelsOf(tx, kept.orphanedJoints, serverId));
  const held: string[] = [];
  for (const joint of joints) {
    // A joint an open server still sees is in kept.apps already.
    if ([...joint.all].every((id) => appsKept.has(id))) continue;
    const peers = await read((tx) => closedPeersOf(tx, joint.jointId, serverId, now));
    for (const peer of peers) {
      if (await isDelete(peer)) continue;
      held.push(...joint.all);
      break;
    }
  }
  return held;
}

/**
 * The plan step of an orphaned joint, before anything of it is drained: its
 * open invites end, so no live server accepts an old one into a joint being
 * emptied (Archer, #55 review 1). The joint's own invites
 * (joint_channel_invites, of it and of its threads and task conversations)
 * go `revoked`, as nothing else would end them (acceptJointChannelInvite only
 * expires one on use); each of its channels' external invites
 * (channel_external_invites: emailed, server-connect and self_connect ones)
 * as an archive ends them (revokeOpenInvitesForArchivedChannel: their pending
 * approval requests cancelled; one whose conversion is still running is left,
 * and its channel then blocks as `conversion`). Under the joint's lifecycle
 * lock, which an accept takes too. Nobody revoked them: no actor recorded.
 * Each revoked invite's invitee is pinged (joint-invites list) after commit.
 */
async function cancelJointInvites(tx: DatabaseExecutor, plan: JointDeletion, add: Add): Promise<void> {
  const channelIds = [...plan.all];
  const revoked = rowsOf<{ toServerId: string; invitedUserId: string }>(await tx.execute(sql`
    UPDATE joint_channel_invites SET status = 'revoked'
     WHERE status = 'pending'
       AND joint_channel_id IN (SELECT id FROM joint_channels WHERE id = ${plan.jointId}::uuid OR canonical_channel_id = ANY(${uuidArray(channelIds)}))
    RETURNING to_server_id::text AS "toServerId", invited_user_id::text AS "invitedUserId"`));
  add("joint_invites_revoked", revoked.length);
  // The invitees' servers are live ones: their open invite lists drop the revoked invites (sent after the commit).
  announceJointInvitesChanged(revoked);
  const withOpen = await tx.selectDistinct({ id: channelExternalInvites.channelId }).from(channelExternalInvites)
    .where(and(inArray(channelExternalInvites.channelId, channelIds), inArray(channelExternalInvites.status, [...OPEN_EXTERNAL_INVITE_STATUSES])))
    .orderBy(channelExternalInvites.channelId);
  // As channelService's archive does: a dynamic import (externalInviteService reaches back into the channel services).
  const { revokeOpenInvitesForArchivedChannel } = await import("./externalInviteService");
  for (const channel of withOpen) add("joint_external_invites_revoked", await revokeOpenInvitesForArchivedChannel(tx, channel.id, null));
}

/** A conversion job not yet done or canceled: the start's and the connect's active set (failed is still the channel's, to retry or cancel). */
const CONVERSION_UNDER_WAY = ["pending", "running", "failed"] as const;

/**
 * Whether a conversion is under way on the channel (its source) or on its
 * parent (it is a thread or task conversation of a source), read with the
 * channel row locked FOR UPDATE first. A start locks its source row FOR
 * UPDATE before it inserts its job, and the job's insert takes the row FOR
 * KEY SHARE: a start ahead of this lock commits first and its job is read
 * here (each statement reads what committed before it); one behind it waits,
 * then finds the row deleted and is refused. Reading the jobs before the lock
 * would miss a start that commits in between, and the delete would then take
 * its job by cascade. A thread or task conversation also holds its parent
 * FOR KEY SHARE, so a start on the parent cannot commit between the read and
 * the delete.
 */
async function conversionUnderWay(tx: DatabaseExecutor, channelId: string): Promise<boolean> {
  // A thread's source is its parent. Lock the parent first (FOR KEY SHARE: it
  // waits out a start holding it FOR UPDATE, and a later start waits for this
  // commit), then the channel itself: the order a start takes them in.
  const [peek] = await tx.select({ parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, channelId));
  if (!peek) return false;
  if (peek.parentChannelId) {
    await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, peek.parentChannelId)).for("key share");
  }
  const [row] = await tx.select({ parentChannelId: channels.parentChannelId }).from(channels)
    .where(eq(channels.id, channelId)).for("update");
  if (!row) return false;
  const sources = row.parentChannelId ? [channelId, row.parentChannelId] : [channelId];
  const [job] = await tx.select({ id: channelConversionJobs.id }).from(channelConversionJobs)
    .where(and(inArray(channelConversionJobs.sourceChannelId, sources), inArray(channelConversionJobs.status, [...CONVERSION_UNDER_WAY])))
    .limit(1);
  return Boolean(job);
}

/**
 * `keepRow`: everything but the channel row itself ("drained"); the joint
 * step deletes the row in its last transaction (purgeOrphanedJoints).
 */
async function purgeChannel(ctx: ClosedServerPurgeRunContext, channelId: string, batch: Batch, add: Add, options: { keepRow?: boolean } = {}): Promise<ChannelOutcome | "drained"> {
  // A Guest's channel: not cleared by this version (header).
  const blocker = await batch(async (tx) => {
    const [guest] = await tx.select({ userId: serverMembers.userId }).from(serverMembers)
      .where(eq(serverMembers.guestChannelId, channelId)).limit(1);
    if (guest) return "guest" as const;
    // Before any message goes; checked again, race-safe, before the channel row goes (finishChannel).
    return await conversionUnderWay(tx, channelId) ? "conversion" as const : null;
  });
  if (blocker) return blocker;

  try {
    // Blockers before messages: a bridge's rows on the channel and its messages.
    if (await batch((tx) => channelHasBridgeRows(tx, channelId))) {
      add("channels_bridge_cleared", 1);
      // ROW_BATCH rows a batch; the run's message cap stops it like the message batches.
      await clearChannelBridgeRows(channelId, batch, add, {
        size: ctx.bridgeRowBatch ?? ROW_BATCH,
        beforeBatch: () => {
          if (ctx.messagesLeft <= 0) throw new ClosedServerPurgeRunStop("message_cap");
        },
      });
    }
    for (;;) {
      for (;;) {
        if (ctx.messagesLeft <= 0) throw new ClosedServerPurgeRunStop("message_cap");
        const size = Math.min(ctx.messageBatch, ctx.messagesLeft);
        const started = performance.now();
        const n = await batch((tx) => deleteMessageBatch(tx, channelId, size, add));
        const ms = performance.now() - started;
        ctx.messagesLeft -= n;
        if (ms < 1_000) ctx.messageBatch = Math.min(MESSAGE_BATCH_MAX, ctx.messageBatch * 2);
        else if (ms > 3_000) ctx.messageBatch = Math.max(MESSAGE_BATCH_MIN, Math.floor(ctx.messageBatch / 2));
        if (n < size) break;
      }
      // "more": attachments (or a late message) are left; every pass goes through the run's guards.
      const done = await batch((tx) => finishChannel(tx, channelId, add, options));
      if (done !== "more") return done;
    }
  } catch (error) {
    if (sqlstateOf(error) === FOREIGN_KEY_VIOLATION) return "fk";
    throw error;
  }
}

/** Lock the attachments' objects, remove the attachments' holds and delete the rows; returns the objects to collect. */
async function deleteAttachments(tx: DatabaseExecutor, rows: Array<{ id: string; objectId: string }>, add: Add): Promise<string[]> {
  if (rows.length === 0) return [];
  const objectIds = [...new Set(rows.map((row) => row.objectId))].sort();
  // FOR UPDATE first, as every collector does: a hold added meanwhile either commits first or finds the object gone.
  await tx.execute(sql`SELECT id FROM attachment_objects WHERE id IN (${sql.join(objectIds.map((id) => sql`${id}::uuid`), sql`, `)}) ORDER BY id FOR UPDATE`);
  add("attachment_holds_removed", await removeAttachmentObjectHoldsWithExecutor(tx, rows.map((row) => ({ holderType: "attachment" as const, holderId: row.id, objectId: row.objectId }))));
  const deleted = await tx.delete(attachments).where(inArray(attachments.id, rows.map((row) => row.id))).returning({ id: attachments.id });
  add("attachments_deleted", deleted.length);
  return objectIds;
}

/**
 * Queue each object nothing refers to any more for the GC, one with a copy in
 * the old CDN bucket like any other (header: owner decision, 2026-11-10); an
 * object still held elsewhere (a forwarded copy's own hold) is left. Runs
 * after the rows derived from it are deleted, in the same transaction.
 */
async function collectObjects(tx: DatabaseExecutor, objectIds: string[], add: Add): Promise<void> {
  if (objectIds.length === 0) return;
  const now = await resolveAttachmentLifecycleDatabaseNow(tx);
  for (const objectId of objectIds) {
    const token = await claimObjectGcIfUnreferencedWithExecutor(tx, objectId, now);
    add(token ? "attachment_objects_gc_queued" : "attachment_objects_still_referenced", 1);
  }
}

/** One batch of a channel's oldest messages and what hangs on them. Returns how many messages it deleted. */
async function deleteMessageBatch(tx: DatabaseExecutor, channelId: string, size: number, add: Add): Promise<number> {
  const ids = (await tx.select({ id: messages.id }).from(messages)
    .where(eq(messages.channelId, channelId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(size)).map((row) => row.id);
  if (ids.length === 0) return 0;
  const linked = await tx.select({ id: attachments.id, objectId: attachments.objectId }).from(attachments)
    .where(inArray(attachments.messageId, ids));
  const objectIds = await deleteAttachments(tx, linked, add);
  // tasks.message_id has no ON DELETE action (a pre-v2 task's host message).
  await tx.update(tasks).set({ messageId: null }).where(inArray(tasks.messageId, ids));
  const deleted = await tx.delete(messages).where(and(eq(messages.channelId, channelId), inArray(messages.id, ids))).returning({ id: messages.id });
  add("messages_deleted", deleted.length);
  await collectObjects(tx, objectIds, add);
  return deleted.length;
}

/** Once a channel's messages are gone: its other rows, then the row itself. "more" when attachments are left for another batch. */
async function finishChannel(tx: DatabaseExecutor, channelId: string, add: Add, options: { keepRow?: boolean } = {}): Promise<ChannelOutcome | "more" | "drained"> {
  if (await conversionUnderWay(tx, channelId)) return "conversion";
  const rest = await tx.select({ id: attachments.id, objectId: attachments.objectId }).from(attachments)
    .where(or(eq(attachments.channelId, channelId), eq(attachments.pendingChannelId, channelId)))
    .limit(ROW_BATCH);
  if (rest.length > 0) {
    await collectObjects(tx, await deleteAttachments(tx, rest, add), add);
    return "more";
  }
  // A message that arrived after the message batches (a closed server takes none; a guard all the same).
  const [message] = await tx.select({ id: messages.id }).from(messages).where(eq(messages.channelId, channelId)).limit(1);
  if (message) return "more";
  const [child] = await tx.select({ id: channels.id }).from(channels).where(eq(channels.parentChannelId, channelId)).limit(1);
  if (child) return "child";

  const workflows = await tx.delete(workflowInstances).where(eq(workflowInstances.channelId, channelId)).returning({ id: workflowInstances.id });
  add("workflow_instances_deleted", workflows.length);
  // A task whose conversation channel is still there keeps the channel (its delete would cascade into that conversation).
  const [taskWithConversation] = await tx.select({ id: tasks.id }).from(tasks)
    .innerJoin(channels, eq(channels.taskId, tasks.id))
    .where(eq(tasks.channelId, channelId)).limit(1);
  if (taskWithConversation) return "child";
  const deletedTasks = await tx.delete(tasks).where(eq(tasks.channelId, channelId)).returning({ id: tasks.id });
  add("tasks_deleted", deletedTasks.length);
  await tx.delete(agentLounges).where(eq(agentLounges.channelId, channelId));
  await tx.delete(channelServerConnectRequests).where(eq(channelServerConnectRequests.channelId, channelId));
  await tx.delete(channelExternalInvites).where(eq(channelExternalInvites.channelId, channelId));
  if (options.keepRow) return "drained";
  const deleted = await tx.delete(channels).where(eq(channels.id, channelId)).returning({ id: channels.id });
  add("channels_deleted", deleted.length);
  return "deleted";
}
