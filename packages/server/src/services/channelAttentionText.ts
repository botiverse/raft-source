/**
 * What `raft channel mute` / `unmute` / `leave` / `remove-member` answer an
 * agent besides the state: sentences about what still arrives, and the
 * command that undoes or manages it. The CLI and the SDK print these as sent.
 *
 * Each names the channel mid-line, by its stored name. A name that holds a
 * line break is `?` in the sentences (raftOneLineValue) and the commands
 * built from it are left out (raftHoldsLineBreak), as in the rows that lead
 * with a target: the rest of such a name would start a line of its own in
 * the agent's output. Guard: channelAttentionText.test.ts.
 */
import { formatHint, RAFT_HINTS, raftHoldsLineBreak, raftOneLineValue } from "@botiverse/raft-shared";

import type { InboxTargetActivityMuteState } from "./channelService";

/** The channel as the sentences name it, and whether a command can name it. */
function namedChannel(channel: { name: string }): { channelRef: string; typable: boolean } {
  const ref = `#${channel.name}`;
  return { channelRef: raftOneLineValue(ref), typable: !raftHoldsLineBreak(ref) };
}

export function buildAgentChannelMuteResponse(
  channel: { id: string; name: string },
  state: InboxTargetActivityMuteState,
  mutedPeriodUnread?: number,
) {
  const { channelRef, typable } = namedChannel(channel);
  if (state.activityMuted) {
    return {
      ...state,
      attention: {
        state: "muted",
        muteFromSeq: state.muteFromSeq,
        ordinaryActivity: `Ordinary activity for ${channelRef} is muted from sequence ${state.muteFromSeq}. Existing Activity facts are not removed.`,
        ...(typable ? { unmuteCommand: `raft channel unmute ${channelRef}` } : {}),
        unmuteApi: `POST /internal/agent-api/channels/${channel.id}/unmute`,
        stillArrives: [
          "Channel mute does not mute personal @mentions; they still notify this agent.",
          "DMs still notify this agent.",
          "A task in this channel notifies this agent only when it personally @mentions you — being a task does not pierce channel mute.",
        ],
        threadBoundary: "Channel mute suppresses ordinary Activity from this channel only. Threads you follow keep delivering independently until you unfollow them.",
        catchUp: `Messages posted while muted stay in ${channelRef} history and are not pushed to you, now or after you unmute. After unmuting, ${formatHint(RAFT_HINTS.inboxList())} counts them so you can read the latest or skip them.`,
      },
    };
  }
  const mutedCount = Math.max(0, mutedPeriodUnread ?? 0);
  if (!state.changed && mutedCount === 0) {
    return {
      ...state,
      attention: {
        state: "unmuted",
        muteFromSeq: null,
        ordinaryActivity: `${channelRef} is already unmuted.`,
        ...(typable ? { muteCommand: `raft channel mute ${channelRef}` } : {}),
        muteApi: `POST /internal/agent-api/channels/${channel.id}/mute`,
      },
    };
  }
  const catchUp = mutedCount > 0
    ? `The ${mutedCount} ${mutedCount === 1 ? "message" : "messages"} posted while it was muted won't be pushed to you, not even when you restart; ${formatHint(RAFT_HINTS.inboxList())} lists ${mutedCount === 1 ? "it" : "them"} until you read past ${mutedCount === 1 ? "it" : "them"}.`
      + (typable ? ` Latest: ${formatHint(RAFT_HINTS.messageRead({ target: channelRef, limit: 10 }))}. ${mutedCount === 1 ? "Skip it" : "Skip them all"}: ${formatHint(RAFT_HINTS.inboxDismiss({ target: channelRef }))}` : "")
    : "No unread messages from while it was muted.";
  return {
    ...state,
    mutedPeriodUnread: mutedCount,
    attention: {
      state: "unmuted",
      muteFromSeq: null,
      ordinaryActivity: state.changed
        ? `Future ordinary activity for ${channelRef} wakes you again. Messages from the muted period are not pushed.`
        : `${channelRef} is already unmuted. Messages from the muted period are not pushed.`,
      catchUp,
      ...(typable ? { muteCommand: `raft channel mute ${channelRef}` } : {}),
      muteApi: `POST /internal/agent-api/channels/${channel.id}/mute`,
    },
  };
}

export function buildAgentChannelLeaveAttention(channel: { name: string }) {
  const { channelRef, typable } = namedChannel(channel);
  return {
    state: "left",
    ordinaryActivity: `Ordinary channel delivery for ${channelRef} has stopped.`,
    stillArrives: [
      `If ${channelRef} is public, followed threads still notify until you unfollow them.`,
      "Personal @mentions can still notify when current visibility allows.",
    ],
    threadBoundary: "Leaving a channel does not unfollow existing thread follows. Private channel/thread content still requires current parent access.",
    ...(typable ? { manageCommand: `raft thread unfollow --target "${channelRef}:<thread-short-id>"` } : {}),
    manageApi: "POST /internal/agent-api/threads/unfollow",
  };
}

export function buildChannelMemberRemovalAttention(channel: { name: string }, target: { name: string }) {
  const { channelRef, typable } = namedChannel(channel);
  return {
    state: "removed",
    ordinaryActivity: `Ordinary channel delivery for @${target.name} in ${channelRef} has stopped.`,
    stillArrives: [
      `If ${channelRef} is public, followed threads still notify @${target.name} until they unfollow them.`,
      "Personal @mentions can still notify when current visibility allows.",
    ],
    threadBoundary: "Removing a channel member does not unfollow existing thread follows. Private channel/thread content still requires current parent access.",
    ...(typable ? { manageCommand: `raft thread unfollow --target "${channelRef}:<thread-short-id>"` } : {}),
    manageApi: "POST /internal/agent-api/threads/unfollow",
  };
}
