import { HistoryReadError, historyRefusalReason } from "./historyReplicaError";
import { historyReplayRefusals } from "./historyReplicaMetrics";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import * as schema from "./schema";
import { canReadHistoryReplica, hasHistoryReplicaQuorum, HISTORY_REPLAY_TOLERANCE_US, type HistoryFleetObservation, type HistoryPrimarySnapshot } from "./historyReplicaAdmission";
import { runWithHistoryTransaction, type DatabaseTransaction } from "./ambientTransaction";
import { attachPoolClientErrorHandler } from "./pgPoolErrorHandler";

function endpoint(value: string | undefined) {
  if (!value) return null;
  const url = new URL(value);
  if (!["postgresql:", "postgres:"].includes(url.protocol)) return null;
  return url.hostname.toLowerCase().replace(/-pooler(?=\.)/, "");
}

/** No default connection allowance. The staging owner supplies the measured per-task budget. */
export function createHistoryReplicaPool(env: NodeJS.ProcessEnv) {
  if (env.DEPLOYMENT_ENV !== "staging" || env.R5_CHANNEL_HISTORY_ENABLED !== "1") return null;
  const url = env.DATABASE_URL_GENERAL_READ_REPLICA;
  const max = Number(env.R5_CHANNEL_HISTORY_MAX_CONNECTIONS);
  if (!url || !Number.isSafeInteger(max) || max <= 0) return null;
  const host = endpoint(url);
  if (!host || !env.DATABASE_URL ||
    host === endpoint(env.DATABASE_URL) || host === endpoint(env.DATABASE_URL_READ_REPLICA)) return null;

  const pool = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 750,
    application_name: "r5-channel-history",
  });
  attachPoolClientErrorHandler(pool, "history-replica");
  pool.on("error", err => console.error("[history-replica] idle client disconnected", err.message));
  let reserved = 0;
  return {
    close: () => pool.end(),
    async read<T>(
      taskId: string,
      getPrimarySnapshot: () => HistoryPrimarySnapshot,
      getFleet: () => Promise<HistoryFleetObservation | null>,
      read: (tx: DatabaseTransaction) => Promise<T>,
      onReplayGap?: (ms: number) => void,
    ): Promise<T> {
      // Count pending connects too. Reserving before the first await ensures two
      // arrivals cannot both see the final socket as available.
      if (reserved >= max) throw new HistoryReadError("capacity");
      reserved++;
      try {
        const fleet = await getFleet();
        if (!fleet?.primaryCommitMicros || !hasHistoryReplicaQuorum(taskId, fleet, Date.now())) {
          throw new HistoryReadError("no_quorum");
        }
        const client = await pool.connect();
        let discard = false;
        try {
          const db = drizzle(client, { schema });
          return await db.transaction(async tx => {
            await tx.execute(sql`SET LOCAL statement_timeout = 750`);
            const result = await tx.execute(sql`
              SELECT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'on'
                AND pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() AS eligible,
                (extract(epoch from pg_last_xact_replay_timestamp()) * 1000000)::bigint::text AS replay_us
            `);
            const now = Date.now();
            const row = result.rows[0];
            const current = {
              observedAtMs: now,
              receivedWalFullyReplayed: row?.eligible === true,
              replayCommitMicros: typeof row?.replay_us === "string" ? BigInt(row.replay_us) : null,
            };
            if (current.replayCommitMicros !== null) {
              onReplayGap?.(Number(fleet.primaryCommitMicros! - current.replayCommitMicros) / 1000);
            }
            if (!current.receivedWalFullyReplayed || current.replayCommitMicros === null ||
                current.replayCommitMicros < fleet.primaryCommitMicros! - HISTORY_REPLAY_TOLERANCE_US) {
              historyReplayRefusals.inc();
              throw new HistoryReadError("replay_behind");
            }
            if (current.replayCommitMicros > fleet.primaryCommitMicros! + HISTORY_REPLAY_TOLERANCE_US) {
              throw new HistoryReadError("unexpected_writer");
            }
            if (!canReadHistoryReplica(getPrimarySnapshot(), taskId, fleet, current, now)) {
              throw new HistoryReadError("local_probe");
            }
            return runWithHistoryTransaction(tx, () => read(tx));
          }, { accessMode: "read only", isolationLevel: "repeatable read" });
        } catch (error) {
          const reason = historyRefusalReason(error);
          discard = reason === "timeout" || reason === "client_closed";
          throw error;
        } finally {
          client.release(discard);
        }
      } finally {
        reserved--;
      }
    },
  };
}
