#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Support's read of one server's Feishu bridge (F7; docs/operations/feishu-bridge.md "Support health check"):
 * the connection, its pairs (state, reason, epochs, privacy proof, what the channel's members see), the outbound
 * problems by kind (F5b's rules, every page) and the inbound queues by state. Database only, read-only: every
 * connection is opened with default_transaction_read_only=on and the script refuses to run otherwise. It never
 * calls Feishu and never acts as a person; a live group check is an owner's or admin's
 * POST /api/im-bridges/feishu/provisioning/channel-pairs/preflight from their own session.
 *
 * Prints one JSON object: states, reason codes, row ids, times and counts only (no secret, message text, Feishu
 * user or chat id).
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server ops:feishu-bridge-health -- --server <server id>
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { closeDatabase, initDatabase } from "../src/db/index";
import { readFeishuBridgeHealth } from "../src/services/feishuBridgeHealth";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** This script's own fixed messages (usage, URL scheme, read-only setup): safe to print as they are. */
class FeishuBridgeHealthUsageError extends Error {}

/**
 * What the script prints when it fails (peng #80): its own fixed messages as they are; anything else only as a bounded
 * class (SQLSTATE or the error's name) and the next step, never an error's message, which for a database error
 * carries the SQL and its bound parameters (Feishu ids, tenant keys).
 */
export function describeFeishuBridgeHealthFailure(error: unknown): string {
  if (error instanceof FeishuBridgeHealthUsageError) return error.message;
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 6; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) {
      return `database error SQLSTATE ${code}: check the read replica's address and the role's read grants on the bridge tables`;
    }
    current = (current as { cause?: unknown }).cause;
  }
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/u.test(error.name) ? error.name : "Error";
  return `unexpected ${name}: check DATABASE_URL (a read replica's direct address) and that the database is reachable`;
}

export function parseFeishuBridgeHealthArgs(argv: readonly string[]): { serverId: string } {
  const index = argv.indexOf("--server");
  const serverId = index >= 0 ? argv[index + 1] : undefined;
  if (!serverId || !UUID.test(serverId)) throw new FeishuBridgeHealthUsageError("usage: ops:feishu-bridge-health -- --server <server id>");
  return { serverId };
}

/**
 * Only a PostgreSQL server, checked before anything connects: initDatabase on any other URL (a pglite:// directory)
 * would create a database and run migrations, which a read-only check must never do (peng #80).
 */
export function feishuBridgeHealthDatabaseUrl(value: string | undefined): string {
  if (!value) throw new FeishuBridgeHealthUsageError("DATABASE_URL is required");
  let protocol: string;
  try {
    protocol = new URL(value).protocol;
  } catch {
    throw new FeishuBridgeHealthUsageError("DATABASE_URL must be a postgres:// or postgresql:// URL");
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    throw new FeishuBridgeHealthUsageError("DATABASE_URL must be a postgres:// or postgresql:// URL (a read replica's direct address)");
  }
  return value;
}

async function main() {
  const { serverId } = parseFeishuBridgeHealthArgs(process.argv.slice(2));
  const databaseUrl = feishuBridgeHealthDatabaseUrl(process.env.DATABASE_URL);
  // Every pooled connection read-only, enforced by PostgreSQL (node-postgres reads PGOPTIONS).
  process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ""} -c default_transaction_read_only=on`.trim();
  const db = await initDatabase(databaseUrl, undefined, { log: () => {} });
  try {
    const [mode] = (await db.execute(sql`SHOW default_transaction_read_only`) as unknown as { rows: Array<{ default_transaction_read_only: string }> }).rows;
    if (mode?.default_transaction_read_only !== "on") throw new FeishuBridgeHealthUsageError("refusing to run: the database connection is not read-only");
    const report = await readFeishuBridgeHealth(db, serverId, new Date());
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await closeDatabase();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(`[FEISHU_HEALTH_FAILED] ${describeFeishuBridgeHealthFailure(error)}`);
    process.exit(1);
  });
}
