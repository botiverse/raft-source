/**
 * The Slack / Feishu members `raft channel members` lists to an agent
 * (#botiverse-raft-IM-bridge:#85, asked by yezizp; scope Warden 32680a27):
 * the people of the bridged conversation, each with the exact text that
 * calls them with an `@` from Raft.
 *
 * Who sees it: an agent that is a member of the bridged channel (for a thread,
 * of its channel) on the agent's own server. That agent already reads these
 * members' messages, and its `@` is resolved against this same list, so the
 * list shows it nothing new. Nothing is listed for a channel the agent is not
 * in, a DM, or a joint channel bridged by another server (only the host
 * server's own binding is a send's: selectOrdinaryMessageOutboundProvider).
 *
 * The members are the send's (readImMemberDirectory): one read path, the one
 * that decides whether an `@` reaches someone. Reading never calls Slack or
 * Feishu; a Feishu pair's member sync is asked to run as the web's member
 * list asks it (requestFeishuMemberRefresh: throttled, shares the sync's
 * request budget, never awaited).
 */
import {
  AGENT_API_IM_MEMBERS_DEFAULT_LIMIT,
  AGENT_API_IM_MEMBERS_MAX_LIMIT,
  imMemberWrittenName,
  type AgentApiChannelImMembers,
  type ImMemberMentionProvider,
} from "@botiverse/raft-shared";

import { getDb, type DatabaseExecutor } from "../db/index";
import * as channelService from "./channelService";
import { selectOrdinaryMessageOutboundProvider } from "./externalDeliveryOutboxService";
import { requestFeishuMemberRefresh } from "./feishuBridgeMemberRefresh";
import { readImMemberDirectory } from "./imMemberMentionService";

export interface AgentImMembersPageRequest {
  offset?: number;
  limit?: number;
  query?: string;
}

function isImProvider(provider: string): provider is ImMemberMentionProvider {
  return provider === "slack" || provider === "feishu";
}

/**
 * The IM members section for `channelId` (the agent's resolved target), or
 * null when there is none to show this agent. A failed read is
 * `read_failed`, never an empty list: the agent is told it could not be read.
 */
export async function agentImMembersView(input: {
  serverId: string;
  agentId: string;
  channelId: string;
  page?: AgentImMembersPageRequest;
  executor?: DatabaseExecutor;
  now?: Date;
  /** Tests: the member read (a failing one). */
  readDirectory?: typeof readImMemberDirectory;
}): Promise<AgentApiChannelImMembers | null> {
  const executor = input.executor ?? getDb();
  // Known only once the agent is confirmed a member: a failure before that names no provider (nor that there is one).
  let provider: ImMemberMentionProvider | null = null;
  try {
    const selection = await selectOrdinaryMessageOutboundProvider({ executor, requestedChannelId: input.channelId });
    if (selection.kind !== "selected" || !isImProvider(selection.provider) || selection.serverId !== input.serverId) return null;
    const bindingChannel = await channelService.getChannel(selection.bindingChannelId);
    if (!bindingChannel || bindingChannel.serverId !== input.serverId) return null;
    const isMember = channelService.isEnabledAllChannel(bindingChannel)
      || await channelService.isChannelAgent(bindingChannel.id, input.agentId, executor);
    if (!isMember) return null;
    provider = selection.provider;
    requestFeishuMemberRefresh(bindingChannel.id);
    const directory = await (input.readDirectory ?? readImMemberDirectory)(executor, provider, input.serverId, bindingChannel.id, input.now);
    if (directory.state !== "listed") return { provider, state: directory.state };

    const offset = Math.max(0, input.page?.offset ?? 0);
    const limit = Math.min(AGENT_API_IM_MEMBERS_MAX_LIMIT, Math.max(1, input.page?.limit ?? AGENT_API_IM_MEMBERS_DEFAULT_LIMIT));
    // A name search: any of the member's names holding the text, as written or as an @ writes it (case aside).
    const query = input.page?.query?.trim().toLocaleLowerCase("en-US") ?? "";
    const matching = query
      ? directory.members.filter((member) => member.names.some((name) => (
        name.toLocaleLowerCase("en-US").includes(query) || imMemberWrittenName(name).toLocaleLowerCase("en-US").includes(query)
      )))
      : directory.members;
    return {
      provider,
      state: "listed",
      total: matching.length,
      offset,
      limit,
      ...(query ? { query: input.page!.query!.trim() } : {}),
      members: matching.slice(offset, offset + limit).map((member) => ({
        id: member.projectionId,
        displayName: member.displayName,
        mention: member.mention,
        ...(member.sharedName ? { sharedName: true as const } : {}),
      })),
    };
  } catch (error) {
    console.warn("agent IM member directory read failed", {
      channelId: input.channelId,
      error: error instanceof Error ? error.name : "unknown",
    });
    // Said, never an empty list. Before the membership check passed, no provider is named.
    return provider === null ? { state: "read_failed" } : { provider, state: "read_failed" };
  }
}
