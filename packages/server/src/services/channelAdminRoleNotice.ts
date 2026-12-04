/**
 * Tells an agent it was made a channel admin, or removed as one (#wg-ax:#45).
 * The role change itself only pushed `channel:authority-updated` to clients,
 * which the daemon ignores: the agent got the authority (or lost it) without
 * knowing, as with server roles before agentServerRoleNoticeService.ts.
 *
 * One system row in the channel, which everyone sees:
 * "@actor made @agent a channel admin of #ch." / "@actor removed @agent as a
 * channel admin of #ch." Its producer `channel.agent_admin_role` is
 * history-only (systemMessageBornReadRegistry): where
 * system_messages_history_only is on it counts as nobody's unread except the
 * agent's; where it is off it is born-read for the actor. The agent is its
 * personal-attention target in both cases (an explicit @handle in the line), so
 * it gets a mention fact and is woken through its own mute, and it is the only
 * agent delivered to (targetAgentIds). The commands that changed are appended
 * to that agent's live delivery only (agentDeliveryNote); people never see them.
 *
 * Called after the role change commits, next to deliverChannelMembershipRoleChange,
 * and best effort: a failure is logged and the role change still succeeds.
 * Not from the outbox drain (channelMembershipRoleOutbox.ts): that drain
 * re-sends idempotent socket refreshes for events whose "sent" mark failed,
 * and a system row has no idempotency key there, so a retry could post the line twice.
 */
import type { Server as SocketServer } from "socket.io";
import { CHANNEL_ADMIN_CAPABILITIES, type ChannelAdminCapability } from "@botiverse/raft-shared";
import {
  channelActorHasCapability,
  resolveChannelActorContext,
  type ChannelActorContext,
} from "../lib/channelActorPermissions";
import type { AgentOrchestrator } from "./agentOrchestrator";
import * as agentService from "./agentService";
import * as messageService from "./messageService";
import * as userService from "./userService";

/** The command an agent runs for each capability a channel admin role grants. */
export const CHANNEL_ADMIN_CAPABILITY_COMMANDS: Record<ChannelAdminCapability, string> = {
  editChannelMetadata: "raft channel update",
  archiveChannels: "raft channel archive",
  removeChannelMembers: "raft channel remove-member",
  changeChannelMemberRoles: "raft channel set-role",
};

/**
 * The commands this agent has as a channel admin of the channel its context
 * resolves, from the same rule every check uses (channelActorHasCapability):
 * on a public or private channel all four; on a joint channel a host-appointed
 * admin does not change roles, so no set-role. The context is read after the
 * change, then taken as an admin's, so a removed agent is told what it lost.
 */
export function channelAdminCommandsFor(context: ChannelActorContext): string[] {
  const asAdmin: ChannelActorContext = {
    ...context,
    channelRole: "admin",
    ...(context.jointAuthority && { jointAuthority: { ...context.jointAuthority, appointed: true } }),
  };
  return CHANNEL_ADMIN_CAPABILITIES
    .filter((capability) => channelActorHasCapability(asAdmin, capability, "agent"))
    .map((capability) => CHANNEL_ADMIN_CAPABILITY_COMMANDS[capability]);
}

/** "a, b and c" */
function joinWithAnd(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The timeline line everyone sees. */
export function channelAdminRoleLine(input: { actor: string; agentName: string; channelName: string; madeAdmin: boolean }): string {
  return input.madeAdmin
    ? `${input.actor} made @${input.agentName} a channel admin of #${input.channelName}.`
    : `${input.actor} removed @${input.agentName} as a channel admin of #${input.channelName}.`;
}

/** The agent-only hint (wording: Sage, #wg-ax:#45 0a213241). */
export function channelAdminRoleHint(input: { channelName: string; madeAdmin: boolean; commands: readonly string[] }): string {
  const channel = `#${input.channelName}`;
  const check = `This applies now. Check with: raft channel members "${channel}"`;
  return input.madeAdmin
    ? `You can now manage ${channel}: ${input.commands.join(", ")}. ${check}`
    : `In ${channel}, ${joinWithAnd(input.commands)} now refuse you. ${check}`;
}

async function actorHandle(actor: { type: "user" | "agent"; id: string }): Promise<string> {
  if (actor.type === "agent") {
    const agent = await agentService.getAgent(actor.id);
    return agent?.name ? `@${agent.name}` : "An agent";
  }
  const user = await userService.getUser(actor.id);
  return user?.name ? `@${user.name}` : user?.displayName || "Someone";
}

/**
 * After a committed channel role change (both routes): the notice when an
 * agent's role actually changed. A person's role change, or a no-op, posts
 * nothing. Never throws.
 */
export async function postChannelAdminRoleNotice(
  io: SocketServer | undefined,
  agentOrchestrator: AgentOrchestrator | undefined,
  input: {
    serverId: string;
    channel: { id: string; name: string; type: string };
    requester: { type: "user" | "agent"; id: string };
    change: { changed: boolean; targetType: "user" | "agent"; targetId: string; channelRole: "admin" | "member" };
  },
): Promise<void> {
  const { change, channel } = input;
  if (!io || !agentOrchestrator || !change.changed || change.targetType !== "agent") return;
  try {
    // fanout-ok: three independent reads for one notice.
    const [agent, actor, context] = await Promise.all([
      agentService.getAgent(change.targetId),
      actorHandle(input.requester),
      resolveChannelActorContext(input.serverId, channel.id, "agent", change.targetId),
    ]);
    if (!agent || !context) return;
    const madeAdmin = change.channelRole === "admin";
    const commands = channelAdminCommandsFor(context);
    const broadcast = channel.type === "joint"
      ? messageService.broadcastSystemMessageToLocalSurfaces
      : messageService.broadcastSystemMessage;
    await broadcast(io, agentOrchestrator, channel.id, channelAdminRoleLine({ actor, agentName: agent.name, channelName: channel.name, madeAdmin }), {
      inboxFactPolicy: {
        mode: "record",
        producer: "channel.agent_admin_role",
        reason: "the agent's own channel role changed; it must act on the new one",
        causalActor: input.requester,
      },
      personalAttentionTargets: [{ type: "agent", id: agent.id, name: agent.name }],
      targetAgentIds: [agent.id],
      ...(commands.length > 0 && { agentDeliveryNote: channelAdminRoleHint({ channelName: channel.name, madeAdmin, commands }) }),
    });
  } catch (error) {
    console.error("[ChannelAdminRoleNotice] Failed to post the channel admin role notice:", error);
  }
}
