import type { Message } from "./messageStore";
import type { ReadVisibilityDocument } from "./autoReadActivity";
import { findMountedChatReadOwners, hasMountedChatPanel } from "./chatReadOwnerRegistry";
import type { ChatReadOwner } from "./chatReadOwnerRegistry";
import { forgetSkippedSeenRead, noteSkippedSeenRead } from "./seenReadCatchUp";
import { isAutoReadHeld } from "./autoReadHold";
import { channelOwesGapFill, rememberPendingGapMessage } from "./liveGapFill";

let companionRequestSeq = 0;
const companionChannelRequestGenerations = new Map<string, number>();

export function claimCompanionChannelRequest(channelId: string): number {
  companionRequestSeq += 1;
  companionChannelRequestGenerations.set(channelId, companionRequestSeq);
  return companionRequestSeq;
}

export function ownsCompanionChannelRequest(channelId: string, generation: number): boolean {
  return companionChannelRequestGenerations.get(channelId) === generation;
}

export function resetCompanionChannelRequests(): void {
  companionChannelRequestGenerations.clear();
}

export function findFocusedCompanionChatOwner(
  channelId: string,
  canReadDoc: (doc?: ReadVisibilityDocument) => boolean,
): ChatReadOwner | null {
  for (const owner of findMountedChatReadOwners(channelId, { companionOnly: true })) {
    if (!owner.isNearBottom()) continue;
    if (canReadDoc(owner.ownerDocument)) return owner;
  }
  return null;
}

export function resolveCompanionLiveReceive(params: {
  message: Message;
  metaHasNewer: boolean;
  metaLoadingGap: boolean;
  metaHasGap: boolean;
  companionMaxSeq: number;
  isSelfAuthored: boolean;
  queueReadSync: (channelId: string, seq: number) => void;
  readChannelLater: () => boolean;
  canAutoMarkLiveAppendReadForDocument: (doc?: ReadVisibilityDocument, surface?: "channel" | "thread") => boolean;
}): {
  handledByCompanion: boolean;
  skipBucketAppend: boolean;
  autoReadQueued: boolean;
  incrementUnread: boolean;
  hasGap: boolean;
} {
  const {
    message,
    metaHasNewer,
    metaLoadingGap,
    metaHasGap,
    companionMaxSeq,
    isSelfAuthored,
    queueReadSync,
    readChannelLater,
    canAutoMarkLiveAppendReadForDocument,
  } = params;
  const channelId = message.channelId;
  if (!hasMountedChatPanel(channelId, { companionOnly: true })) {
    return {
      handledByCompanion: false,
      skipBucketAppend: false,
      autoReadQueued: false,
      incrementUnread: !isSelfAuthored,
      hasGap: metaHasGap,
    };
  }
  if (metaHasNewer && message.seq && companionMaxSeq > 0 && message.seq > companionMaxSeq + 1) {
    return {
      handledByCompanion: true,
      skipBucketAppend: true,
      autoReadQueued: false,
      incrementUnread: !isSelfAuthored,
      hasGap: metaHasGap,
    };
  }
  const hasSeqGap = Boolean(message.seq && companionMaxSeq > 0 && message.seq > companionMaxSeq + 1);
  if (hasSeqGap && !metaHasNewer) {
    rememberPendingGapMessage(message, companionMaxSeq);
  }
  const holeUnconfirmed = channelOwesGapFill(channelId);
  const focusedOwner = !holeUnconfirmed && !metaHasNewer && message.seq
    ? findFocusedCompanionChatOwner(channelId, (doc) => canAutoMarkLiveAppendReadForDocument(doc, "channel"))
    : null;
  let autoReadQueued = false;
  if (focusedOwner && message.seq && !isAutoReadHeld(channelId)) {
    forgetSkippedSeenRead(channelId);
    queueReadSync(channelId, message.seq);
    autoReadQueued = true;
  } else if (!isAutoReadHeld(channelId) && !holeUnconfirmed && !metaHasNewer && message.seq) {
    noteSkippedSeenRead(channelId, readChannelLater);
  }
  return {
    handledByCompanion: true,
    skipBucketAppend: false,
    autoReadQueued,
    incrementUnread: !autoReadQueued && !isSelfAuthored,
    hasGap: holeUnconfirmed || (metaLoadingGap && metaHasGap),
  };
}
