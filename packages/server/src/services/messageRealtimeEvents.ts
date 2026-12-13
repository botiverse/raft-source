import { projectInlineQuoteContent } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import type { messages } from "../db/schema";
import { isSignedMediaCdnUrl } from "./mediaSignedUrlService";

type MessageRow = typeof messages.$inferSelect;

export type MessageSocketProjectionRow = Pick<MessageRow,
  | "id"
  | "seq"
  | "channelId"
  | "senderType"
  | "senderId"
  | "randomId"
  | "messageType"
  | "content"
  | "actionMetadata"
  | "threadId"
  | "taskStatus"
  | "taskNumber"
  | "taskAssigneeType"
  | "taskAssigneeId"
  | "taskClaimedAt"
  | "taskCompletedAt"
  | "createdAt"
  | "updatedAt"
> & {
  taskAssigneeName?: string | null;
};

export type MessageRealtimeTarget = {
  channelId: string;
  channelType: "channel" | "private" | "joint" | "dm" | "thread" | "task";
  serverId: string;
};

// `senderTimezone` is agent-facing only: a human's browser zone must not reach
// other humans' clients.
// `senderOrigin` too: it is set for one agent reader (lib/descriptionVisibility.ts).
// `resolvedQuotes` is viewer-scoped (services/quoteReplyService.ts): room-wide
// broadcasts reach members/guests with different history windows and must never
// carry resolved quote author/timestamp/jump metadata.
export type StorageOnlyMessageSocketKey =
  | "agentSendKey"
  | "searchText"
  | "searchVector"
  | "senderHandle"
  | "serverId"
  | "senderTimezone"
  | "senderOrigin"
  | "quoteStatuses"
  | "resolvedQuotes"
  // Worker v1: which Worker launch posted as its parent; server-side only.
  | "sentByWorkerLaunchId"
  // A system message's quoted spans (shared systemText.ts): read only to build an agent's `system_parts`.
  | "systemParts";

type MessageAudience = {
  emit(event: "message:new" | "message:updated" | "task:created" | "task:updated" | "task:deleted", payload: unknown): unknown;
};

export function messageAudience(io: Pick<SocketServer, "to">, target: MessageRealtimeTarget): MessageAudience {
  return io.to(`channel:${target.channelId}`);
}

export function projectMessageSocketPayload(
  row: MessageSocketProjectionRow,
  senderName: string,
) {
  const taskAssigneeName = row.taskAssigneeId
    ? { taskAssigneeName: row.taskAssigneeName ?? null }
    : {};

  // Socket message payloads are an allowlisted projection, not DB row spreads.
  // Keep storage/idempotency/search-only columns out of manifest v4 surfaces.
  return {
    id: row.id,
    seq: row.seq,
    channelId: row.channelId,
    senderType: row.senderType,
    senderId: row.senderId,
    randomId: row.randomId,
    messageType: row.messageType,
    content: projectInlineQuoteContent(row.content),
    actionMetadata: row.actionMetadata,
    threadId: row.threadId,
    taskStatus: row.taskStatus,
    taskNumber: row.taskNumber,
    taskAssigneeType: row.taskAssigneeType,
    taskAssigneeId: row.taskAssigneeId,
    ...taskAssigneeName,
    taskClaimedAt: row.taskClaimedAt,
    taskCompletedAt: row.taskCompletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    senderName,
  };
}

export function projectRichMessageSocketPayload<T extends Record<string, unknown>>(
  payload: T,
): Omit<T, StorageOnlyMessageSocketKey> {
  const {
    agentSendKey: _agentSendKey,
    searchText: _searchText,
    searchVector: _searchVector,
    senderHandle: _senderHandle,
    serverId: _serverId,
    senderTimezone: _senderTimezone,
    senderOrigin: _senderOrigin,
    resolvedQuotes: _resolvedQuotes,
    quoteStatuses: _quoteStatuses,
    sentByWorkerLaunchId: _sentByWorkerLaunchId,
    systemParts: _systemParts,
    ...projected
  } = payload;
  // `senderDescription` is viewer-scoped (lib/descriptionVisibility.ts): a
  // room broadcast reaches Guests and other servers' members alike, so it
  // carries none; only a reader's own response or read carries theirs.
  if (typeof projected.content === "string") Object.assign(projected, { content: projectInlineQuoteContent(projected.content) });
  // Signed `raft-media` thumbnail URLs are capability-gated (only clients
  // sending `X-Raft-Media-Capabilities: signed_thumbnails_v1` refresh them on
  // 403 expiry). Room broadcasts reach every connected client including old
  // mobile (`<= 1.36.0`), so scrub signed thumbnail URLs to `null` here while
  // preserving legacy public `CDN_BASE_URL` thumbnails; capable clients fetch
  // fresh signed URLs via `POST /api/attachments/urls`.
  if (Array.isArray(projected.attachments)) {
    let scrubbed = false;
    const nextAttachments = projected.attachments.map((attachment) => {
      if (!attachment || typeof attachment !== "object") return attachment;
      const item = attachment as Record<string, unknown>;
      const scrubThumb = typeof item.thumbnailUrl === "string" && isSignedMediaCdnUrl(item.thumbnailUrl);
      const scrubRaster = typeof item.rasterPreviewUrl === "string" && isSignedMediaCdnUrl(item.rasterPreviewUrl);
      if (!scrubThumb && !scrubRaster) return attachment;
      scrubbed = true;
      return {
        ...item,
        ...(scrubThumb ? { thumbnailUrl: null, hasThumbnail: true } : {}),
        ...(scrubRaster ? { rasterPreviewUrl: null, hasThumbnail: true } : {}),
      };
    });
    if (scrubbed) Object.assign(projected, { attachments: nextAttachments });
  }
  if ("senderDescription" in projected) return { ...projected, senderDescription: null };
  return projected;
}
