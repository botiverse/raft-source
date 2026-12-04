import { sql } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { oauthAppInstallationTokens } from "../db/schema";
import { recordTraceEvent } from "../tracing/semanticTrace";

/**
 * Every App installation API token (audience `raft:app-installation-api`, 10m
 * TTL) inserts a row into `oauth_app_installation_tokens`; nothing previously
 * removed expired rows, so a single active App accumulates ~144 rows/day per
 * installed Server (~7k–8k expired rows per Server after 2 months). An expired
 * row can never authenticate (`verifyAppInstallationCredential` requires
 * `expires_at > now`) and its issuance is already recorded in
 * `integration_audit_events` (`installation.token_issued`). Keep expired rows
 * for 7 days for short-term debugging, then delete them in bounded batches.
 */
export const APP_INSTALLATION_TOKEN_RETENTION_DAYS = 7;
export const APP_INSTALLATION_TOKEN_RETENTION_BATCH_SIZE = 500;
/** One hourly tick stops starting batches after this long. */
export const APP_INSTALLATION_TOKEN_RETENTION_BUDGET_MS = 20_000;
/** Pause between batches, so live token mints and revokes interleave. */
export const APP_INSTALLATION_TOKEN_RETENTION_PAUSE_MS = 100;

export type AppInstallationTokenRetentionResult = {
  deleted: number;
  batches: number;
  durationMs: number;
  yielded: boolean;
};

/**
 * The hourly maintenance (server.ts, `prune_expired_app_installation_tokens`):
 * delete installation tokens whose `expires_at` passed over the retention
 * window ago (whether revoked early or expired naturally), oldest first
 * through `idx_oauth_app_installation_tokens_expiry`, in small batches by the
 * locked rows' `ctid` until none remain or the time budget runs out.
 *
 * One replica claims each maintenance cycle (maintenanceCycle.ts). Each batch
 * also takes a transaction advisory lock first, and a run that finds it held
 * stops (`yielded`), so overlapping ticks or manual runs never contend.
 */
export async function pruneExpiredAppInstallationTokens(opts: {
  now?: Date;
  batchSize?: number;
  budgetMs?: number;
  pauseMs?: number;
} = {}): Promise<AppInstallationTokenRetentionResult> {
  const now = opts.now ?? currentDate();
  const cutoff = new Date(now.getTime() - APP_INSTALLATION_TOKEN_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? APP_INSTALLATION_TOKEN_RETENTION_BATCH_SIZE));
  const budgetMs = opts.budgetMs ?? APP_INSTALLATION_TOKEN_RETENTION_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? APP_INSTALLATION_TOKEN_RETENTION_PAUSE_MS;
  const startedAt = Date.now();
  let deleted = 0;
  let batches = 0;
  let yielded = false;
  try {
    for (;;) {
      const ids = await getDb().transaction(async (tx) => {
        const lock = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('oauth_app_installation_tokens.retention')) AS locked`,
        );
        if (!lock.rows[0]?.locked) return null;
        const result = await tx.execute<{ id: string }>(sql`
          DELETE FROM ${oauthAppInstallationTokens}
          WHERE ctid = ANY(ARRAY(
            SELECT token.ctid FROM ${oauthAppInstallationTokens} token
            WHERE token.expires_at < ${cutoff}
            ORDER BY token.expires_at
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
    recordTraceEvent("oauth_app_installation_tokens.retention", {
      event_kind: "oauth_app_installation_tokens_retention",
      deleted,
      batches,
      yielded,
      duration_ms: Date.now() - startedAt,
    });
  }
  return { deleted, batches, durationMs: Date.now() - startedAt, yielded };
}
