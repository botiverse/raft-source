#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Count-only check of the MCP account model (#wg-apps-ux:#61): for every non-deleted Agent × App on
 * a Server, the old rule's answer ("which Connection would this Agent use, and its status") against
 * the account tables'. Reads only (a READ ONLY transaction per Server). Before a Server's
 * `mcp_account_model` flip it must report `unexplained = 0`; after the flip it checks the old columns
 * still agree, which rollback depends on. Categories: services/managedMcpAccountBackfill.ts
 * (`APPROVED_DIFF_CATEGORIES`; `ROLLBACK_CHANGES` are listed by id as the rollback note).
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server mcp:account-diff -- --server <id> [--server <id> ...]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server mcp:account-diff -- --all-servers
 *
 * Output: one JSON line per Server (`event: "server"`), then `event: "end"` with totals by category and
 * `unexplained`. Ids only (at most 200 per category per Server), never names, labels or tokens. Exit
 * code 1 when any difference is unexplained.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { closeDatabase, getDb, initDatabase } from "../src/db";
import {
  diffMcpAccountModel,
  ROLLBACK_CHANGES,
  serversWithMcpApps,
  type McpAccountDiffCategory,
} from "../src/services/managedMcpAccountBackfill";

const PAGE = 200;

function fail(message: string): never {
  console.error(JSON.stringify({ event: "error", message }));
  process.exit(2);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { server: { type: "string", multiple: true }, "all-servers": { type: "boolean" } } });
  if (Boolean(values.server?.length) === Boolean(values["all-servers"])) fail("give --server <id> (repeatable) or --all-servers");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) fail("DATABASE_URL is required");
  await initDatabase(databaseUrl, undefined, { log: () => {} });
  console.log(JSON.stringify({ event: "start", startedAt: new Date().toISOString() }));
  const totals = { servers: 0, apps: 0, agents: 0, pairs: 0, same: 0, differ: 0, unexplained: 0, byCategory: {} as Partial<Record<McpAccountDiffCategory, number>> };
  const run = async (serverId: string) => {
    const report = await getDb().transaction((tx) => diffMcpAccountModel(tx, serverId), { accessMode: "read only" });
    const rollbackNote = Object.fromEntries(Object.entries(report.ids).filter(([category]) => ROLLBACK_CHANGES.has(category as McpAccountDiffCategory)));
    console.log(JSON.stringify({ event: "server", serverId, ...report, rollbackNote }));
    totals.servers += 1;
    totals.apps += report.apps;
    totals.agents += report.agents;
    totals.pairs += report.pairs;
    totals.same += report.same;
    totals.differ += report.differ;
    totals.unexplained += report.unexplained;
    for (const [category, count] of Object.entries(report.byCategory)) {
      totals.byCategory[category as McpAccountDiffCategory] = (totals.byCategory[category as McpAccountDiffCategory] ?? 0) + count;
    }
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
    console.log(JSON.stringify({ event: "end", ...totals }));
  } finally {
    await closeDatabase();
  }
  if (totals.unexplained > 0) process.exitCode = 1;
}

await main();
