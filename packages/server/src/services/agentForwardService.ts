/**
 * #wg-ax:#47: Native message forwarding for ordinary agents under their own
 * identity (`senderType: "agent"`, no `delegatedByAgentId`).
 *
 * Reuses the #12726 forward core (`buildForwardedBundleMetadata`,
 * `forwardBundleAsAgent`, `persistForwardBundle`): identical snapshot format,
 * `canView` visibility checks, and destination-owned attachment projections.
 *
 * Execution order guarantees zero partial sends and zero side effects when a
 * request is refused or held:
 *   1. Validate caps and resolve all source messages (visible-only ambiguity
 *      candidates, history window, chat-only, no forward-of-forward, single
 *      source conversation).
 *   2. Plan and admit ALL targets read-only (no DM / thread / task creation).
 *   3. Compute per-target audience expansion; if `holdOnExternalAudience` is
 *      true and any target widens audience or crosses servers, return
 *      `state: "held", holdReason: "external_audience"` with zero writes and
 *      zero read-cursor changes.
 *   4. Evaluate unread freshness across ALL existing target conversations; if
 *      any target has unseen messages, return `state: "held", holdReason:
 *      "unread_messages"` with zero forwards written.
 *   5. Materialize targets and forward to each destination idempotently. A
 *      request whose agent confirmed the wider audience
 *      (`externalAudienceConfirmed`) skips no check; once written, the Server
 *      logs the wider targets it newly wrote (ids and counts only; an
 *      idempotent replay or a failed target logs nothing).
 */
import type { Server as SocketServer } from "socket.io";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import {
  formatAgentTaskRef,
  isSubConversationType,
  parseDmPeerRef,
  type AgentApiHeldFreshnessResponse,
  type AgentApiMessageForwardAudience,
  type AgentApiMessageForwardBody,
  type AgentApiMessageForwardHeldExternalTarget,
  type AgentApiMessageForwardHeldUnreadTarget,
  type AgentApiMessageForwardResponse,
  type AgentApiMessageForwardResult,
  type AgentApiMessageForwardSource,
  type AgentApiMessageForwardVisibility,
  type ServerId,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  agents,
  channelAgents,
  channelHumans,
  channels,
  jointChannels,
  jointChannelServers,
  messages,
  serverMembers,
  tasks,
} from "../db/schema";
import { JointChannelAccessChangedError } from "../lib/channelActorPermissions";
import { isMessageShortId, messageIdShortPrefixConditions, UUID_RE } from "../lib/messageId";
import { RefusalError, sentenceQuoting, type RefusalInput, type RefusalStatus } from "../lib/refusal";
import { CHANNEL_ARCHIVED_REFUSAL, JOINT_TASK_READ_ONLY_REFUSAL, unwritableTargetRefusal, type UnwritableAgentTarget } from "../routes/agentRouteRefusals";
import { conversationPersonAccountGone, isLiveUser } from "../platform/actors";
import {
  admitAppMemberRefDmTarget,
  APP_SUBJECT_DM_TARGET_PREFIX,
  parseAppMemberRefDmTarget,
  parseAppSubjectDmTarget,
  resolveAgentTaskRefConversation,
  resolveWritableAgentTarget,
  taskRefOfMessageTarget,
} from "../routes/agentWritableTarget";
import { MAX_MESSAGE_LENGTH } from "../routes/messages";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { AGENT_REMINDERS_DM_PEER } from "./agentPrivateSurfaces";
import * as agentService from "./agentService";
import { findThreadTargetParentMessage, parseThreadTarget } from "./agentThreadTarget";
import { resolveAppBotDmPeerUserId } from "./appBotIdentityService";
import { ForwardPersistenceError } from "./attachmentForwardService";
import { ChannelConversionInProgressError } from "./channelConversionFenceService";
import * as channelService from "./channelService";
import { DmPeerNotMemberError } from "./dmSendPolicy";
import { DmTargetResolutionError } from "./dmTargetResolutionError";
import { agentHistoryLimitedRefusal, getServerHistoryWindowForRead, isBehindHistoryWindow } from "./historyWindow";
import {
  buildForwardedBundleMetadata,
  forwardBundleAsAgent,
  forwardMessageContent,
  ForwardRequestError,
  hasActionMetadata,
  isForwardedBundleActionMetadata,
  MAX_FORWARD_BUNDLE_ITEMS,
  resolveForwardSourceVisibleChannel,
} from "./messageForwardService";
import * as messageService from "./messageService";
import { channelBillingReadOnlyRefusal, getChannelBillingReadOnly, isChannelReadOnlyByQuota } from "./planService";
import { isAppId } from "./rapRegistry";
import { getBuiltInConversationChannel } from "./rapRegistryStore";
import { getMemberRoleIncludingRetired } from "./serverService";
import { isHistoricalJointTaskReadOnly, resolveTaskChannelSurface } from "./taskChannelSurface";
import { getTaskForConversationChannel } from "./taskConversationService";
import * as userService from "./userService";
import { canView } from "./visibilityService";

export const MAX_AGENT_FORWARD_TARGETS = 10;

type MessageChannel = NonNullable<Awaited<ReturnType<typeof channelService.getChannel>>>;
type FreshnessChannelType = "channel" | "private" | "joint" | "dm" | "thread";

export interface AgentForwardFreshnessCallbacks<TEval> {
  evaluate: (input: {
    channelId: string;
    channelType: FreshnessChannelType;
    seenUpToSeq: number | undefined;
    requestedSeenExactSeqs: number[] | undefined;
  }) => Promise<TEval & { newMessageCount: number }>;
  renderHold: (input: {
    channelId: string;
    channelType: FreshnessChannelType;
    target: string;
    withhold: boolean;
    evaluation: TEval;
  }) => Promise<AgentApiHeldFreshnessResponse>;
}

type RootVisibilityChannel = {
  id: string;
  type: "channel" | "private" | "dm" | "joint";
  name: string;
};

type PlannedTargetBase = {
  inputTarget: string;
  canonicalTarget: string;
  rootChannelId: string | null;
  rootChannelType: "channel" | "private" | "dm" | "joint";
};

type PlannedForwardTarget =
  | (PlannedTargetBase & {
      kind: "existing";
      channelId: string;
      channelType: FreshnessChannelType;
      isTaskConversation: boolean;
    })
  | (PlannedTargetBase & {
      kind: "new_dm";
      peerKind: "human" | "agent";
      peerId: string;
    })
  | (PlannedTargetBase & {
      kind: "new_thread";
      parentChannelId: string;
    })
  | (PlannedTargetBase & {
      kind: "new_task_conversation";
      boardChannelId: string;
    });

type ViewerSet = {
  humans: Set<string>;
  agents: Set<string>;
  crossServer: boolean;
};

function toVisibility(type: "channel" | "private" | "dm" | "joint"): AgentApiMessageForwardVisibility {
  return type === "channel" ? "public" : type;
}

function toSourceChannelType(type: string): AgentApiMessageForwardSource["channelType"] {
  if (type === "private" || type === "dm" || type === "joint" || type === "thread" || type === "task") {
    return type;
  }
  return "channel";
}

function toFreshnessChannelType(type: string): FreshnessChannelType {
  if (type === "private" || type === "joint" || type === "dm") return type;
  if (type === "thread" || type === "task") return "thread";
  return "channel";
}

async function resolveRootVisibilityChannel(
  serverId: string,
  visibleChannel: MessageChannel,
): Promise<RootVisibilityChannel | null> {
  if (visibleChannel.type === "channel" || visibleChannel.type === "private" || visibleChannel.type === "dm" || visibleChannel.type === "joint") {
    return { id: visibleChannel.id, type: visibleChannel.type, name: visibleChannel.name };
  }
  if (visibleChannel.type === "task") {
    const jointThread = await channelService.getJointThreadProjectionByLocalThread(visibleChannel.id, serverId);
    const parentId = jointThread?.localParentChannelId ?? visibleChannel.parentChannelId;
    if (!parentId) return null;
    const parent = await channelService.getChannel(parentId);
    if (!parent) return null;
    return resolveRootVisibilityChannel(serverId, parent);
  }
  if (visibleChannel.type === "thread") {
    const jointThread = await channelService.getJointThreadProjectionByLocalThread(visibleChannel.id, serverId);
    if (jointThread) {
      const parent = await channelService.getChannel(jointThread.localParentChannelId);
      return parent ? resolveRootVisibilityChannel(serverId, parent) : null;
    }
    if (visibleChannel.parentChannelId) {
      const parent = await channelService.getChannel(visibleChannel.parentChannelId);
      if (parent) return resolveRootVisibilityChannel(serverId, parent);
    }
    if (visibleChannel.parentMessageId) {
      const parentMsg = await messageService.getMessage(visibleChannel.parentMessageId);
      if (parentMsg) {
        const parent = await channelService.getChannel(parentMsg.channelId);
        if (parent) return resolveRootVisibilityChannel(serverId, parent);
      }
    }
  }
  return null;
}

async function formatAgentConversationTarget(
  serverId: string,
  agentId: string,
  visibleChannel: MessageChannel,
  storageChannel: MessageChannel = visibleChannel,
): Promise<string> {
  if (!isSubConversationType(visibleChannel.type)) {
    return (await channelService.resolveAgentFacingChannelRef(serverId, agentId, visibleChannel.id))
      ?? (visibleChannel.type === "dm" ? "dm" : `#${visibleChannel.name}`);
  }
  const jointThread = await channelService.getJointThreadProjectionByLocalThread(visibleChannel.id, serverId);
  if (visibleChannel.type === "task") {
    const parentId = jointThread?.localParentChannelId ?? visibleChannel.parentChannelId;
    const task = await getTaskForConversationChannel(jointThread?.canonicalThreadChannelId ?? storageChannel.id);
    const parentRef = parentId ? await channelService.resolveAgentFacingChannelRef(serverId, agentId, parentId) : null;
    if (parentRef && task) {
      const ref = formatAgentTaskRef(parentRef, task.taskNumber);
      if (ref) return ref;
    }
    return parentRef ?? `#${visibleChannel.name}`;
  }
  // Thread: `<parentRef>:<parentMessageShortId>`
  const canonicalThread = jointThread ? await channelService.getChannel(jointThread.canonicalThreadChannelId) : storageChannel;
  const parentMessageId = canonicalThread?.parentMessageId ?? visibleChannel.parentMessageId;
  let parentId = jointThread?.localParentChannelId ?? visibleChannel.parentChannelId;
  if (!parentId && parentMessageId) {
    const parentMsg = await messageService.getMessage(parentMessageId);
    parentId = parentMsg?.channelId ?? null;
  }
  const parentRef = parentId ? await channelService.resolveAgentFacingChannelRef(serverId, agentId, parentId) : null;
  if (parentRef && parentMessageId) return `${parentRef}:${parentMessageId.slice(0, 8)}`;
  return parentRef ?? `#${visibleChannel.name}`;
}

async function resolveConversationViewers(
  serverId: string,
  root: RootVisibilityChannel,
): Promise<ViewerSet> {
  const db = getDb();
  if (root.type === "joint") {
    const [members, projections] = await Promise.all([
      channelService.getChannelMembers(root.id),
      channelService.getActiveJointChannelProjectionsByLocalChannel(root.id),
    ]);
    return {
      humans: new Set(members.humans.map((h) => h.id)),
      agents: new Set(members.agents.map((a) => a.id)),
      crossServer: projections.some((p) => p.serverId !== serverId),
    };
  }
  if (root.type === "channel") {
    const [nonGuestRows, explicitGuestRows, liveAgentRows] = await Promise.all([
      db.select({ userId: serverMembers.userId })
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), ne(serverMembers.role, "guest"))),
      db.select({ userId: channelHumans.userId })
        .from(channelHumans)
        .innerJoin(serverMembers, and(
          eq(serverMembers.serverId, serverId),
          eq(serverMembers.userId, channelHumans.userId),
        ))
        .where(eq(channelHumans.channelId, root.id)),
      db.select({ id: agents.id })
        .from(agents)
        .where(and(
          eq(agents.serverId, serverId),
          isNull(agents.deletedAt),
        )),
    ]);
    const humans = new Set<string>();
    for (const row of nonGuestRows) humans.add(row.userId);
    for (const row of explicitGuestRows) humans.add(row.userId);
    return {
      humans,
      agents: new Set(liveAgentRows.map((a) => a.id)),
      crossServer: false,
    };
  }
  // private or dm: explicit membership rows in this server
  const [humanRows, agentRows] = await Promise.all([
    db.select({ userId: channelHumans.userId })
      .from(channelHumans)
      .innerJoin(serverMembers, and(
        eq(serverMembers.serverId, serverId),
        eq(serverMembers.userId, channelHumans.userId),
      ))
      .where(eq(channelHumans.channelId, root.id)),
    db.select({ agentId: channelAgents.agentId })
      .from(channelAgents)
      .innerJoin(agents, and(
        eq(agents.id, channelAgents.agentId),
        eq(agents.serverId, serverId),
        isNull(agents.deletedAt),
      ))
      .where(eq(channelAgents.channelId, root.id)),
  ]);
  return {
    humans: new Set(humanRows.map((r) => r.userId)),
    agents: new Set(agentRows.map((r) => r.agentId)),
    crossServer: false,
  };
}

async function computeTargetAudience(
  serverId: string,
  agentId: string,
  sourceRoot: RootVisibilityChannel,
  sourceViewers: ViewerSet,
  planned: PlannedForwardTarget,
  viewerCache: Map<string, ViewerSet>,
): Promise<AgentApiMessageForwardAudience> {
  if (planned.rootChannelId && planned.rootChannelId === sourceRoot.id) {
    return {
      outsideSourceHumanCount: 0,
      outsideSourceAgentCount: 0,
      crossServer: false,
      expandsAudience: false,
    };
  }
  let destViewers: ViewerSet;
  if (planned.kind === "new_dm") {
    destViewers = {
      humans: planned.peerKind === "human" ? new Set([planned.peerId]) : new Set(),
      agents: planned.peerKind === "agent" ? new Set([planned.peerId]) : new Set(),
      crossServer: false,
    };
  } else {
    const rootId = planned.rootChannelId!;
    const cached = viewerCache.get(rootId);
    if (cached) {
      destViewers = cached;
    } else {
      const rootChannel = await channelService.getChannel(rootId);
      if (!rootChannel) {
        destViewers = { humans: new Set(), agents: new Set(), crossServer: false };
      } else {
        destViewers = await resolveConversationViewers(serverId, {
          id: rootChannel.id,
          type: planned.rootChannelType,
          name: rootChannel.name,
        });
      }
      viewerCache.set(rootId, destViewers);
    }
  }

  let outsideSourceHumanCount = 0;
  for (const userId of destViewers.humans) {
    if (!sourceViewers.humans.has(userId)) outsideSourceHumanCount += 1;
  }
  let outsideSourceAgentCount = 0;
  for (const otherAgentId of destViewers.agents) {
    if (otherAgentId !== agentId && !sourceViewers.agents.has(otherAgentId)) {
      outsideSourceAgentCount += 1;
    }
  }
  const expandsAudience = destViewers.crossServer || outsideSourceHumanCount > 0 || outsideSourceAgentCount > 0;
  return {
    outsideSourceHumanCount,
    outsideSourceAgentCount,
    crossServer: destViewers.crossServer,
    expandsAudience,
  };
}

interface ResolvedSourceEntry {
  rawInput: string;
  message: typeof messages.$inferSelect;
  visibleChannel: MessageChannel;
  storageChannel: MessageChannel;
  targetLabel: string;
}

async function resolveAgentForwardSources(
  serverId: ServerId,
  agentId: string,
  rawInputs: readonly string[],
): Promise<{
  resolvedIds: string[];
  sourceSummary: AgentApiMessageForwardSource;
  sourceRoot: RootVisibilityChannel;
}> {
  const db = getDb();
  const historyWindow = await getServerHistoryWindowForRead(serverId);
  const entries: ResolvedSourceEntry[] = [];
  const seenMessageIds = new Set<string>();

  for (const rawItem of rawInputs) {
    const raw = rawItem.trim();
    if (!raw || (!UUID_RE.test(raw) && !isMessageShortId(raw))) {
      throw new RefusalError(400, {
        code: "INVALID_ARG",
        error: sentenceQuoting(
          [raw],
          `${raw} is not a valid message id. Pass a full UUID or an 8-character short id.`,
          "Each message id must be a full UUID or an 8-character short id.",
        ),
      });
    }

    const baseConditions = [
      isNull(messages.deletedAt),
      sql`(${channels.serverId} = ${serverId} OR ${jointChannelServers.serverId} = ${serverId})`,
      isMessageShortId(raw) ? and(...messageIdShortPrefixConditions(raw))! : eq(messages.id, raw),
    ];
    const rows = await db
      .select({ message: messages, storageChannel: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(jointChannels, and(
        eq(jointChannels.canonicalChannelId, messages.channelId),
        eq(jointChannels.status, "active"),
      ))
      .leftJoin(jointChannelServers, and(
        eq(jointChannelServers.jointChannelId, jointChannels.id),
        eq(jointChannelServers.serverId, serverId),
        eq(jointChannelServers.status, "active"),
      ))
      .where(and(...baseConditions))
      .limit(50);

    // Deduplicate join rows by message.id and filter strictly by `canView` for this agent.
    const seenRowIds = new Set<string>();
    const visible: Array<{ message: typeof messages.$inferSelect; visibleChannel: MessageChannel; storageChannel: MessageChannel }> = [];
    for (const row of rows) {
      if (seenRowIds.has(row.message.id)) continue;
      seenRowIds.add(row.message.id);
      const visibleChannel = await resolveForwardSourceVisibleChannel({
        serverId,
        storageChannel: row.storageChannel,
      });
      if (!visibleChannel) continue;
      const [canRead] = await canView(
        { type: "agent", id: agentId, serverId },
        [{ kind: "conversation", channelId: visibleChannel.id }],
      );
      if (!canRead) continue;
      visible.push({ message: row.message, visibleChannel, storageChannel: row.storageChannel });
    }

    if (visible.length === 0) {
      throw new RefusalError(404, {
        code: "source_not_found",
        error: sentenceQuoting(
          [raw],
          `${raw} was not found, or you can't read it. Leave it out and run the command again.`,
          "A message id was not found, or you can't read it. Leave it out and run the command again.",
        ),
      });
    }

    const inWindow = visible.filter((candidate) => !isBehindHistoryWindow(candidate.message.createdAt, historyWindow));
    if (inWindow.length === 0) {
      throw new RefusalError(404, agentHistoryLimitedRefusal(historyWindow));
    }
    if (inWindow.length > 1) {
      const shown = inWindow.slice(0, 4);
      const candidateLabels: Array<{ messageId: string; target: string }> = [];
      for (const candidate of shown) {
        candidateLabels.push({
          messageId: candidate.message.id,
          target: await formatAgentConversationTarget(serverId, agentId, candidate.visibleChannel, candidate.storageChannel),
        });
      }
      const listed = candidateLabels.map((c) => `${c.messageId} in ${c.target}`).join(", ");
      const overflow = inWindow.length > 4 ? `, and ${inWindow.length - 4} more` : "";
      const quoted = `${raw} matches ${inWindow.length} messages you can read: ${listed}${overflow}. Run again with the full id.`;
      throw new RefusalError(400, {
        code: "INVALID_ARG",
        error: sentenceQuoting(
          [raw, ...candidateLabels.map((c) => c.target)],
          quoted,
          `That short id matches ${inWindow.length} messages you can read. Run again with the full id.`,
        ),
      });
    }

    const chosen = inWindow[0]!;
    if (seenMessageIds.has(chosen.message.id)) continue;
    seenMessageIds.add(chosen.message.id);

    if (isForwardedBundleActionMetadata(chosen.message.actionMetadata)) {
      const shortId = chosen.message.id.slice(0, 8);
      throw new RefusalError(400, {
        code: "INVALID_ARG",
        error: sentenceQuoting(
          [raw],
          `${raw} is a forward. Forward the original message instead; the command below shows where it came from.`,
          "Forwarded messages can't be forwarded. Forward the original message instead.",
        ),
        next: { cli: ["message", "resolve", shortId, "--forwarded", "1"] },
      });
    }

    if (chosen.message.messageType !== "chat" || hasActionMetadata(chosen.message.actionMetadata)) {
      throw new RefusalError(400, {
        code: "INVALID_ARG",
        error: sentenceQuoting(
          [raw],
          `${raw} can't be forwarded because only ordinary chat messages can be forwarded. Leave it out and run the command again.`,
          "Only ordinary chat messages can be forwarded. Leave non-chat messages out and run the command again.",
        ),
      });
    }

    const targetLabel = await formatAgentConversationTarget(serverId, agentId, chosen.visibleChannel, chosen.storageChannel);
    entries.push({
      rawInput: raw,
      message: chosen.message,
      visibleChannel: chosen.visibleChannel,
      storageChannel: chosen.storageChannel,
      targetLabel,
    });
  }

  // Match messageForwardService's single-source rule: a thread reply and its
  // thread parent message belong to the same thread bundle.
  const selectedThreadByParentMessageId = new Map<string, ResolvedSourceEntry>();
  for (const entry of entries) {
    if (entry.storageChannel.type === "thread" && entry.storageChannel.parentMessageId) {
      selectedThreadByParentMessageId.set(entry.storageChannel.parentMessageId, entry);
    }
  }
  const bundleSourceOf = (entry: ResolvedSourceEntry) => {
    if (entry.storageChannel.type === "thread") return entry.visibleChannel.id;
    const threadEntry = selectedThreadByParentMessageId.get(entry.message.id);
    return threadEntry ? threadEntry.visibleChannel.id : entry.visibleChannel.id;
  };

  const first = entries[0]!;
  const firstBundleSourceId = bundleSourceOf(first);
  const mismatch = entries.find((entry) => bundleSourceOf(entry) !== firstBundleSourceId);
  if (mismatch) {
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: sentenceQuoting(
        [first.rawInput, first.targetLabel, mismatch.rawInput, mismatch.targetLabel],
        `${first.rawInput} is in ${first.targetLabel} and ${mismatch.rawInput} is in ${mismatch.targetLabel}. One forward takes messages from one conversation: forward each conversation separately.`,
        "One forward takes messages from one conversation: forward each conversation separately.",
      ),
    });
  }

  // If the bundle combines a parent message + its thread replies, summarize the source as the thread itself.
  const primaryEntry = entries.find((entry) => entry.visibleChannel.id === firstBundleSourceId) ?? first;
  const sourceRoot = await resolveRootVisibilityChannel(serverId, primaryEntry.visibleChannel);
  if (!sourceRoot) {
    throw new RefusalError(404, {
      code: "source_not_found",
      error: "The source conversation was not found, or you can't read it. Check the message ids and try again.",
    });
  }

  return {
    resolvedIds: entries.map((e) => e.message.id),
    sourceSummary: {
      channelId: primaryEntry.visibleChannel.id,
      target: primaryEntry.targetLabel,
      channelType: toSourceChannelType(primaryEntry.visibleChannel.type),
      visibility: toVisibility(sourceRoot.type),
      itemCount: entries.length,
    },
    sourceRoot,
  };
}

function throwTargetRefusal(status: RefusalStatus, refusal: RefusalInput, target: string, multiTarget: boolean): never {
  if (!multiTarget) throw new RefusalError(status, refusal);
  const prefixed = sentenceQuoting([target], `${target}: ${refusal.error}`, refusal.error);
  throw new RefusalError(status, { ...refusal, error: prefixed });
}

async function assertDestinationWritableNow(
  serverId: string,
  channelId: string,
  target: string,
  multiTarget: boolean,
): Promise<void> {
  if (await channelService.isChannelArchived(channelId)) {
    throwTargetRefusal(409, CHANNEL_ARCHIVED_REFUSAL, target, multiTarget);
  }
  const billingReadOnly = await getChannelBillingReadOnly(channelId, serverId);
  if (billingReadOnly) {
    throwTargetRefusal(403, channelBillingReadOnlyRefusal(billingReadOnly), target, multiTarget);
  }
  if (await isChannelReadOnlyByQuota(channelId, serverId)) {
    throwTargetRefusal(403, {
      code: "channel_read_only",
      error: "This channel is read-only on your current plan, so new messages can't be posted here.",
      suggestedNextAction: "A server owner can upgrade the plan to make it writable again.",
    }, target, multiTarget);
  }
}

async function findExistingThreadChannelId(
  serverId: string,
  parentChannelId: string,
  parentMessageId: string,
): Promise<string | null> {
  const db = getDb();
  const parent = await channelService.getChannel(parentChannelId);
  if (!parent) return null;
  if (parent.type === "joint") {
    const resolved = await channelService.resolveChannelAccess({ serverId, channelId: parentChannelId });
    if (resolved?.kind !== "joint") return null;
    const [canonicalThread] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(
        eq(channels.type, "thread"),
        eq(channels.parentMessageId, parentMessageId),
        isNull(channels.deletedAt),
      ))
      .limit(1);
    if (!canonicalThread) return null;
    const projections = await channelService.getActiveJointThreadProjectionsByCanonicalThread(canonicalThread.id);
    const local = projections.find((p) => p.localServerId === serverId);
    return local?.localThreadChannelId ?? null;
  }
  const [thread] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(
      eq(channels.serverId, serverId),
      eq(channels.type, "thread"),
      eq(channels.parentMessageId, parentMessageId),
      isNull(channels.deletedAt),
    ))
    .limit(1);
  return thread?.id ?? null;
}

function throwUnwritableTarget(
  outcome: UnwritableAgentTarget,
  target: string,
  multiTarget: boolean,
): never {
  const { status, refusal } = unwritableTargetRefusal(outcome, target);
  throwTargetRefusal(status, refusal, target, multiTarget);
}

/**
 * Side-effect-free twin of `resolveWritableAgentTarget` for pre-flight checks:
 * validates every target's admission, archive state, billing/quota, and peer
 * disambiguation WITHOUT creating new DMs, threads, or task conversations.
 */
async function planWritableForwardTarget(
  serverId: string,
  agentId: string,
  rawTarget: string,
  multiTarget: boolean,
  opts: { appSubjectDm?: { credentialId: string | undefined } },
): Promise<PlannedForwardTarget> {
  const planned = await planWritableForwardTargetBeforePersonCheck(serverId, agentId, rawTarget, multiTarget, opts);
  // The send's rule (resolveWritableAgentTarget), judged once on what the plan
  // found, whatever spelling found it: a DM, or a thread or task conversation
  // in one (existing or to be created), whose person's account no longer
  // exists reaches no one.
  if (planned.rootChannelType === "dm" && planned.rootChannelId && await conversationPersonAccountGone(planned.rootChannelId)) {
    throwUnwritableTarget("person-account-gone", planned.inputTarget, multiTarget);
  }
  // A first DM, as resolveWritableHumanDm: no DM with a person whose account no longer exists.
  if (planned.kind === "new_dm" && planned.peerKind === "human" && !await isLiveUser(planned.peerId)) {
    throwUnwritableTarget("person-account-gone", planned.inputTarget, multiTarget);
  }
  return planned;
}

async function planWritableForwardTargetBeforePersonCheck(
  serverId: string,
  agentId: string,
  rawTarget: string,
  multiTarget: boolean,
  opts: { appSubjectDm?: { credentialId: string | undefined } },
): Promise<PlannedForwardTarget> {
  const target = rawTarget.trim();

  if (!target) throwUnwritableTarget(null, target, multiTarget);

  // 1. App Bot `dm:sub:<sub>`
  if (opts.appSubjectDm && target.startsWith(APP_SUBJECT_DM_TARGET_PREFIX)) {
    const sub = parseAppSubjectDmTarget(target);
    if (!sub) throwUnwritableTarget(null, target, multiTarget);
    const userId = await resolveAppBotDmPeerUserId({
      serverId,
      agentId,
      credentialId: opts.appSubjectDm.credentialId,
      sub,
    });
    if (!userId) throwUnwritableTarget(null, target, multiTarget);
    const existingDm = await channelService.findHumanAgentDm(serverId, agentId, userId);
    if (existingDm) {
      if (!(await channelService.canAgentPostToChannel(existingDm.channelId, agentId))) {
        throwUnwritableTarget("forbidden", target, multiTarget);
      }
      await assertDestinationWritableNow(serverId, existingDm.channelId, target, multiTarget);
      const canonical = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, existingDm.channelId)) ?? target;
      return {
        kind: "existing",
        inputTarget: target,
        canonicalTarget: canonical,
        channelId: existingDm.channelId,
        channelType: "dm",
        isTaskConversation: false,
        rootChannelId: existingDm.channelId,
        rootChannelType: "dm",
      };
    }
    if (await getMemberRoleIncludingRetired(serverId, userId) === "guest") {
      throwUnwritableTarget("forbidden", target, multiTarget);
    }
    const peerUser = await userService.getUser(userId);
    const canonicalTarget = peerUser?.name ? `dm:@${peerUser.name}` : target;
    return {
      kind: "new_dm",
      inputTarget: target,
      canonicalTarget,
      peerKind: "human",
      peerId: userId,
      rootChannelId: null,
      rootChannelType: "dm",
    };
  }

  // 1b. App Bot `dm:member:<member_ref>` (#proj-apps:#139): the send's own
  // admission (server_admins held, the new-DM budget, every miss alike); the
  // target stays the caller's own, never `dm:@<handle>`.
  if (opts.appSubjectDm && parseAppMemberRefDmTarget(target) !== null) {
    const admission = await admitAppMemberRefDmTarget({
      serverId,
      agentId,
      credentialId: opts.appSubjectDm.credentialId,
      target,
      operation: "messageForward",
    });
    if (admission.kind === "not_found") throwUnwritableTarget(null, target, multiTarget);
    if (admission.kind === "refused") throwTargetRefusal(admission.status, admission.refusal, target, multiTarget);
    const existingDm = await channelService.findHumanAgentDm(serverId, agentId, admission.userId);
    if (existingDm) {
      if (!(await channelService.canAgentPostToChannel(existingDm.channelId, agentId))) {
        throwUnwritableTarget("forbidden", target, multiTarget);
      }
      await assertDestinationWritableNow(serverId, existingDm.channelId, target, multiTarget);
      return {
        kind: "existing",
        inputTarget: target,
        canonicalTarget: target,
        channelId: existingDm.channelId,
        channelType: "dm",
        isTaskConversation: false,
        rootChannelId: existingDm.channelId,
        rootChannelType: "dm",
      };
    }
    return {
      kind: "new_dm",
      inputTarget: target,
      canonicalTarget: target,
      peerKind: "human",
      peerId: admission.userId,
      rootChannelId: null,
      rootChannelType: "dm",
    };
  }

  // 2. Task conversation (`#channel:#7`, `dm:@peer:#7`, or `#channel:#7:<shortid>`)
  const taskRefTarget = taskRefOfMessageTarget(target);
  if (taskRefTarget) {
    const conversation = await resolveAgentTaskRefConversation(serverId, agentId, taskRefTarget, { create: false });
    if (conversation === "forbidden" || conversation === "person-account-gone") throwUnwritableTarget(conversation, target, multiTarget);
    if (conversation === "read-only") throwTargetRefusal(403, JOINT_TASK_READ_ONLY_REFUSAL, target, multiTarget);
    if (conversation === "archived") throwTargetRefusal(409, CHANNEL_ARCHIVED_REFUSAL, target, multiTarget);
    if (conversation) {
      if (!(await channelService.canAgentPostToChannel(conversation.boardChannelId, agentId))) {
        throwUnwritableTarget("forbidden", target, multiTarget);
      }
      const surface = await resolveTaskChannelSurface(serverId, conversation.boardChannelId);
      const [taskRow] = await getDb()
        .select({ createdAt: tasks.createdAt })
        .from(tasks)
        .where(eq(tasks.id, conversation.taskId))
        .limit(1);
      if (surface && taskRow?.createdAt && isHistoricalJointTaskReadOnly(surface, taskRow.createdAt)) {
        throwTargetRefusal(403, JOINT_TASK_READ_ONLY_REFUSAL, target, multiTarget);
      }
      await assertDestinationWritableNow(serverId, conversation.boardChannelId, target, multiTarget);
      const boardChannel = await channelService.getChannel(conversation.boardChannelId);
      const root = boardChannel ? await resolveRootVisibilityChannel(serverId, boardChannel) : null;
      if (!root) throwUnwritableTarget(null, target, multiTarget);
      if (conversation.kind === "conversation") {
        await assertDestinationWritableNow(serverId, conversation.channelId, target, multiTarget);
        return {
          kind: "existing",
          inputTarget: target,
          canonicalTarget: conversation.ref,
          channelId: conversation.channelId,
          channelType: "thread",
          isTaskConversation: true,
          rootChannelId: root.id,
          rootChannelType: root.type,
        };
      }
      return {
        kind: "new_task_conversation",
        inputTarget: target,
        canonicalTarget: conversation.ref,
        boardChannelId: conversation.boardChannelId,
        rootChannelId: root.id,
        rootChannelType: root.type,
      };
    }
  }

  // 3. Reserved DM surfaces
  const isDmTarget = target.startsWith("dm:@") || target.startsWith("DM:@");
  const dmPeerPart = isDmTarget ? target.slice(4) : "";
  const dmThread = isDmTarget ? parseThreadTarget(target) : null;
  const isDmThread = dmThread?.kind === "dm";
  const dmPeerName = dmThread?.kind === "dm" ? dmThread.peerName : dmPeerPart;
  if (isDmTarget && dmPeerName.replace(/~(agent|human)$/i, "").toLowerCase() === AGENT_REMINDERS_DM_PEER) {
    const err = DmTargetResolutionError.privateReminderSurface();
    throwTargetRefusal(err.status, err.toRefusal(), target, multiTarget);
  }

  // 4. Top-level DM target (`dm:@peer[~human|~agent]`)
  if (isDmTarget && !isDmThread) {
    let existingDm: Awaited<ReturnType<typeof channelService.resolveChannelByName>>;
    try {
      existingDm = await channelService.resolveChannelByName(serverId, agentId, target);
    } catch (err) {
      if (err instanceof DmTargetResolutionError) {
        throwTargetRefusal(err.status, err.toRefusal(), target, multiTarget);
      }
      throw err;
    }
    if (existingDm?.type === "dm" && await channelService.isAgentMigrationReceiptChannel(existingDm.channelId)) {
      const err = DmTargetResolutionError.migrationReceiptReadOnly(target);
      throwTargetRefusal(err.status, err.toRefusal(), target, multiTarget);
    }
    if (existingDm?.type === "dm") {
      if (!(await channelService.canAgentPostToChannel(existingDm.channelId, agentId))) {
        throwUnwritableTarget("forbidden", target, multiTarget);
      }
      await assertDestinationWritableNow(serverId, existingDm.channelId, target, multiTarget);
      const canonical = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, existingDm.channelId)) ?? target;
      return {
        kind: "existing",
        inputTarget: target,
        canonicalTarget: canonical,
        channelId: existingDm.channelId,
        channelType: "dm",
        isTaskConversation: false,
        rootChannelId: existingDm.channelId,
        rootChannelType: "dm",
      };
    }

    const parsedPeer = parseDmPeerRef(dmPeerPart);
    if (!parsedPeer.ok) throwUnwritableTarget("peer-not-found", target, multiTarget);
    const { peerName: bareName, peerKind } = parsedPeer;
    const targetUserId = peerKind === "agent" ? null : await channelService.resolveUserByName(serverId, bareName);
    const targetAgentId = peerKind === "human" ? null : await channelService.resolveAgentByName(serverId, bareName, { agentId });
    if (peerKind === null && targetUserId && targetAgentId && targetAgentId !== agentId) {
      const err = DmTargetResolutionError.ambiguous(bareName);
      throwTargetRefusal(err.status, err.toRefusal(), target, multiTarget);
    }
    if (targetUserId) {
      const existingHumanDm = await channelService.findHumanAgentDm(serverId, agentId, targetUserId);
      if (existingHumanDm) {
        if (!(await channelService.canAgentPostToChannel(existingHumanDm.channelId, agentId))) {
          throwUnwritableTarget("forbidden", target, multiTarget);
        }
        await assertDestinationWritableNow(serverId, existingHumanDm.channelId, target, multiTarget);
        const canonical = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, existingHumanDm.channelId)) ?? target;
        return {
          kind: "existing",
          inputTarget: target,
          canonicalTarget: canonical,
          channelId: existingHumanDm.channelId,
          channelType: "dm",
          isTaskConversation: false,
          rootChannelId: existingHumanDm.channelId,
          rootChannelType: "dm",
        };
      }
      if (await getMemberRoleIncludingRetired(serverId, targetUserId) === "guest") {
        throwUnwritableTarget("forbidden", target, multiTarget);
      }
      return {
        kind: "new_dm",
        inputTarget: target,
        canonicalTarget: `dm:@${bareName}${peerKind === "human" ? "~human" : ""}`,
        peerKind: "human",
        peerId: targetUserId,
        rootChannelId: null,
        rootChannelType: "dm",
      };
    }
    if (!targetAgentId) throwUnwritableTarget("peer-not-found", target, multiTarget);
    if (targetAgentId === agentId) throwUnwritableTarget("self-dm", target, multiTarget);
    return {
      kind: "new_dm",
      inputTarget: target,
      canonicalTarget: `dm:@${bareName}${peerKind === "agent" ? "~agent" : ""}`,
      peerKind: "agent",
      peerId: targetAgentId,
      rootChannelId: null,
      rootChannelType: "dm",
    };
  }

  // 5. Thread target (`#channel:<msg8>`, `dm:@peer:<msg8>` or `lounge:@agent:<msg8>`)
  const parsedThread = parseThreadTarget(target);
  if (parsedThread) {
    let localParentChannelId: string | null = null;
    let parentLookupChannelId: string | null = null;
    let builtInAppParentChannelId: string | null = null;
    if (parsedThread.kind === "channel") {
      const localChannel = await channelService.resolveChannelByName(serverId, agentId, `#${parsedThread.channelName}`);
      if (!localChannel || !["channel", "private", "joint"].includes(localChannel.type)) {
        throwUnwritableTarget(null, target, multiTarget);
      }
      parentLookupChannelId = localChannel.channelId;
      if (localChannel.type === "joint") {
        const resolvedAccess = await channelService.resolveChannelAccess({ serverId, channelId: localChannel.channelId });
        if (resolvedAccess?.kind === "joint") {
          localParentChannelId = localChannel.channelId;
          parentLookupChannelId = resolvedAccess.canonicalChannelId;
        }
      }
    } else if (parsedThread.kind === "lounge") {
      const lounge = await channelService.resolveChannelByName(serverId, agentId, `lounge:@${parsedThread.agentName}`);
      if (!lounge || lounge.type !== "channel") throwUnwritableTarget(null, target, multiTarget);
      parentLookupChannelId = lounge.channelId;
    } else {
      let dmChannel: Awaited<ReturnType<typeof channelService.resolveChannelByName>>;
      try {
        dmChannel = await channelService.resolveChannelByName(serverId, agentId, `dm:@${parsedThread.peerName}`);
      } catch (err) {
        if (err instanceof DmTargetResolutionError) {
          throwTargetRefusal(err.status, err.toRefusal(), target, multiTarget);
        }
        throw err;
      }
      if (!dmChannel || dmChannel.type !== "dm") throwUnwritableTarget(null, target, multiTarget);
      parentLookupChannelId = dmChannel.channelId;
      if (isAppId(parsedThread.peerName)) {
        const builtInAppDm = await getBuiltInConversationChannel(serverId, parsedThread.peerName, agentId);
        if (builtInAppDm?.id === dmChannel.channelId) builtInAppParentChannelId = builtInAppDm.id;
      }
    }

    const parentMsg = await findThreadTargetParentMessage(serverId, parentLookupChannelId, parsedThread.shortId, parsedThread.fullId);
    if (!parentMsg) throwUnwritableTarget(null, target, multiTarget);
    const parentChannel = await channelService.getChannel(parentMsg.channelId);
    if (!parentChannel) throwUnwritableTarget(null, target, multiTarget);
    if (parsedThread.kind === "lounge") {
      if (parentMsg.channelId !== parentLookupChannelId) throwUnwritableTarget(null, target, multiTarget);
    } else if (parsedThread.kind === "channel") {
      const visibleParent = localParentChannelId ? await channelService.getChannel(localParentChannelId) : parentChannel;
      if (!visibleParent || !["channel", "private", "joint"].includes(visibleParent.type) || visibleParent.name !== parsedThread.channelName) {
        throwUnwritableTarget(null, target, multiTarget);
      }
    } else {
      if (parentChannel.type !== "dm") throwUnwritableTarget(null, target, multiTarget);
      const parsedPeer = parseDmPeerRef(parsedThread.peerName);
      if (!parsedPeer.ok) throwUnwritableTarget(null, target, multiTarget);
      const { peerName: bareName, peerKind } = parsedPeer;
      const humans = peerKind === "agent" ? [] : await channelService.getChannelHumans(parentMsg.channelId);
      const agentList = peerKind === "human" ? [] : await channelService.getChannelAgents(parentMsg.channelId);
      if (
        !humans.some((h) => h.name === bareName)
        && !agentList.some((a) => a.name === bareName && (peerKind !== "agent" || a.id !== agentId))
        && builtInAppParentChannelId !== parentMsg.channelId
      ) {
        throwUnwritableTarget(null, target, multiTarget);
      }
    }

    const effectiveParentId = localParentChannelId ?? parentMsg.channelId;
    if (!(await channelService.canAgentPostToChannel(effectiveParentId, agentId))) {
      throwUnwritableTarget("forbidden", target, multiTarget);
    }
    await assertDestinationWritableNow(serverId, effectiveParentId, target, multiTarget);
    const effectiveParent = await channelService.getChannel(effectiveParentId);
    const root = effectiveParent ? await resolveRootVisibilityChannel(serverId, effectiveParent) : null;
    if (!root) throwUnwritableTarget(null, target, multiTarget);
    const parentRef = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, effectiveParentId))
      ?? (parsedThread.kind === "channel" ? `#${parsedThread.channelName}` : parsedThread.kind === "lounge" ? `lounge:@${parsedThread.agentName}` : `dm:@${parsedThread.peerName}`);
    const canonicalTarget = `${parentRef}:${parentMsg.id.slice(0, 8)}`;

    const existingThreadId = await findExistingThreadChannelId(serverId, effectiveParentId, parentMsg.id);
    if (existingThreadId) {
      await assertDestinationWritableNow(serverId, existingThreadId, target, multiTarget);
      return {
        kind: "existing",
        inputTarget: target,
        canonicalTarget,
        channelId: existingThreadId,
        channelType: "thread",
        isTaskConversation: false,
        rootChannelId: root.id,
        rootChannelType: root.type,
      };
    }
    return {
      kind: "new_thread",
      inputTarget: target,
      canonicalTarget,
      parentChannelId: effectiveParentId,
      rootChannelId: root.id,
      rootChannelType: root.type,
    };
  }

  // 6. Regular / private / joint channel target (`#channel`), or an Agent Lounge (`lounge:@agent`)
  const resolved = await channelService.resolveChannelByName(serverId, agentId, target);
  if (!resolved) throwUnwritableTarget(null, target, multiTarget);
  if (!(await channelService.canAgentPostToChannel(resolved.channelId, agentId))) {
    throwUnwritableTarget("forbidden", target, multiTarget);
  }
  await assertDestinationWritableNow(serverId, resolved.channelId, target, multiTarget);
  const channel = await channelService.getChannel(resolved.channelId);
  const root = channel ? await resolveRootVisibilityChannel(serverId, channel) : null;
  if (!root) throwUnwritableTarget(null, target, multiTarget);
  const canonicalTarget = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, resolved.channelId)) ?? target;
  return {
    kind: "existing",
    inputTarget: target,
    canonicalTarget,
    channelId: resolved.channelId,
    channelType: toFreshnessChannelType(resolved.type),
    isTaskConversation: false,
    rootChannelId: root.id,
    rootChannelType: root.type,
  };
}

function mapMidLoopFailure(err: unknown): string {
  if (err instanceof ForwardPersistenceError) return err.message;
  if (err instanceof ForwardRequestError) return err.message;
  if (err instanceof channelService.ChannelArchivedError) return CHANNEL_ARCHIVED_REFUSAL.error;
  if (err instanceof DmPeerNotMemberError || err instanceof JointChannelAccessChangedError) return err.message;
  if (err instanceof DmTargetResolutionError) return err.toRefusal().error;
  if (err instanceof ChannelConversionInProgressError) {
    return "This conversation is being converted right now. Run the same forward again in a moment.";
  }
  if (err instanceof messageService.MentionValidationError) return err.message;
  return "Failed to forward to this target. Try again.";
}

export async function forwardMessagesAsAgent<TEval>(input: {
  io: SocketServer;
  orchestrator: AgentOrchestrator;
  serverId: ServerId;
  agentId: string;
  body: AgentApiMessageForwardBody;
  appSubjectDm?: { credentialId: string | undefined };
  freshness: AgentForwardFreshnessCallbacks<TEval>;
}): Promise<AgentApiMessageForwardResponse> {
  const { io, orchestrator, serverId, agentId, body } = input;

  if (body.messages.length === 0) {
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: "Forward needs at least one message id. Pass one or more message ids and try again.",
    });
  }
  if (body.messages.length > MAX_FORWARD_BUNDLE_ITEMS) {
    const splitWord = Math.ceil(body.messages.length / MAX_FORWARD_BUNDLE_ITEMS) === 2 ? "two" : "smaller";
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: `At most ${MAX_FORWARD_BUNDLE_ITEMS} messages per forward; you gave ${body.messages.length}. Split them into ${splitWord} forwards.`,
    });
  }
  if (body.targets.length === 0) {
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: "Forward needs at least one target conversation. Name a channel, DM, thread, or task and try again.",
    });
  }
  if (body.targets.length > MAX_AGENT_FORWARD_TARGETS) {
    const splitWord = Math.ceil(body.targets.length / MAX_AGENT_FORWARD_TARGETS) === 2 ? "two" : "smaller";
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: `At most ${MAX_AGENT_FORWARD_TARGETS} targets per forward; you gave ${body.targets.length}. Split them into ${splitWord} forwards.`,
    });
  }

  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (note.length > MAX_MESSAGE_LENGTH) {
    throw new RefusalError(400, {
      code: "INVALID_ARG",
      error: `Note is too long (at most ${MAX_MESSAGE_LENGTH} characters). Shorten the note and try again.`,
    });
  }

  const agent = await agentService.getAgent(agentId);
  if (!agent || agent.serverId !== serverId || agent.deletedAt) {
    throw new RefusalError(403, {
      code: "agent_not_found",
      error: "This agent is not active on this server, so it can't forward messages.",
    });
  }

  // 1. Resolve and validate all source messages (visible-only, history window, single conversation, no forward-of-forward).
  const { resolvedIds, sourceSummary, sourceRoot } = await resolveAgentForwardSources(serverId, agentId, body.messages);

  // 2. Plan & admit ALL targets read-only BEFORE any hold or write (no DM / thread / task creation yet).
  const multiTarget = body.targets.length > 1;
  const plannedTargets: PlannedForwardTarget[] = [];
  for (const rawTarget of body.targets) {
    const planned = await planWritableForwardTarget(serverId, agentId, rawTarget, multiTarget, {
      appSubjectDm: input.appSubjectDm,
    });
    plannedTargets.push(planned);
  }

  // 3. Compute audience expansion for every target (sequentially so viewerCache deduplicates shared roots).
  const sourceViewers = await resolveConversationViewers(serverId, sourceRoot);
  const viewerCache = new Map<string, ViewerSet>([[sourceRoot.id, sourceViewers]]);
  const plannedWithAudience: Array<{ planned: PlannedForwardTarget; audience: AgentApiMessageForwardAudience }> = [];
  for (const planned of plannedTargets) {
    const audience = await computeTargetAudience(serverId, agentId, sourceRoot, sourceViewers, planned, viewerCache);
    plannedWithAudience.push({ planned, audience });
  }

  // 3a. Once-per-context cross-boundary forced-thinking hold: zero writes and zero read-cursor changes.
  if (body.holdOnExternalAudience === true) {
    const externalTargets: AgentApiMessageForwardHeldExternalTarget[] = plannedWithAudience
      .filter(({ audience }) => audience.expandsAudience)
      .map(({ planned, audience }) => ({
        target: planned.inputTarget,
        canonicalTarget: planned.canonicalTarget,
        channelId: planned.kind === "existing" ? planned.channelId : null,
        audience,
      }));
    if (externalTargets.length > 0) {
      return {
        ok: true,
        state: "held",
        holdReason: "external_audience",
        source: sourceSummary,
        externalAudienceTargets: externalTargets,
      };
    }
  }

  // 4. Evaluate unread freshness across ALL existing target conversations before writing anywhere.
  if (body.continueAnyway !== true) {
    const checkedChannelIds = new Set<string>();
    const toHold: Array<{
      planned: Extract<PlannedForwardTarget, { kind: "existing" }>;
      evaluation: TEval & { newMessageCount: number };
    }> = [];
    for (const { planned } of plannedWithAudience) {
      if (planned.kind !== "existing") continue;
      if (checkedChannelIds.has(planned.channelId)) continue;
      checkedChannelIds.add(planned.channelId);
      const seen = body.seenByTarget?.[planned.inputTarget] ?? body.seenByTarget?.[planned.canonicalTarget];
      const evaluation = await input.freshness.evaluate({
        channelId: planned.channelId,
        channelType: planned.channelType,
        seenUpToSeq: seen?.seenUpToSeq,
        requestedSeenExactSeqs: seen?.seenExactSeqs,
      });
      if (evaluation.newMessageCount > 0) {
        toHold.push({ planned, evaluation });
      }
    }
    if (toHold.length > 0) {
      const withhold = body.freshnessContextMode === "withheld";
      const unreadTargets: AgentApiMessageForwardHeldUnreadTarget[] = [];
      for (const { planned, evaluation } of toHold) {
        const hold = await input.freshness.renderHold({
          channelId: planned.channelId,
          channelType: planned.channelType,
          target: planned.canonicalTarget,
          withhold,
          evaluation,
        });
        unreadTargets.push({
          target: planned.inputTarget,
          canonicalTarget: planned.canonicalTarget,
          conversationId: planned.channelId,
          hold,
        });
      }
      return {
        ok: true,
        state: "held",
        holdReason: "unread_messages",
        source: sourceSummary,
        unreadTargets,
      };
    }
  }

  // 5. Build the authoritative forwarded bundle metadata once, then materialize and post to every target.
  const bundleMetadata = await buildForwardedBundleMetadata({
    serverId,
    forwarderAgentId: agentId,
    sourceMessageIds: resolvedIds,
  });
  const content = forwardMessageContent(note, resolvedIds.length);
  const senderName = agent.displayName || agent.name || "Agent";
  const results: AgentApiMessageForwardResult[] = [];
  const confirmedWiderWrites: Array<{
    channelId: string;
    outsideSourceHumanCount: number;
    outsideSourceAgentCount: number;
    crossServer: boolean;
  }> = [];

  for (const { planned, audience } of plannedWithAudience) {
    let channelId: string | undefined = planned.kind === "existing" ? planned.channelId : undefined;
    let canonicalTarget = planned.canonicalTarget;
    try {
      const resolved = await resolveWritableAgentTarget(serverId, agentId, planned.inputTarget, {
        io,
        appSubjectDm: input.appSubjectDm,
      });
      if (!resolved || typeof resolved === "string") {
        const refusal = resolved === "read-only"
          ? JOINT_TASK_READ_ONLY_REFUSAL
          : resolved === "archived"
            ? CHANNEL_ARCHIVED_REFUSAL
            : unwritableTargetRefusal(resolved, planned.inputTarget).refusal;
        results.push({
          target: planned.inputTarget,
          canonicalTarget,
          ...(channelId ? { channelId } : {}),
          status: "failed",
          error: refusal.error,
        });
        continue;
      }
      channelId = resolved.channelId;
      if (planned.kind === "new_dm" && parseAppSubjectDmTarget(planned.inputTarget)) {
        canonicalTarget = (await channelService.resolveAgentFacingChannelRef(serverId, agentId, channelId)) ?? canonicalTarget;
      }

      const sent = await forwardBundleAsAgent({
        io,
        orchestrator,
        serverId,
        agentId,
        senderName,
        targetChannelId: channelId,
        content,
        note,
        mentions: body.mentions,
        sourceMessageIds: resolvedIds,
        bundleMetadata,
        requestId: body.requestId,
      });

      const isTask = planned.kind === "new_task_conversation"
        || (planned.kind === "existing" && planned.isTaskConversation);
      void orchestrator?.endAgentTypingForPostedMessage?.({
        agentId,
        serverId,
        channelId,
        channelType: isTask ? "task" : resolved.type,
        target: canonicalTarget,
      });

      results.push({
        target: planned.inputTarget,
        canonicalTarget,
        channelId,
        status: "sent",
        messageId: sent.messageId,
        messageSeq: sent.messageSeq,
        ...(sent.replayed ? { replayed: true } : {}),
        ...(sent.deliveredToAgents ? { deliveredToAgents: sent.deliveredToAgents } : {}),
        ...(sent.notStartedAgents.length > 0 ? { notStartedAgents: sent.notStartedAgents } : {}),
        ...(sent.pendingMentionActions.length > 0 ? { pendingMentionActions: sent.pendingMentionActions } : {}),
        ...(sent.unresolvedMentionHandles.length > 0 ? { unresolvedMentionHandles: sent.unresolvedMentionHandles } : {}),
        audience,
      });
      if (body.externalAudienceConfirmed === true && audience.expandsAudience && !sent.replayed) {
        confirmedWiderWrites.push({
          channelId,
          outsideSourceHumanCount: audience.outsideSourceHumanCount,
          outsideSourceAgentCount: audience.outsideSourceAgentCount,
          crossServer: audience.crossServer,
        });
      }
    } catch (err: unknown) {
      results.push({
        target: planned.inputTarget,
        canonicalTarget,
        ...(channelId ? { channelId } : {}),
        status: "failed",
        error: mapMidLoopFailure(err),
      });
    }
  }

  // The agent confirmed a wider audience (its answer to the CLI's question)
  // and at least one wider target was newly written: record who confirmed it.
  // Ids and counts only, never a channel name or a handle; every target was
  // written by now, so a new DM has its channel id.
  if (confirmedWiderWrites.length > 0) {
    console.info("[agent-forward] external audience confirmed by agent", JSON.stringify({
      serverId,
      agentId,
      requestId: body.requestId,
      sourceChannelId: sourceSummary.channelId,
      targets: confirmedWiderWrites,
    }));
  }

  return {
    ok: true,
    state: "sent",
    source: sourceSummary,
    results,
  };
}
