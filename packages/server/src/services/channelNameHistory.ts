// A channel's earlier names (notifications noise cut, step 1b). A rename
// writes one channel_name_history row per server it renames the channel on
// (channelService.updateChannel, in the rename's transaction). When an agent's
// `#name` resolves to no channel, the refusal may name the channel's current
// name instead of a plain not-found, so the agent can recover after a rename
// without a wake for every rename notice. When `#name` does resolve, but to a
// channel that took a name another channel was renamed away from, the send
// goes through and its receipt names the other channel (reusedChannelNameNote).

import { and, desc, eq, gt, ne } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelNameHistory, channels, messages } from "../db/schema";
import * as assistantService from "./assistantService";
import * as channelService from "./channelService";

/** How many renames away from one name are tried, newest first. */
const RENAMED_CHANNEL_CANDIDATES = 5;

/** A renamed channel's current name (`#new`) and the caller's target re-addressed to it (`#new`, `#new:<id>`, `#new:#7`). */
export type RenamedChannelTarget = { channel: string; target: string };

/** A reused name's earlier holder by its current name (`#new`), on a send receipt (`reusedNameNote`). */
export type ReusedChannelNameNote = { formerChannel: string };

/** A plain `#name` channel target: no thread, task or other suffix. */
const PLAIN_CHANNEL_TARGET_RE = /^#[^:\s]+$/;

/**
 * The suffixes a renamed `#old…` target keeps: none, a thread root's short or
 * full id (`:abc12345`), or a task number (`:#7`).
 */
const RENAMED_TARGET_SUFFIX_RE = /^(?::(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|#[1-9][0-9]*))?$/i;

/**
 * The channel a `#oldname` target (plain, or with a thread or task suffix)
 * used to name, by its current name, for this agent; null when the answer
 * stays the plain not-found. Only when `#oldname` resolves to nothing for the
 * agent. The answer depends only on channels the agent can see: of the newest
 * renames away from `oldname` on the server (at most
 * RENAMED_CHANNEL_CANDIDATES), the first whose channel is not deleted and that
 * the agent can see by the check a `#name` target resolves with
 * (channelService.resolveChannelByName), by its current name (renamed again
 * since: that name). A channel the agent can't see is skipped, whether it was
 * renamed away from the name or holds it now, so it is never revealed. Never
 * for a personal assistant, which posts and reads only in its owner's DM.
 */
export async function renamedChannelTarget(serverId: string, agentId: string, target: string): Promise<RenamedChannelTarget | null> {
  if (!target.startsWith("#")) return null;
  const colon = target.indexOf(":");
  const oldName = target.slice(1, colon === -1 ? undefined : colon);
  const suffix = colon === -1 ? "" : target.slice(colon);
  if (!oldName || !RENAMED_TARGET_SUFFIX_RE.test(suffix)) return null;
  const candidates = await getDb()
    .select({ channelId: channelNameHistory.channelId, name: channels.name, deletedAt: channels.deletedAt })
    .from(channelNameHistory)
    .innerJoin(channels, eq(channels.id, channelNameHistory.channelId))
    .where(and(eq(channelNameHistory.serverId, serverId), eq(channelNameHistory.oldName, oldName)))
    .orderBy(desc(channelNameHistory.renamedAt))
    .limit(RENAMED_CHANNEL_CANDIDATES);
  if (candidates.length === 0) return null;
  if (await assistantService.getAssistantOwnerUserId(agentId)) return null;
  // The name still names a channel for this agent: what the target means (a suffixed target failed on its suffix).
  if (await channelService.resolveChannelByName(serverId, agentId, `#${oldName}`)) return null;
  for (const candidate of candidates) {
    if (candidate.deletedAt) continue;
    const current = `#${candidate.name}`;
    const resolved = await channelService.resolveChannelByName(serverId, agentId, current);
    if (resolved?.channelId === candidate.channelId) return { channel: current, target: `${current}${suffix}` };
  }
  return null;
}

/**
 * A send to a plain `#name` that resolved to channel `sentChannelId` while
 * another channel was renamed away from `name`: that channel by its current
 * name, as the agent may have meant it; null otherwise. Of the newest renames
 * away from `name` on the server by another channel (at most
 * RENAMED_CHANNEL_CANDIDATES), the first whose channel is not deleted and that
 * the agent can see by its current name (the renamedChannelTarget rule, so a
 * channel the agent can't see is never revealed). Only until the agent posts in
 * the sent channel after that rename (other than `sentMessageId`, the message
 * just sent), so it shows once. Never for a personal assistant. Best effort:
 * any failure is null. One indexed query when no channel was renamed away from
 * `name` (the common case).
 */
export async function reusedChannelNameNote(
  serverId: string, agentId: string, target: string, sentChannelId: string, sentMessageId: string,
): Promise<ReusedChannelNameNote | null> {
  try {
    if (!PLAIN_CHANNEL_TARGET_RE.test(target)) return null;
    const name = target.slice(1);
    const db = getDb();
    const candidates = await db
      .select({ channelId: channelNameHistory.channelId, renamedAt: channelNameHistory.renamedAt, name: channels.name, deletedAt: channels.deletedAt })
      .from(channelNameHistory)
      .innerJoin(channels, eq(channels.id, channelNameHistory.channelId))
      .where(and(
        eq(channelNameHistory.serverId, serverId),
        eq(channelNameHistory.oldName, name),
        ne(channelNameHistory.channelId, sentChannelId),
      ))
      .orderBy(desc(channelNameHistory.renamedAt))
      .limit(RENAMED_CHANNEL_CANDIDATES);
    if (candidates.length === 0) return null;
    if (await assistantService.getAssistantOwnerUserId(agentId)) return null;
    for (const candidate of candidates) {
      if (candidate.deletedAt) continue;
      const current = `#${candidate.name}`;
      const resolved = await channelService.resolveChannelByName(serverId, agentId, current);
      if (resolved?.channelId !== candidate.channelId) continue;
      // Where the message is stored (a joint channel's canonical storage), so
      // the agent's earlier posts there are found.
      const [sent] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, sentMessageId)).limit(1);
      if (!sent) return null;
      const [postedSince] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.senderType, "agent"),
          eq(messages.senderId, agentId),
          eq(messages.channelId, sent.channelId),
          gt(messages.createdAt, candidate.renamedAt),
          ne(messages.id, sentMessageId),
        ))
        .limit(1);
      return postedSince ? null : { formerChannel: current };
    }
    return null;
  } catch {
    return null;
  }
}
