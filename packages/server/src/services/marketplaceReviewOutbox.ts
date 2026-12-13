import { primaryJobReady } from "../db/primaryAvailability";
import { and, asc, count, eq, inArray, isNull, min, notInArray, sql } from "drizzle-orm";
import { clearClockInterval, currentDate, noopTracer, setClockInterval, type Tracer } from "@botiverse/raft-shared";
import { afterAmbientCommit } from "../db/ambientTransaction";
import { getDb, type DatabaseTransaction } from "../db/index";
import { MARKETPLACE_REVIEW_OUTBOX_KINDS, marketplaceReviewOutbox } from "../db/schema";
import { marketplaceReviewOutboxOldestUndeliveredAgeSeconds, marketplaceReviewOutboxUndeliveredRows } from "../metrics";
import { emitAgentUpdated } from "../routes/agentUpdatedBroadcast";
import { emitRemovedAppBots, type AppBotRemovalRuntime } from "../routes/appBotRemovalBroadcast";
import { recordTraceEvent, withTraceRoot } from "../tracing/semanticTrace";
import { emitAgentsRemovedFromDirectory } from "./appNotificationDeliveryService";
import { APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION, changedAppBots, syncAppBotIdentity } from "./appBotIdentitySync";
import { deliverReleaseNoteDecision } from "./appReleaseNoteReviewNotices";
import { announcePermissionUpdatesCommitted } from "./listChangedRealtime";
import { broadcastTasksUpdated } from "./taskMutationBroadcast";
import { emitAgentsInvalidatedToJointRooms, type AgentJointInvalidation } from "./actorUpdatedBroadcastService";

// What follows a marketplace review decision outside the database
// (#proj-apps:#50). The decision functions (marketplace_decide_publish_review,
// marketplace_approve_permission_review, the home move and the release note
// review entries) write one marketplace_review_outbox
// row per side effect in the decision's own transaction. App Admin calls them
// through its app_admin_* entries straight against Postgres (Raft's own review
// routes were removed, #proj-apps task #19). This module sends the rows, as
// those routes did after their commit:
//
//   app_bot_removed             an offline approval removed this bot:
//                               `agent.removed` queued for the Server's
//                               installations, `agent:deleted` to
//                               server:<id>, the credential revocation
//                               signal, its held activity forgotten
//                               (emitRemovedAppBots)
//   permission_updates_changed  `permission-updates:changed` to server:<id>
//   old_home_uninstall          App Admin moved the App's home away from this
//                               Server and chose to remove its installation
//                               there (install_id, only while it is still the
//                               one there): Raft's own uninstall runs on it in the
//                               row's savepoint (oauthService's
//                               uninstallOAuthClientInstallAfterHomeMove, a
//                               system uninstall with reason `home_moved`),
//                               then, after the commit, the tasks its Bot had
//                               claimed are told they are unclaimed
//   release_note_decided        App Admin approved, rejected or took down a
//                               release note (release_note_id): its writer is
//                               told in the row's savepoint, a person by an
//                               Activity notice, an agent by an inbox-only one
//                               (appReleaseNoteReviewNotices.ts); a failing
//                               notice is retried up to 3 times, then dropped
//   app_bot_identity_changed    the App's name or client id changed (the
//                               trigger oauth_clients_app_bot_identity_changed
//                               queues it for every writer): its bots on every
//                               Server take the new display name and handle in
//                               the row's savepoint (appBotIdentitySync.ts),
//                               then `agent:updated` / `actor:updated` for
//                               each one that changed, after the commit; at
//                               most APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION
//                               Servers per transaction (their handle locks
//                               are held until it commits): with more left
//                               the row stays undelivered and the poll drains
//                               the App again at once, in a new transaction
//
// The bot's credentials were already revoked by the decision itself; the
// signal only closes streams that were open (they re-validate against the
// database at their next heartbeat anyway).
//
// Delivery is at least once and in order per App among the kinds this
// version knows: one App's rows of those kinds go in `seq` order under a
// transaction-scoped advisory lock on the App, each marked
// delivered in that transaction after it is sent, and a row that fails stops
// its App's later rows until it goes. Each row is sent inside a savepoint, so
// a row whose database writes fail (the agent.removed queued for
// app_bot_removed) rolls back only those writes, and its attempt and error
// are still recorded. A crash between a send and the commit sends it again,
// which each kind tolerates (clients re-read; streams re-validate). Every
// replica polls every 5 s.
//
// A row of a kind this version does not know (a newer version wrote it: the
// replicas still on this version during a rolling deploy, or all of them after
// a rollback) is skipped and left as it is: not sent, not marked delivered, no
// attempt or error recorded, and it does not hold back its App's other rows. A
// replica that knows the kind delivers it on its next poll. It still counts in
// the backlog gauges, so one left behind by a rollback raises the stuck alert.

/** Advisory lock class ("MRVO"); the object id is hashtext(client_id). */
export const MARKETPLACE_REVIEW_OUTBOX_LOCK_CLASS = 0x4d52564f;
const DEFAULT_INTERVAL_MS = 5_000;
/** Apps per poll, oldest first, and rows per App per pass. */
const DEFAULT_APP_BATCH = 20;
const DEFAULT_ROW_BATCH = 200;
/** Transactions one poll gives an App whose row isn't done (APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION Servers each). */
const MAX_PASSES_PER_APP_PER_POLL = 50;

/** A row as read: `kind` may be one a newer version wrote. */
export type MarketplaceReviewOutboxRow = Omit<typeof marketplaceReviewOutbox.$inferSelect, "kind"> & { kind: string };

/** Skipped rows named in one poll's log line, at most. */
const SKIPPED_LOG_LIMIT = 20;

/** Where each kind of row is sent. A sink that throws leaves the row (and its App's later rows) for the next pass. */
export type MarketplaceReviewSideEffectSinks = {
  appBotRemoved(bot: { serverId: string; agentId: string }): Promise<void>;
  permissionUpdatesChanged(serverId: string): void;
  /** An old home's uninstall released these tasks' claims (its Bot's): `task:updated` to their surfaces. */
  tasksReleased?(taskIds: readonly string[]): Promise<void>;
  /** An old home's uninstall removed its Bot: `actor:invalidated` to the joint rooms on other servers that saw it. */
  agentsInvalidated?(invalidations: readonly AgentJointInvalidation[]): void;
  /** App bots whose display name or handle followed their App: `agent:updated` and `actor:updated`. */
  agentsUpdated?(bots: ReadonlyArray<{ serverId: string; agentId: string }>): void;
};

/** The production sinks: the same calls the review routes made after their commit. */
export function marketplaceReviewSideEffectSinks(runtime: AppBotRemovalRuntime): MarketplaceReviewSideEffectSinks {
  return {
    appBotRemoved: (bot) => emitRemovedAppBots(runtime, [bot]),
    permissionUpdatesChanged: (serverId) => announcePermissionUpdatesCommitted([serverId]),
    tasksReleased: (taskIds) => broadcastTasksUpdated(runtime.io, taskIds, "app bot uninstalled"),
    agentsInvalidated: (invalidations) => emitAgentsInvalidatedToJointRooms(runtime.io, invalidations),
    agentsUpdated: (bots) => {
      for (const bot of bots) emitAgentUpdated(runtime.io, bot.serverId, bot.agentId);
    },
  };
}

type MarketplaceReviewOutboxKind = (typeof MARKETPLACE_REVIEW_OUTBOX_KINDS)[number];

/** `more`: the row is not done; its writes so far commit, and it goes again in a new transaction. */
type DeliverOutcome = { more?: true } | void;

async function deliver(row: MarketplaceReviewOutboxRow, sinks: MarketplaceReviewSideEffectSinks, tx: DatabaseTransaction): Promise<DeliverOutcome> {
  // The drain reads only the kinds this version knows, so the cast holds; the
  // `never` below makes a kind added to MARKETPLACE_REVIEW_OUTBOX_KINDS without
  // a branch here a type error instead of a row that throws on every pass.
  const kind = row.kind as MarketplaceReviewOutboxKind;
  if (kind === "app_bot_removed") {
    if (!row.agentId) throw new Error("MARKETPLACE_REVIEW_OUTBOX_BOT_WITHOUT_AGENT");
    // The other installations on its Server are told it left the Agent
    // directory (agent.removed), queued in this row's savepoint. The
    // decision ran in SQL and does not say whether the Bot was in the
    // directory just before (a declined Bot was not): it is taken as listed.
    // A send that fails after it rolls it back with the savepoint; the event
    // is also named after this row, so the row going again never writes a
    // second one.
    await emitAgentsRemovedFromDirectory({
      listedBefore: [row.agentId],
      reason: "deleted",
      occurredAt: row.createdAt,
      eventId: () => row.id,
    }, tx);
    await sinks.appBotRemoved({ serverId: row.serverId, agentId: row.agentId });
    return;
  }
  if (kind === "permission_updates_changed") {
    sinks.permissionUpdatesChanged(row.serverId);
    return;
  }
  if (kind === "old_home_uninstall") {
    // The uninstall's writes are this row's savepoint's: a failure rolls them
    // back and the row goes again. Repeating it after a crash finds nothing
    // installed and changes nothing.
    if (!row.installId) throw new Error("MARKETPLACE_REVIEW_OUTBOX_OLD_HOME_WITHOUT_INSTALL");
    const { uninstallOAuthClientInstallAfterHomeMove } = await import("./oauthService");
    const { releasedTaskIds, jointInvalidations } = await uninstallOAuthClientInstallAfterHomeMove(tx, {
      serverId: row.serverId,
      clientId: row.clientId,
      installId: row.installId,
    });
    // Told once the drain commits (the tasks are read again then), as the
    // uninstall route tells them after its own commit.
    const tasksReleased = sinks.tasksReleased;
    if (releasedTaskIds.length > 0 && tasksReleased) {
      afterAmbientCommit(`marketplace-review-outbox:tasks:${row.id}`, () => void tasksReleased(releasedTaskIds));
    }
    // Its Bot's joint rooms on other servers (read before it was marked deleted), once the drain commits.
    const agentsInvalidated = sinks.agentsInvalidated;
    if (jointInvalidations.length > 0 && agentsInvalidated) {
      afterAmbientCommit(`marketplace-review-outbox:actors:${row.id}`, () => agentsInvalidated(jointInvalidations));
    }
    return;
  }
  if (kind === "release_note_decided") {
    // The note's writer is told (an Activity notice, or an agent's inbox-only
    // notice). A failure fails the row on its first two passes; on the third
    // it is logged and the row delivered without the notice, so it can't hold
    // the App's later rows for long. A repeat after a crash adds nothing (one
    // notice per note and decision).
    await deliverReleaseNoteDecision(row, tx);
    return;
  }
  if (kind === "app_bot_identity_changed") {
    // A few Servers per transaction (each one's handle lock is held until the
    // commit): with more left, the row stays undelivered and the drain runs it
    // again in a new transaction. Idempotent: a repeat after a crash finds the
    // Servers already done matching.
    const result = await syncAppBotIdentity(tx, { clientId: row.clientId, maxServers: APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION });
    const updated = changedAppBots(result);
    const agentsUpdated = sinks.agentsUpdated;
    if (updated.length > 0 && agentsUpdated) {
      afterAmbientCommit(`marketplace-review-outbox:bot-identity:${row.id}:${row.attempts}:${updated[0]!.agentId}`, () => agentsUpdated(updated));
    }
    return result.more ? { more: true } : undefined;
  }
  const unhandled: never = kind;
  throw new Error(`MARKETPLACE_REVIEW_OUTBOX_UNKNOWN_KIND:${String(unhandled)}`);
}

/** `more` (only when true): a row that isn't done ended the pass; drain the App again now, in a new transaction. */
export type MarketplaceReviewOutboxAppResult = { clientId: string; delivered: number; failed: number; busy: boolean; more?: true };

/**
 * One App's undelivered rows of the kinds this version knows, oldest first,
 * under the App's advisory lock:
 * each is sent inside a savepoint, then marked delivered in this transaction;
 * the first that fails has its savepoint rolled back (what it wrote, not the
 * rows before it), records its attempt and error, and ends the pass for this
 * App. An App another replica is draining is skipped as busy. A row of a kind
 * this version does not know is not read, so it is left untouched.
 */
export async function drainMarketplaceReviewOutboxApp(input: {
  clientId: string;
  sinks: MarketplaceReviewSideEffectSinks;
  rowBatchSize?: number;
}): Promise<MarketplaceReviewOutboxAppResult> {
  const { clientId, sinks } = input;
  return getDb().transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(
      sql`SELECT pg_catalog.pg_try_advisory_xact_lock(${MARKETPLACE_REVIEW_OUTBOX_LOCK_CLASS}, pg_catalog.hashtext(${clientId})) AS acquired`,
    );
    if (lock.rows[0]?.acquired !== true) return { clientId, delivered: 0, failed: 0, busy: true };
    // Skipping a kind this version does not know lets the App's later rows go
    // before it: a future kind whose delivery depends on per-App order (that
    // an earlier row of it was sent first, or that it is sent before a later
    // row) must not rely on this skip; it needs every replica to know it
    // before it is written.
    const rows: MarketplaceReviewOutboxRow[] = await tx.select().from(marketplaceReviewOutbox)
      .where(and(
        eq(marketplaceReviewOutbox.clientId, clientId),
        isNull(marketplaceReviewOutbox.deliveredAt),
        inArray(marketplaceReviewOutbox.kind, MARKETPLACE_REVIEW_OUTBOX_KINDS),
      ))
      .orderBy(asc(marketplaceReviewOutbox.seq))
      .limit(input.rowBatchSize ?? DEFAULT_ROW_BATCH);
    let delivered = 0;
    let failed = 0;
    for (const row of rows) {
      let outcome: DeliverOutcome;
      try {
        // A savepoint: a failed SQL statement in deliver aborts only it, so
        // the transaction can still record the failure below and commit the
        // rows delivered before it.
        outcome = await tx.transaction((savepoint) => deliver(row, sinks, savepoint));
      } catch (error) {
        await tx.update(marketplaceReviewOutbox).set({
          attempts: row.attempts + 1,
          lastError: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        }).where(eq(marketplaceReviewOutbox.id, row.id));
        failed += 1;
        break;
      }
      if (outcome?.more) {
        // Not done: what it wrote commits with this pass; it is not an
        // attempt that failed, and the App's later rows wait behind it.
        return { clientId, delivered, failed, busy: false, more: true as const };
      }
      await tx.update(marketplaceReviewOutbox).set({
        deliveredAt: currentDate(),
        attempts: row.attempts + 1,
        lastError: null,
      }).where(eq(marketplaceReviewOutbox.id, row.id));
      delivered += 1;
    }
    return { clientId, delivered, failed, busy: false };
  });
}

export type MarketplaceReviewOutboxDrainSummary = { apps: number; busy: number; delivered: number; failed: number };

/**
 * One poll: the Apps with undelivered rows of the kinds this version knows,
 * the one waiting longest first, each drained if no one else is. Rows of
 * other kinds are left; the poll names the oldest of them in one log line.
 */
export async function drainMarketplaceReviewOutbox(input: {
  sinks: MarketplaceReviewSideEffectSinks;
  appBatchSize?: number;
  rowBatchSize?: number;
}): Promise<MarketplaceReviewOutboxDrainSummary> {
  const first = min(marketplaceReviewOutbox.seq);
  const pending = await getDb().select({ clientId: marketplaceReviewOutbox.clientId, first })
    .from(marketplaceReviewOutbox)
    .where(and(isNull(marketplaceReviewOutbox.deliveredAt), inArray(marketplaceReviewOutbox.kind, MARKETPLACE_REVIEW_OUTBOX_KINDS)))
    .groupBy(marketplaceReviewOutbox.clientId)
    .orderBy(asc(first))
    .limit(input.appBatchSize ?? DEFAULT_APP_BATCH);
  try {
    await logSkippedMarketplaceReviewOutboxRows();
  } catch (error) {
    // Only the log line is lost; the Apps still drain.
    console.warn("[MarketplaceReviewOutbox] skipped-row read failed:", error instanceof Error ? error.message : String(error));
  }
  const summary: MarketplaceReviewOutboxDrainSummary = { apps: 0, busy: 0, delivered: 0, failed: 0 };
  for (const { clientId } of pending) {
    summary.apps += 1;
    try {
      let result = await drainMarketplaceReviewOutboxApp({ clientId, sinks: input.sinks, rowBatchSize: input.rowBatchSize });
      summary.delivered += result.delivered;
      summary.failed += result.failed;
      // A row that isn't done (an App bot identity sync with more Servers
      // left) goes on now, one short transaction at a time, up to a bound per poll.
      for (let pass = 1; result.more && pass < MAX_PASSES_PER_APP_PER_POLL; pass += 1) {
        result = await drainMarketplaceReviewOutboxApp({ clientId, sinks: input.sinks, rowBatchSize: input.rowBatchSize });
        summary.delivered += result.delivered;
        summary.failed += result.failed;
      }
      if (result.busy) summary.busy += 1;
    } catch (error) {
      // This App's pass rolled back (its rows stay undelivered); the others still go.
      summary.failed += 1;
      console.error("[MarketplaceReviewOutbox] App drain failed:", { clientId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return summary;
}

/** The skipped rows last logged by this process, so an unchanged set (a rollback that stays) is not logged every poll. */
let lastSkippedLogKey = "";

/** One info line naming the oldest undelivered rows of kinds this version does not know, when that set changes (none: no line). */
async function logSkippedMarketplaceReviewOutboxRows(): Promise<void> {
  const skipped = await getDb().select({ id: marketplaceReviewOutbox.id, kind: sql<string>`${marketplaceReviewOutbox.kind}` })
    .from(marketplaceReviewOutbox)
    .where(and(isNull(marketplaceReviewOutbox.deliveredAt), notInArray(marketplaceReviewOutbox.kind, [...MARKETPLACE_REVIEW_OUTBOX_KINDS])))
    .orderBy(asc(marketplaceReviewOutbox.seq))
    .limit(SKIPPED_LOG_LIMIT);
  const key = skipped.map((row) => `${row.kind}:${row.id}`).join(", ");
  if (key === lastSkippedLogKey) return;
  lastSkippedLogKey = key;
  if (skipped.length === 0) return;
  console.info("[MarketplaceReviewOutbox] left rows of kinds this version does not know:", key);
}

/** The oldest undelivered row at the last successful read (null: none), so a failed read keeps the age growing. */
let oldestUndeliveredAt: Date | null = null;

/** Sets the backlog gauges from the table; on a failed read the age still advances from the last oldest row seen. */
export async function reportMarketplaceReviewOutboxBacklog(now: () => number = Date.now): Promise<void> {
  try {
    const [row] = await getDb().select({ rows: count(), oldest: min(marketplaceReviewOutbox.createdAt) })
      .from(marketplaceReviewOutbox)
      .where(isNull(marketplaceReviewOutbox.deliveredAt));
    oldestUndeliveredAt = row?.oldest ? new Date(row.oldest) : null;
    marketplaceReviewOutboxUndeliveredRows.set(Number(row?.rows ?? 0));
  } finally {
    const ageSeconds = oldestUndeliveredAt ? Math.max(0, (now() - oldestUndeliveredAt.getTime()) / 1000) : 0;
    marketplaceReviewOutboxOldestUndeliveredAgeSeconds.set(Math.round(ageSeconds));
  }
}

export function resetMarketplaceReviewOutboxBacklogForTests(): void {
  oldestUndeliveredAt = null;
  lastSkippedLogKey = "";
  marketplaceReviewOutboxOldestUndeliveredAgeSeconds.reset();
  marketplaceReviewOutboxUndeliveredRows.reset();
}

/** A delivered row is deleted this many days after its `delivered_at`; an undelivered one is never deleted. */
export const MARKETPLACE_REVIEW_OUTBOX_RETENTION_DAYS = 30;
export const MARKETPLACE_REVIEW_OUTBOX_RETENTION_BATCH_SIZE = 500;
/** One hourly tick stops starting batches after this long. */
export const MARKETPLACE_REVIEW_OUTBOX_RETENTION_BUDGET_MS = 20_000;
/** Pause between batches. */
export const MARKETPLACE_REVIEW_OUTBOX_RETENTION_PAUSE_MS = 100;

export type MarketplaceReviewOutboxRetentionResult = {
  deleted: number;
  batches: number;
  durationMs: number;
  yielded: boolean;
};

/**
 * The hourly maintenance (server.ts, `prune_delivered_marketplace_review_outbox`):
 * delete rows delivered over the retention window ago, in small batches (by
 * the locked rows' ctid) until none is left or the time budget runs out.
 * Nothing reads a delivered row again. A row still undelivered is never
 * deleted, however old: it is the backlog the gauges and the alert watch, and,
 * if its kind is one this version knows, its App's later rows wait behind it.
 *
 * No index serves delivered rows (idx_marketplace_review_outbox_undelivered
 * holds only the undelivered ones, which this must not touch), so a batch
 * reads the table in order and stops at the batch size. The table holds
 * about the retention window's decisions, a few rows each, plus what is
 * undelivered.
 *
 * Maintenance runs on every replica at once; each batch takes a transaction
 * advisory lock first, and a replica that finds it held stops (`yielded`), so
 * one replica deletes at a time.
 */
export async function pruneDeliveredMarketplaceReviewOutbox(opts: {
  now?: Date;
  batchSize?: number;
  budgetMs?: number;
  pauseMs?: number;
} = {}): Promise<MarketplaceReviewOutboxRetentionResult> {
  const now = opts.now ?? currentDate();
  const cutoff = new Date(now.getTime() - MARKETPLACE_REVIEW_OUTBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const batchSize = opts.batchSize ?? MARKETPLACE_REVIEW_OUTBOX_RETENTION_BATCH_SIZE;
  const budgetMs = opts.budgetMs ?? MARKETPLACE_REVIEW_OUTBOX_RETENTION_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? MARKETPLACE_REVIEW_OUTBOX_RETENTION_PAUSE_MS;
  const startedAt = Date.now();
  let deleted = 0;
  let batches = 0;
  let yielded = false;
  try {
    for (;;) {
      const ids = await getDb().transaction(async (tx) => {
        const lock = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('marketplace_review_outbox.retention')) AS locked`,
        );
        if (!lock.rows[0]?.locked) return null;
        const result = await tx.execute<{ id: string }>(sql`
          DELETE FROM ${marketplaceReviewOutbox}
          WHERE ctid = ANY(ARRAY(
            SELECT outbox.ctid FROM ${marketplaceReviewOutbox} outbox
            WHERE outbox.delivered_at IS NOT NULL
              AND outbox.delivered_at < ${cutoff}
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED))
          RETURNING id`);
        return result.rows;
      });
      if (!ids) {
        yielded = true;
        break;
      }
      batches += 1;
      deleted += ids.length;
      if (ids.length < batchSize || Date.now() - startedAt >= budgetMs) break;
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  } finally {
    recordTraceEvent("marketplace_review_outbox.retention", {
      event_kind: "marketplace_review_outbox_retention",
      deleted,
      batches,
      yielded,
      duration_ms: Date.now() - startedAt,
    });
  }
  return { deleted, batches, durationMs: Date.now() - startedAt, yielded };
}

/** The poll on every replica: drain, then the backlog gauges. */
export function startMarketplaceReviewOutboxWorker(input: {
  sinks: MarketplaceReviewSideEffectSinks;
  intervalMs?: number;
  tracer?: Tracer;
}): { stop(): void } {
  let stopped = false;
  let running = false;
  const tracer = input.tracer ?? noopTracer;
  const ready = primaryJobReady();
  const tick = async () => {
    if (!ready()) return;
    if (stopped || running) return;
    running = true;
    try {
      // Each drain is a root span. A failure also records the
      // `server.marketplace_review_outbox.error` event inside it.
      await withTraceRoot(
        tracer,
        "server.marketplace_review_outbox.drain",
        { surface: "server", kind: "internal" },
        () => drainMarketplaceReviewOutbox({ sinks: input.sinks }),
        "server.marketplace_review_outbox.error",
      );
    } catch (error) {
      console.error("[MarketplaceReviewOutbox] drain failed:", error instanceof Error ? error.message : String(error));
    }
    try {
      await reportMarketplaceReviewOutboxBacklog();
    } catch (error) {
      console.warn("[MarketplaceReviewOutbox] backlog read failed:", error instanceof Error ? error.message : String(error));
    } finally {
      running = false;
    }
  };
  const timer = setClockInterval(() => void tick(), input.intervalMs ?? DEFAULT_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  void tick();
  return {
    stop() {
      stopped = true;
      clearClockInterval(timer);
    },
  };
}
