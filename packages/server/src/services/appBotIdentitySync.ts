import { APP_NAME_MAX_LENGTH, foldAppName, handleConfusableKeys, validateAgentName } from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import type { DatabaseExecutor } from "../db/index";
import { agentHandleAliases, agents, appBotBindings, integrationAuditEvents, oauthClientInstalls, oauthClients, serverMembers, users } from "../db/schema";
import { emitAppFacingNotificationEvent } from "./appNotificationDeliveryService";
import { deriveAppBotHandle } from "./appBotIdentityService";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { sanitizeOneLineName } from "./oneLineName";
import { handleKeyColumns, isAgentHandleConfusableInServer, isAssistantReservedAgentHandle, lockServerPrincipalHandles } from "./principalHandleService";

// ────────────────────────────────────────────────────────────────────────────
// An App bot's identity follows its App (#proj-apps:#160).
//
// The bot's display name is its App's name, made one line of visible text
// (sanitizeOneLineName, as createManagedAppBot writes it), and its handle is
// derived from the App's current client id (deriveAppBotHandle). Both were
// written only when the bot was created; every change of the App's name or
// client id now ends here, on every Server the App's bots live on:
//
// - The trigger oauth_clients_app_bot_identity_changed queues one
//   `app_bot_identity_changed` row in marketplace_review_outbox whenever an
//   App with a bot changes its name or client id, whoever writes it (the web
//   and agent edits, the prompt-text review, App Admin's SQL entries). The
//   outbox delivery calls syncAppBotIdentity and broadcasts after its commit.
// - The catch-up script (scripts/app-bot-identity-catch-up.ts) runs the same
//   function for every App with a bot.
//
// Handles are unique per Server among live agents (idx_agents_server_name).
// The new handle must pass the rules a chosen agent handle passes there
// (handleTakenReason): an App's owner chooses its client id, so a key change
// must not rename a bot into a reserved or misleading handle on the Servers
// where it happens to be free. Where it fails, the bot keeps its handle on
// that Server (its display name still follows), `app.bot_handle_kept` says
// why, and every later sync tries again. Nothing is suffixed, as at creation.
// Each move writes `app.bot_handle_changed` on the bot's Server: its admins
// did nothing, so the audit row and the agent.profile_updated event are the
// visible act (RFC 084 §4).
//
// The display name lands on each Server too, so it passes a look-alike check
// there (v1.63.0 security review, #proj-apps:#165): the App's owner chooses its
// name, and the App-name rules (oauthService.assertAppNameAllowed) know
// nothing of who is on the Servers it is installed on. Where the new name looks
// like a member person's name or handle there, or another live agent's
// (displayNameLookAlikeReason), the bot keeps its display name on that Server
// and every later sync tries again, as for a kept handle.
// The check runs only when the bot's name would change: a person who later
// joins, or renames to match a bot already showing that name, is not checked.
//
// Each sync that changes or keeps something writes one audit row per bot on
// its Server: `app.bot_handle_changed` / `app.bot_handle_kept` when the
// handle moved or was refused (carrying the display name's change or keep
// too), otherwise `app.bot_name_changed` / `app.bot_name_kept`. A refusal
// (handle or name) is audited once per value it refused.
//
// A handle that moves leaves an agent_handle_aliases row for the old one, so
// `@old` and `dm:@old` still reach the bot, and the old handle stays reserved
// on that Server. Moving back to an old handle deletes its row.
// ────────────────────────────────────────────────────────────────────────────

export type AppBotHandleKeptReason = "reserved" | "assistant_reserved" | "agent" | "alias" | "person" | "confusable";
/** Why a bot kept its display name on a Server: the new one looks like a member person's name or handle there, or another live agent's. */
export type AppBotDisplayNameKeptReason = "person" | "agent";

export interface AppBotIdentityChange {
  serverId: string;
  agentId: string;
  installId: string;
  /** `display_name` and/or `handle`, as agent.profile_updated names them. */
  changedFields: string[];
  previousHandle: string;
  handle: string;
  previousDisplayName: string | null;
  displayName: string;
  /** Set when the handle should have moved and could not on this Server. */
  handleKept?: { wanted: string; reason: AppBotHandleKeptReason };
  /** Set when the display name should have followed the App's name and could not on this Server. */
  displayNameKept?: { wanted: string; reason: AppBotDisplayNameKeptReason };
}

export interface AppBotIdentitySyncResult {
  /** Every live bot of the App whose identity differs (dry-run) or differed (applied), on the Servers this call covered. */
  changes: AppBotIdentityChange[];
  /** Writing with `maxServers`: another Server still needs a write, in a new transaction. */
  more: boolean;
}

/** The display name an App's bot shows for the App's name (createManagedAppBot's rule). */
export function appBotDisplayName(appName: string, handle: string): string {
  return sanitizeOneLineName(appName, APP_NAME_MAX_LENGTH) ?? handle;
}

/**
 * Why an App bot may not move to `handle` on this Server, or null when it may.
 * The rules an agent handle passes when someone chooses it, since an App's
 * owner chooses its client id: valid and not reserved (validateAgentName),
 * not a personal assistant's form, not held by another live agent or as
 * another live agent's earlier handle or by a member person, and not
 * confusable with a live agent's or a member person's handle there.
 */
async function handleTakenReason(
  executor: DatabaseExecutor,
  input: { serverId: string; agentId: string; handle: string },
): Promise<AppBotHandleKeptReason | null> {
  if (validateAgentName(input.handle, "Agent name")) return "reserved";
  if (isAssistantReservedAgentHandle(input.handle)) return "assistant_reserved";
  const [agent] = await executor
    .select({ id: agents.id })
    .from(agents)
    .where(and(
      eq(agents.serverId, input.serverId),
      eq(agents.name, input.handle),
      isNull(agents.deletedAt),
      ne(agents.id, input.agentId),
    ))
    .limit(1);
  if (agent) return "agent";
  const [alias] = await executor
    .select({ agentId: agentHandleAliases.agentId })
    .from(agentHandleAliases)
    .innerJoin(agents, eq(agents.id, agentHandleAliases.agentId))
    .where(and(
      eq(agentHandleAliases.serverId, input.serverId),
      eq(agentHandleAliases.handle, input.handle),
      ne(agentHandleAliases.agentId, input.agentId),
      isNull(agents.deletedAt),
    ))
    .limit(1);
  if (alias) return "alias";
  // The same handle as a member person's: exact, so it holds where keys are not filled in.
  const [person] = await executor
    .select({ id: users.id })
    .from(users)
    .innerJoin(serverMembers, eq(serverMembers.userId, users.id))
    .where(and(eq(serverMembers.serverId, input.serverId), eq(users.name, input.handle)))
    .limit(1);
  if (person) return "person";
  if (await isAgentHandleConfusableInServer(executor, input.serverId, input.handle, input.agentId)) return "confusable";
  return null;
}

/**
 * How a display name reads, for the look-alike check: folded as App names are
 * (foldAppName: case, accents, spacing and punctuation gone, look-alike letters
 * mapped), then the confusable skeleton handles get (UTS #39, key A). Null for
 * a name with no letter or digit, which resembles nobody's.
 */
export function displayNameLookAlikeKey(name: string | null | undefined): string | null {
  if (!name) return null;
  const folded = foldAppName(name);
  return folded ? handleConfusableKeys(folded).a : null;
}

/**
 * Why an App bot may not show `displayName` on this Server, or null when it
 * may: it reads as the name or handle of a member person there, or of another
 * live agent there (another App's bot included). Display names carry no
 * stored keys, so the Server's names are read and compared here; a sync runs
 * once per App rename, and renames are limited (oauthClientNameChangeLimits.ts).
 */
export async function displayNameLookAlikeReason(
  executor: DatabaseExecutor,
  input: { serverId: string; agentId: string; displayName: string },
): Promise<AppBotDisplayNameKeptReason | null> {
  const wanted = displayNameLookAlikeKey(input.displayName);
  if (!wanted) return null;
  const resembles = (row: { name: string | null; displayName: string | null }) =>
    displayNameLookAlikeKey(row.name) === wanted || displayNameLookAlikeKey(row.displayName) === wanted;
  const people = await executor
    .select({ name: users.name, displayName: users.displayName })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(eq(serverMembers.serverId, input.serverId));
  if (people.some(resembles)) return "person";
  const others = await executor
    .select({ name: agents.name, displayName: agents.displayName })
    .from(agents)
    .where(and(eq(agents.serverId, input.serverId), isNull(agents.deletedAt), ne(agents.id, input.agentId)));
  if (others.some(resembles)) return "agent";
  return null;
}

async function keptHandleAudited(executor: DatabaseExecutor, input: { clientId: string; agentId: string; wanted: string }): Promise<boolean> {
  const [row] = await executor
    .select({ id: integrationAuditEvents.id })
    .from(integrationAuditEvents)
    .where(and(
      eq(integrationAuditEvents.clientId, input.clientId),
      eq(integrationAuditEvents.eventType, "app.bot_handle_kept"),
      eq(integrationAuditEvents.targetId, input.agentId),
      sql`${integrationAuditEvents.metadata}->>'wantedHandle' = ${input.wanted}`,
    ))
    .limit(1);
  return Boolean(row);
}

async function keptDisplayNameAudited(executor: DatabaseExecutor, input: { clientId: string; agentId: string; wanted: string }): Promise<boolean> {
  const [row] = await executor
    .select({ id: integrationAuditEvents.id })
    .from(integrationAuditEvents)
    .where(and(
      eq(integrationAuditEvents.clientId, input.clientId),
      inArray(integrationAuditEvents.eventType, ["app.bot_handle_changed", "app.bot_handle_kept", "app.bot_name_kept"]),
      eq(integrationAuditEvents.targetId, input.agentId),
      sql`${integrationAuditEvents.metadata}->>'wantedDisplayName' = ${input.wanted}`,
    ))
    .limit(1);
  return Boolean(row);
}

/** Servers one delivery writes in one transaction (Tenny a8e2c03b): each holds its handle lock until the commit. */
export const APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION = 10;

type SyncClient = { id: string; clientKey: string; name: string };
type SyncBot = { agentId: string; serverId: string; installId: string; handle: string; displayName: string | null };

/** One Server's bots of the App: plan (dryRun) or write. Returns the changes and whether any of them writes. */
async function syncBotsOnServer(
  executor: DatabaseExecutor,
  client: SyncClient,
  bots: readonly SyncBot[],
  options: { dryRun: boolean; now: Date },
): Promise<{ changes: AppBotIdentityChange[]; writes: boolean }> {
  const wantedHandle = deriveAppBotHandle(client.clientKey);
  const wantedDisplayName = appBotDisplayName(client.name, wantedHandle);
  const changes: AppBotIdentityChange[] = [];
  let writes = false;
  for (const bot of bots) {
    let handle = bot.handle;
    let handleKept: AppBotIdentityChange["handleKept"];
    if (bot.handle !== wantedHandle) {
      // The Server's handle lock, as every other handle write takes it, so a
      // concurrent agent create can't take the handle between the check and the write.
      if (!options.dryRun) await lockServerPrincipalHandles(executor, bot.serverId);
      const reason = await handleTakenReason(executor, { serverId: bot.serverId, agentId: bot.agentId, handle: wantedHandle });
      if (reason) handleKept = { wanted: wantedHandle, reason };
      else handle = wantedHandle;
    }
    // A bot that keeps its handle shows the App's name all the same, where
    // that name looks like no one else's on this Server.
    const followedName = handle === wantedHandle ? wantedDisplayName : appBotDisplayName(client.name, handle);
    let displayName = followedName;
    let displayNameKept: AppBotIdentityChange["displayNameKept"];
    if (followedName !== bot.displayName) {
      const reason = await displayNameLookAlikeReason(executor, { serverId: bot.serverId, agentId: bot.agentId, displayName: followedName });
      if (reason) {
        displayNameKept = { wanted: followedName, reason };
        displayName = bot.displayName ?? handle;
      }
    }
    const changedFields = [
      handle !== bot.handle ? "handle" : null,
      displayName !== bot.displayName ? "display_name" : null,
    ].filter((field): field is string => field !== null);
    if (changedFields.length === 0 && !handleKept && !displayNameKept) continue;
    // A kept handle or display name is audited once per value it was refused
    // (a repeated delivery, or a rename and a key change queued together, try it again).
    const auditKept = handleKept ? !await keptHandleAudited(executor, { clientId: client.id, agentId: bot.agentId, wanted: handleKept.wanted }) : false;
    const auditNameKept = displayNameKept ? !await keptDisplayNameAudited(executor, { clientId: client.id, agentId: bot.agentId, wanted: displayNameKept.wanted }) : false;
    if (changedFields.length > 0 || auditKept || auditNameKept) writes = true;

    changes.push({
      serverId: bot.serverId,
      agentId: bot.agentId,
      installId: bot.installId,
      changedFields,
      previousHandle: bot.handle,
      handle,
      previousDisplayName: bot.displayName,
      displayName,
      ...(handleKept ? { handleKept } : {}),
      ...(displayNameKept ? { displayNameKept } : {}),
    });
    if (options.dryRun) continue;

    if (changedFields.length > 0) {
      // Derived from the client id, as at creation: compared with new handles, held in no unique index.
      const keys = handleKeyColumns(handle, { exempt: true });
      await executor
        .update(agents)
        .set({
          name: handle,
          handleKeyA: keys.handleKeyA,
          handleKeyB: keys.handleKeyB,
          handleKeysExempt: keys.handleKeysExempt,
          displayName,
          updatedAt: options.now,
        })
        .where(eq(agents.id, bot.agentId));
      await emitAppFacingNotificationEvent({
        serverId: bot.serverId,
        eventType: "agent.profile_updated",
        subjectType: "agent",
        subjectId: bot.agentId,
        occurredAt: options.now,
        provenance: { source: "app_bot_identity_sync", changed_fields: changedFields },
      }, executor);
    }
    if (handle !== bot.handle) {
      await executor
        .update(appBotBindings)
        .set({ handle, updatedAt: options.now })
        .where(and(eq(appBotBindings.agentId, bot.agentId), ne(appBotBindings.state, "uninstalled")));
      // Back to an earlier handle: it is the live one again.
      await executor
        .delete(agentHandleAliases)
        .where(and(eq(agentHandleAliases.serverId, bot.serverId), eq(agentHandleAliases.handle, handle)));
      // The old handle still reaches the bot, and stays reserved for it on
      // this Server. A row left for it by an agent that is gone (deleted by a
      // path that does not clear aliases) is taken over; a live agent's never
      // is (the reservation kept that handle from this bot in the first place).
      await executor
        .insert(agentHandleAliases)
        .values({ serverId: bot.serverId, handle: bot.handle, agentId: bot.agentId, createdAt: options.now })
        .onConflictDoUpdate({
          target: [agentHandleAliases.serverId, agentHandleAliases.handle],
          set: { agentId: bot.agentId, createdAt: options.now },
          setWhere: sql`NOT EXISTS (SELECT 1 FROM agents live WHERE live.id = ${agentHandleAliases.agentId} AND live.deleted_at IS NULL)`,
        });
    }
    // One row per bot and sync on its Server: the handle's when it moved or
    // was refused (newly), else the display name's when it moved or was refused (newly).
    const handleRow = handle !== bot.handle || auditKept;
    const nameMoved = displayName !== bot.displayName;
    if (handleRow || nameMoved || auditNameKept) {
      const nameKeptNow = auditNameKept ? displayNameKept : undefined;
      const eventType = handleRow
        ? (handleKept ? "app.bot_handle_kept" : "app.bot_handle_changed")
        : (nameKeptNow ? "app.bot_name_kept" : "app.bot_name_changed");
      await recordIntegrationAuditEvent({
        serverId: bot.serverId,
        clientId: client.id,
        eventType,
        // A handle row's outcome is the handle's alone; a name kept with it is in displayNameReason.
        outcome: (handleRow ? handleKept : nameKeptNow) ? "failure" : "success",
        source: "system",
        actor: { type: "system" },
        subject: { type: "app", id: client.id },
        target: { type: "agent", id: bot.agentId },
        metadata: {
          clientKey: client.clientKey,
          installationId: bot.installId,
          previousHandle: bot.handle,
          handle,
          ...(handleRow && handleKept ? { wantedHandle: handleKept.wanted, reason: handleKept.reason } : {}),
          previousDisplayName: bot.displayName,
          displayName,
          ...(nameKeptNow ? { wantedDisplayName: nameKeptNow.wanted, displayNameReason: nameKeptNow.reason } : {}),
        },
      }, executor);
    }
  }
  if (!options.dryRun) {
    const kept = changes.filter((change) => change.handleKept);
    if (kept.length > 0) {
      console.warn(`[AppBot] handle kept client=${client.id} wanted=${wantedHandle} server=${kept[0]!.serverId} reasons=${kept.map((change) => change.handleKept!.reason).join(",")}`);
    }
    // Never the name itself: the audit row on the Server has it.
    const nameKept = changes.filter((change) => change.displayNameKept);
    if (nameKept.length > 0) {
      console.warn(`[AppBot] display name kept client=${client.id} server=${nameKept[0]!.serverId} reasons=${nameKept.map((change) => change.displayNameKept!.reason).join(",")}`);
    }
  }
  return { changes, writes };
}

/**
 * Bring the live bots of one App to the App's current name and client id,
 * Server by Server, in the caller's transaction. Idempotent: a bot already
 * matching is left alone and not reported. `dryRun` reads and plans every
 * Server (the handle checks included) and writes nothing.
 *
 * Each Server is planned first without its handle lock; only a Server that
 * needs a write is locked, checked again and written. Writing, it stops
 * after `maxServers` such Servers and answers `more` when another Server
 * still needs one: the caller commits
 * (releasing those Servers' handle locks) and calls again in a new
 * transaction. The outbox delivery does so until nothing is left. The
 * caller broadcasts `agent:updated` for each change with a non-empty
 * `changedFields` after its commit.
 */
export async function syncAppBotIdentity(
  executor: DatabaseExecutor,
  input: { clientId: string; dryRun?: boolean; now?: Date; maxServers?: number },
): Promise<AppBotIdentitySyncResult> {
  const [client] = await executor
    .select({ id: oauthClients.id, clientKey: oauthClients.clientId, name: oauthClients.name })
    .from(oauthClients)
    .where(eq(oauthClients.id, input.clientId))
    .limit(1);
  if (!client) return { changes: [], more: false };

  // Every live agent an installation of this App manages (an active or a
  // disabled bot: both still show in old messages and member lists).
  const bots = await executor
    .select({
      agentId: agents.id,
      serverId: agents.serverId,
      installId: oauthClientInstalls.id,
      handle: agents.name,
      displayName: agents.displayName,
    })
    .from(agents)
    .innerJoin(oauthClientInstalls, eq(oauthClientInstalls.id, agents.managedByAppInstallId))
    .where(and(eq(oauthClientInstalls.clientId, client.id), isNull(agents.deletedAt)))
    .orderBy(agents.serverId, agents.id);
  const byServer = new Map<string, SyncBot[]>();
  for (const bot of bots) byServer.set(bot.serverId, [...(byServer.get(bot.serverId) ?? []), bot]);

  const dryRun = input.dryRun ?? false;
  const now = input.now ?? new Date();
  const maxServers = input.maxServers ?? Number.POSITIVE_INFINITY;
  const changes: AppBotIdentityChange[] = [];
  let locked = 0;
  for (const serverBots of byServer.values()) {
    // Planned without the Server's handle lock: a Server with nothing to
    // write (a bot already matching, or a refused handle already audited)
    // is never locked, so a handle refused everywhere doesn't lock every
    // Server again on each delivery.
    const plan = await syncBotsOnServer(executor, client, serverBots, { dryRun: true, now });
    if (dryRun || !plan.writes) {
      changes.push(...plan.changes);
      continue;
    }
    // Past this transaction's share of locked Servers: another call writes the rest.
    if (locked >= maxServers) return { changes, more: true };
    // Locked, then checked again before the write.
    const result = await syncBotsOnServer(executor, client, serverBots, { dryRun: false, now });
    changes.push(...result.changes);
    locked += 1;
  }
  return { changes, more: false };
}

/** The live bots whose agent row changed, for the caller's `agent:updated` broadcast after commit. */
export function changedAppBots(result: AppBotIdentitySyncResult): Array<{ serverId: string; agentId: string }> {
  return result.changes
    .filter((change) => change.changedFields.length > 0)
    .map((change) => ({ serverId: change.serverId, agentId: change.agentId }));
}

/** Every App with at least one live bot (the catch-up's list). */
export async function listAppsWithLiveBots(executor: DatabaseExecutor): Promise<string[]> {
  const rows = await executor
    .selectDistinct({ clientId: oauthClientInstalls.clientId })
    .from(agents)
    .innerJoin(oauthClientInstalls, eq(oauthClientInstalls.id, agents.managedByAppInstallId))
    .where(isNull(agents.deletedAt))
    .orderBy(oauthClientInstalls.clientId);
  return rows.map((row) => row.clientId);
}
