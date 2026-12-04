#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Backfill `followed` subscriptions for personal assistant owners on existing
 * live Artifacts authored by their personal assistant that they can currently
 * view (#proj-workspace:#386; src/apps/artifacts/notices.ts).
 *
 * NOT AGAINST PRODUCTION WITHOUT A HUMAN'S CONFIRMATION: run `--dry-run` first.
 */
import { asServerId } from "@botiverse/raft-shared";
import { closeDatabase, initDatabase } from "../src/db/index";
import { backfillAssistantOwnerFollows } from "../src/apps/artifacts/notices";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgs(argv: readonly string[]) {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  let dryRun = false;
  let serverId: string | undefined;
  let batchSize = 500;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--server") {
      const id = args[++i];
      if (!id || !UUID.test(id)) throw new Error("--server needs a server UUID");
      serverId = id;
    } else if (arg === "--batch-size") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 5000) throw new Error("--batch-size needs 1..5000");
      batchSize = n;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return { dryRun, serverId: serverId ? asServerId(serverId) : undefined, batchSize };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  await initDatabase(url, undefined, { log: () => {} });
  try {
    const stats = await backfillAssistantOwnerFollows(opts);
    console.log(JSON.stringify({ done: true, dryRun: opts.dryRun, ...stats }));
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
