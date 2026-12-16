#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Bring every App bot created before #proj-apps:#160 to its App's current
 * identity: display name = the App's name, handle = derived from the App's
 * current client id (services/appBotIdentitySync.ts). Since that change the
 * outbox keeps them so; bots whose App was renamed earlier still show the old
 * name or handle (e.g. Vault -> Secrets / @secrets).
 *
 * Default: dry-run. Plans each App with syncAppBotIdentity({ dryRun: true })
 * (the handle checks included) and writes nothing. Prints one
 * [APP_BOT_IDENTITY_ROW] per bot that would change (ids, changed fields, the
 * handle before and after, or the handle it keeps and why) and one
 * [APP_BOT_IDENTITY_TOTAL] line. Never prints a display name.
 *
 * --apply: queues one `app_bot_identity_changed` outbox row per App that has a
 * bot to change; the running servers deliver them within seconds through the
 * same path a rename takes (the write, the audit rows, the alias of the old
 * handle, `agent:updated` to clients). Needs the release with this script
 * deployed (an older server leaves the rows alone). Re-running is safe: a bot
 * already matching is not planned again. Run the dry-run again afterwards: it
 * should list only the bots that keep their handle.
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server ops:app-bot-identity-catch-up -- [--apply] [--client <App uuid>]
 * Runbook: docs/operations/app-bot-identity-catch-up.md (a production --apply
 * needs the approval it names).
 */
import { inArray } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase, type DatabaseExecutor } from "../src/db/index";
import { marketplaceReviewOutbox, oauthClients } from "../src/db/schema";
import { listAppsWithLiveBots, syncAppBotIdentity, type AppBotIdentityChange } from "../src/services/appBotIdentitySync";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CatchUpOptions {
  apply: boolean;
  clientId?: string;
}

export function parseArgs(argv: readonly string[]): CatchUpOptions {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  let apply = false;
  let clientId: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--apply") apply = true;
    else if (arg === "--client") {
      const id = args[++i];
      if (!id || !UUID.test(id)) throw new Error("--client needs an App (oauth_clients.id) UUID");
      clientId = id.toLowerCase();
    } else throw new Error(`unknown argument ${arg}`);
  }
  return { apply, ...(clientId ? { clientId } : {}) };
}

export interface CatchUpTotals {
  apps: number;
  appsToChange: number;
  bots: number;
  displayName: number;
  handle: number;
  handleKept: number;
  handleKeptByReason: Record<string, number>;
  /** Bots whose display name stays as it is on their Server: the App's name looks like someone's there. */
  displayNameKept: number;
  displayNameKeptByReason: Record<string, number>;
  queued: number;
}

function rowLine(clientId: string, change: AppBotIdentityChange): string {
  return `[APP_BOT_IDENTITY_ROW] ${JSON.stringify({
    clientId,
    serverId: change.serverId,
    agentId: change.agentId,
    changedFields: change.changedFields,
    previousHandle: change.previousHandle,
    handle: change.handle,
    ...(change.handleKept ? { wantedHandle: change.handleKept.wanted, keptReason: change.handleKept.reason } : {}),
    // Never the display name itself (the audit row on the Server has it).
    ...(change.displayNameKept ? { displayNameKeptReason: change.displayNameKept.reason } : {}),
  })}`;
}

/** Plan every App (or one), print its rows, and with `apply` queue an outbox row for each App with a change. */
export async function runCatchUp(
  options: CatchUpOptions,
  deps: { executor?: DatabaseExecutor; log?: (line: string) => void } = {},
): Promise<CatchUpTotals> {
  const executor = deps.executor ?? getDb();
  const log = deps.log ?? ((line: string) => console.log(line));
  const clientIds = options.clientId ? [options.clientId] : await listAppsWithLiveBots(executor);
  const totals: CatchUpTotals = { apps: clientIds.length, appsToChange: 0, bots: 0, displayName: 0, handle: 0, handleKept: 0, handleKeptByReason: {}, displayNameKept: 0, displayNameKeptByReason: {}, queued: 0 };
  const toQueue: string[] = [];
  for (const clientId of clientIds) {
    const { changes } = await syncAppBotIdentity(executor, { clientId, dryRun: true });
    if (changes.length === 0) continue;
    // Only kept handles or names and nothing else to write: a later sync tries again, but there is nothing to queue now.
    if (changes.some((change) => change.changedFields.length > 0)) toQueue.push(clientId);
    totals.appsToChange += 1;
    for (const change of changes) {
      log(rowLine(clientId, change));
      if (change.changedFields.length > 0) totals.bots += 1;
      if (change.changedFields.includes("display_name")) totals.displayName += 1;
      if (change.changedFields.includes("handle")) totals.handle += 1;
      if (change.handleKept) {
        totals.handleKept += 1;
        totals.handleKeptByReason[change.handleKept.reason] = (totals.handleKeptByReason[change.handleKept.reason] ?? 0) + 1;
      }
      if (change.displayNameKept) {
        totals.displayNameKept += 1;
        totals.displayNameKeptByReason[change.displayNameKept.reason] = (totals.displayNameKeptByReason[change.displayNameKept.reason] ?? 0) + 1;
      }
    }
  }
  if (options.apply && toQueue.length > 0) {
    const apps = await executor
      .select({ id: oauthClients.id, serverId: oauthClients.serverId })
      .from(oauthClients)
      .where(inArray(oauthClients.id, toQueue));
    const queued = await executor
      .insert(marketplaceReviewOutbox)
      .values(apps.map((app) => ({ clientId: app.id, kind: "app_bot_identity_changed" as const, serverId: app.serverId, cause: "app.bot_identity_catch_up" })))
      .returning({ id: marketplaceReviewOutbox.id });
    totals.queued = queued.length;
  }
  log(`[APP_BOT_IDENTITY_TOTAL] ${JSON.stringify({ apply: options.apply, ...totals })}`);
  return totals;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  await initDatabase(url, undefined, { log: () => {} });
  try {
    await runCatchUp(options);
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
