import { and, eq, inArray, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { DatabaseExecutor } from "../db/index";
import { agentHandleAliases, agents, serverMembers, users } from "../db/schema";

// An agent's earlier handles on its server (agent_handle_aliases,
// #proj-apps:#160): today an App bot's, when its handle followed its App's
// new client id (appBotIdentitySync.ts). An earlier handle is a fallback
// only: it names its agent where no live agent and no member person of that
// server holds the name now, so a name someone holds always wins. Its
// lookups are channelService.resolveAgentByName (new DMs, profiles, task
// assignees, cards, search), channelService.findAgentPeerDm (existing DMs)
// and messageService.resolveMentionTargets (@mentions at send). While its
// agent is live, no new agent on that server may take it
// (agentHandleHeldAsAlias). Every read joins the live agent, so the
// reservation never outlives the bot; uninstall also deletes its rows, and
// moving back to an earlier handle deletes that one.

/** A live agent holding the name now (the alias's own agent is joined as `agents`). */
const holder = alias(agents, "handle_holder");

/** No member person of the server holds the name: the condition for an alias to apply. */
function noMemberPersonHolds(serverId: string, executor: DatabaseExecutor) {
  return notExists(
    executor
      .select({ id: users.id })
      .from(users)
      .innerJoin(serverMembers, eq(serverMembers.userId, users.id))
      .where(and(eq(serverMembers.serverId, serverId), eq(users.name, agentHandleAliases.handle))),
  );
}

/**
 * The live agents that earlier handles on this server name, by handle, for
 * the names no live agent and no member person holds now: `handles` only, or
 * every one of the server's (a server has few: App bots that moved).
 */
export async function resolveAgentHandleAliases(
  executor: DatabaseExecutor,
  serverId: string,
  handles?: readonly string[],
): Promise<Map<string, string>> {
  const unique = handles ? [...new Set(handles)].filter((handle) => handle.length > 0) : null;
  const resolved = new Map<string, string>();
  if (unique && unique.length === 0) return resolved;
  const rows = await executor
    .select({ handle: agentHandleAliases.handle, agentId: agentHandleAliases.agentId })
    .from(agentHandleAliases)
    .innerJoin(agents, and(eq(agents.id, agentHandleAliases.agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt)))
    .where(and(
      eq(agentHandleAliases.serverId, serverId),
      unique ? inArray(agentHandleAliases.handle, unique) : undefined,
      // A live agent holding the name now wins over the alias.
      notExists(
        executor
          .select({ id: holder.id })
          .from(holder)
          .where(and(eq(holder.serverId, serverId), eq(holder.name, agentHandleAliases.handle), isNull(holder.deletedAt))),
      ),
      noMemberPersonHolds(serverId, executor),
    ));
  for (const row of rows) resolved.set(row.handle, row.agentId);
  return resolved;
}

/** One name's alias (resolveAgentHandleAliases), or null. */
export async function resolveAgentHandleAlias(executor: DatabaseExecutor, serverId: string, handle: string): Promise<string | null> {
  return (await resolveAgentHandleAliases(executor, serverId, [handle])).get(handle) ?? null;
}

/**
 * Whether `handle` is a live agent's earlier handle on this server: a new
 * agent may not take it, so a DM or mention meant for the agent that held it
 * never lands on another agent.
 */
export async function agentHandleHeldAsAlias(executor: DatabaseExecutor, serverId: string, handle: string): Promise<boolean> {
  const [row] = await executor
    .select({ agentId: agentHandleAliases.agentId })
    .from(agentHandleAliases)
    .innerJoin(agents, and(eq(agents.id, agentHandleAliases.agentId), isNull(agents.deletedAt)))
    .where(and(eq(agentHandleAliases.serverId, serverId), eq(agentHandleAliases.handle, handle)))
    .limit(1);
  return Boolean(row);
}
