#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Backfill the MCP account model's tables from the old rule, per Server (#wg-apps-ux:#61;
 * services/managedMcpAccountBackfill.ts says what it writes). Idempotent. Run on a Server right
 * before its `mcp_account_model` flag is turned on, then run scripts/mcp-account-diff.ts on it; the
 * flip goes ahead only on that diff's `unexplained = 0`. Production runs are ECS one-offs through
 * Arkbriar, `--apply` with a human's OK.
 *
 * Usage (dry run by default: the same plan, nothing written):
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server mcp:account-backfill -- --environment staging --server <id> [--server <id> ...]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server mcp:account-backfill -- --environment staging --all-servers [--apply]
 *
 * Output: one JSON line per Server (`event: "server"`, counts and ids only), then `event: "end"` with
 * the totals. Never a name, label, endpoint or secret.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { closeDatabase, getDb, initDatabase } from "../src/db";
import {
  applyMcpAccountBackfill,
  planMcpAccountBackfill,
  serversWithMcpApps,
  type McpAccountBackfillReport,
} from "../src/services/managedMcpAccountBackfill";

const PAGE = 200;

function fail(message: string): never {
  console.error(JSON.stringify({ event: "error", message }));
  process.exit(2);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    environment: { type: "string" },
    server: { type: "string", multiple: true },
    "all-servers": { type: "boolean" },
    apply: { type: "boolean" },
    "dry-run": { type: "boolean" },
  } });
  if (values.environment !== "staging" && values.environment !== "production" && values.environment !== "local") fail("--environment staging|production|local is required");
  if (Boolean(values.server?.length) === Boolean(values["all-servers"])) fail("give --server <id> (repeatable) or --all-servers");
  if (values.apply && values["dry-run"]) fail("--apply and --dry-run are exclusive");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) fail("DATABASE_URL is required");
  await initDatabase(databaseUrl, undefined, { log: () => {} });
  const mode = values.apply ? "apply" : "dry-run";
  console.log(JSON.stringify({ event: "start", mode, environment: values.environment, startedAt: new Date().toISOString() }));
  const totals = { servers: 0, apps: 0, agents: 0, sharedAccounts: 0, personalAccounts: 0, exclusions: 0, namedShared: 0, multiShared: 0, sharedNoDefault: 0, unvouchedUnused: 0, written: 0 };
  const run = async (serverId: string) => {
    const report: McpAccountBackfillReport = values.apply
      ? await applyMcpAccountBackfill(getDb(), serverId)
      : await planMcpAccountBackfill(getDb(), serverId);
    console.log(JSON.stringify({ event: "server", serverId, ...report }));
    totals.servers += 1;
    totals.apps += report.apps;
    totals.agents += report.agents;
    totals.sharedAccounts += report.sharedAccounts;
    totals.personalAccounts += report.personalAccounts;
    totals.exclusions += report.exclusions.migrated_disabled + report.exclusions.migrated_dead_pin + report.exclusions.migrated_unvouched;
    totals.namedShared += report.namedShared;
    totals.sharedNoDefault += report.sharedNoDefault.length;
    totals.multiShared += report.multiShared.length;
    totals.unvouchedUnused += report.unvouchedUnused.length;
    totals.written += Object.values(report.written).reduce((sum, count) => sum + count, 0);
  };
  try {
    if (values.server?.length) {
      for (const serverId of new Set(values.server)) await run(serverId);
    } else {
      let after: string | null = null;
      for (;;) {
        const page = await serversWithMcpApps(getDb(), after, PAGE);
        for (const serverId of page) await run(serverId);
        if (page.length < PAGE) break;
        after = page.at(-1)!;
      }
    }
    console.log(JSON.stringify({ event: "end", mode, ...totals }));
  } finally {
    await closeDatabase();
  }
}

await main();
