#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Archive every personal assistant left (#proj-assistant:#41, the assistant's
 * removal) and withdraw their owner-action cards still open. Without `--apply`
 * it only counts. Prints counts and agent ids, never names or content.
 * Re-runnable: what is already archived is not listed again.
 *
 * Exits 1 when any assistant could not be archived (`failed` in the output) or,
 * with `--apply`, an open owner-action card was left open (run it again).
 *
 * NOT AGAINST PRODUCTION WITHOUT A HUMAN'S CONFIRMATION: run it without
 * `--apply` first and check the count. With REDIS_URL set, each archived
 * agent's open wake streams on the replicas are closed at once; without it
 * they close at their next call (the credential is already revoked).
 */
import { closeDatabase, initDatabase } from "../src/db/index";
import { initRedis, shutdownRedis } from "../src/redis";
import { broadcastAgentCredentialRevocation } from "../src/replicaRouter";
import { removePersonalAssistants } from "../src/services/personalAssistantRemoval";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv: readonly string[]): { apply: boolean; serverId?: string } {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  let apply = false;
  let serverId: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--apply") apply = true;
    else if (arg === "--server") {
      const id = args[++i];
      if (!id || !UUID.test(id)) throw new Error("--server needs a server UUID");
      serverId = id;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return { apply, ...(serverId ? { serverId } : {}) };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  await initDatabase(url, undefined, { log: () => {} });
  const redisUrl = process.env.REDIS_URL;
  if (opts.apply && redisUrl) initRedis(redisUrl);
  try {
    const report = await removePersonalAssistants({ ...opts, onArchived: (agentId) => broadcastAgentCredentialRevocation(agentId) });
    console.log(JSON.stringify({ done: true, apply: opts.apply, ...report }));
    // An ECS run is judged by its exit code: an assistant left unarchived fails the run.
    if (report.failed.length > 0) process.exitCode = 1;
    // So is an open owner-action card left open (frozen, or a decision running on it): run it again.
    if (opts.apply && report.ownerActionCards.ended < report.ownerActionCards.open) process.exitCode = 1;
  } finally {
    if (opts.apply && redisUrl) await shutdownRedis();
    await closeDatabase();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
