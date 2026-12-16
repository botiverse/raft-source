#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * #botiverse-raft-IM-bridge:#93: Slack "Also send to channel" replies lost
 * before v1.64.0 survive only in their echo, quarantined as
 * invalid_event_shape. The running servers classify every such receipt (stage
 * 1, services/slackBroadcastEchoRecovery.ts). This script reads the result.
 *
 *   summary   Read-only: the stage-1 table (per branch: receipts, servers,
 *             channels, earliest/latest held_at, first retention expiry), then
 *             per UTC day how many receipts a redelivery could need expire.
 *             Run it on a replica.
 *
 * Redelivery (stage 2) is not part of this release.
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server ops:slack-echo-recovery -- summary
 * Runbook: docs/operations/slack-bridge-production-app.md (Broadcast replies).
 */
import { closeDatabase, getDb, initDatabase, type Database } from "../src/db/index";
import { readSlackEchoRecoveryExpiry, readSlackEchoRecoverySummary } from "../src/services/slackBroadcastEchoRecovery";

export type EchoRecoveryOptions = { command: "summary" };

export function parseArgs(argv: readonly string[]): EchoRecoveryOptions {
  const [command, ...args] = argv[0] === "--" ? argv.slice(1) : [...argv];
  if (command === "summary" && args.length === 0) return { command };
  throw new Error("usage: summary");
}

export async function runEchoRecovery(_options: EchoRecoveryOptions, deps: { db?: Database; log?: (line: string) => void } = {}) {
  const db = deps.db ?? getDb();
  const log = deps.log ?? ((line: string) => console.log(line));
  const rows = await readSlackEchoRecoverySummary(db);
  for (const row of rows) log(`[SLACK_ECHO_RECOVERY_SUMMARY] ${JSON.stringify(row)}`);
  const expiry = await readSlackEchoRecoveryExpiry(db);
  for (const row of expiry) log(`[SLACK_ECHO_RECOVERY_EXPIRY] ${JSON.stringify(row)}`);
  return { rows, expiry };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  await initDatabase(url, undefined, { log: () => {} });
  try {
    await runEchoRecovery(options);
  } finally {
    await closeDatabase();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
