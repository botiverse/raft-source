// DMs without threads, a Lab (#proj-chat:#49, DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY):
// in a DM between a person and an agent, the agent answers on the main
// timeline. Rolled out per server as a Lab (lab key `dm_main_timeline`): the
// flag is evaluated for the DM's server only. Two server-side halves:
// - delivery: the person's messages reach the agent with one instruction line
//   (dmMainTimelineDeliveryNote), so local and hosted agents, old daemons
//   included, read the same;
// - send: an agent's send that would start a thread under a message of that DM
//   is refused (assertDmMainTimelineThreadAllowed) with the command that sends
//   it to the main timeline. The refusal is the backstop: an agent that reads
//   history without the line still lands on the main timeline.
// A thread the person already wrote in still takes replies (their own chat
// messages: a question card's answer is a system reply in the card's thread,
// so the agent's follow-up there goes to the main timeline too, on purpose,
// Tenny). Task conversations and the web's own posting are not touched here.
import { DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, raftHoldsLineBreak } from "@botiverse/raft-shared";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelAgents, channelHumans, channels, messages } from "../db/schema";
import * as channelService from "./channelService";
import { DmTargetResolutionError } from "./dmTargetResolutionError";
import { evaluateFeatureFlag } from "./featureFlagService";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";

/** Sage's text (#proj-chat:#49): delivered with the person's message, one line. */
export const DM_MAIN_TIMELINE_DELIVERY_NOTE =
  "In this DM, reply on the main timeline, not in a new thread. If more than one thing is being discussed, start your reply with a `>` line quoting a few words of the message you answer. A thread they already wrote in is still answered there.";

/** Sage's refusal text (#proj-chat:#49). `dmRef` is the DM as the agent receives it (`dm:@name`, `~human` kept). */
export function dmMainTimelineRefusal(dmRef: string): DmTargetResolutionError {
  return new DmTargetResolutionError(
    "DM_MAIN_TIMELINE_ONLY",
    "This DM is answered on its main timeline: a new thread can't be started here.",
    // The shared rule for a target with a line break: the command that would be built from it is left out.
    `Send it to the main timeline instead${raftHoldsLineBreak(dmRef) ? "" : `: raft message send --target ${dmRef}`}. If more than one thing is being discussed, start it with a ">" line quoting the message you answer.`,
  );
}

/**
 * The person of a DM between one person and `agentId` (exactly one human and
 * one agent member, the agent being `agentId`), else null: a DM between
 * people, between agents, or a built-in App's conversation.
 */
export async function personOfAgentDm(dmChannelId: string, agentId: string): Promise<string | null> {
  const db = getDb();
  const [humans, agentRows] = await Promise.all([
    db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, dmChannelId)).limit(2),
    db.select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, dmChannelId)).limit(2),
  ]);
  if (humans.length !== 1 || agentRows.length !== 1 || agentRows[0]!.agentId !== agentId) return null;
  return humans[0]!.userId;
}

/** The flag for this server, read now (the send refusal); an evaluation failure reads as off. */
export async function isDmMainTimelineLabOn(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch {
    return false;
  }
}

/** The flag for this server through the per-process flag cache (every person's DM message asks it); a failure reads as off. */
async function isDmMainTimelineLabOnCached(serverId: string): Promise<boolean> {
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, async () => [
      // Throws on a failed read, so the cache keeps no answer for it.
      (await evaluateFeatureFlag({ key: DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch {
    return false;
  }
}

/** Whether `userId` wrote in the thread under `parentMessageId` (their own chat messages; an assistant's sends as them don't count). */
async function personWroteInThread(parentMessageId: string, userId: string): Promise<boolean> {
  const db = getDb();
  const [row] = await db
    .select({ id: messages.id })
    .from(channels)
    .innerJoin(messages, eq(messages.channelId, channels.id))
    .where(and(
      eq(channels.parentMessageId, parentMessageId),
      eq(channels.type, "thread"),
      isNull(channels.deletedAt),
      eq(messages.senderType, "user"),
      eq(messages.senderId, userId),
      eq(messages.messageType, "chat"),
      isNull(messages.delegatedByAgentId),
    ))
    .limit(1);
  return row !== undefined;
}

/**
 * Before an agent's send opens or replies in the thread under
 * `parentMessageId` of the DM `dmChannelId`: throws the main-timeline refusal
 * when the flag is on for the server and the DM's person has not written in
 * the thread (whether or not it exists, the agent's own messages there not
 * counting). Anything else passes.
 */
export async function assertDmMainTimelineThreadAllowed(input: {
  serverId: string;
  agentId: string;
  dmChannelId: string;
  parentMessageId: string;
}): Promise<void> {
  if (!await isDmMainTimelineLabOn(input.serverId)) return;
  const personId = await personOfAgentDm(input.dmChannelId, input.agentId);
  if (!personId) return;
  if (await personWroteInThread(input.parentMessageId, personId)) return;
  const dmRef = await channelService.resolveAgentFacingChannelRef(input.serverId, input.agentId, input.dmChannelId);
  throw dmMainTimelineRefusal(dmRef ?? "dm:@<name>");
}

/** The delivered content with the Lab's line before it (the stored message is unchanged). */
export function withDmMainTimelineDeliveryNote(content: string): string {
  return `[${DM_MAIN_TIMELINE_DELIVERY_NOTE}]\n${content}`;
}

/**
 * Whether a person's own message on the main timeline of their DM with
 * `agentId` is delivered with the Lab's line: the flag is on for the server
 * (asked first, cached: it is off almost everywhere) and the DM is between
 * that person and that agent.
 */
export async function dmMainTimelineDeliveryNoteApplies(input: {
  serverId: string;
  dmChannelId: string;
  agentId: string;
  senderUserId: string;
}): Promise<boolean> {
  if (!await isDmMainTimelineLabOnCached(input.serverId)) return false;
  return await personOfAgentDm(input.dmChannelId, input.agentId) === input.senderUserId;
}
