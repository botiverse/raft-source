/**
 * One Feishu send request and the record of it kept on the attempt row
 * (design "飞书 bridge MVP" 5.3-5.4; F5a, #botiverse-raft-IM-bridge:#73).
 * Pure.
 *
 * A request is rendered from the frozen snapshot (5.2) with the members that
 * may be real mentions now, in one of three shapes:
 * - `create`: `POST /open-apis/im/v1/messages?receive_id_type=chat_id`, to the group;
 * - `reply_in_thread`: `POST /open-apis/im/v1/messages/:root/reply` with
 *   `reply_in_thread: true` (a Raft thread reply);
 * - `reply`: the same without a thread (fallback after 230071, 5.4).
 * A Raft thread reply whose root Feishu reports withdrawn or gone (230011 /
 * 230019) falls back to `create` with the notice line `↪ 原线程已不可用` first.
 * Each fallback uses a new uuid (`<delivery id>:r1`, `:t1`).
 *
 * The record (`external_delivery_attempts.provider_request`) is metadata only,
 * written field by field from an explicit list (Bohan, #raft-architecture:#44;
 * Tenny): endpoint, shape, target id, uuid, msg_type, `reply_in_thread`, the
 * content's sha256, the open_ids written as `<at>`, whether it was truncated,
 * the renderer version and when the shape was first recorded. Never the
 * content, a token, a header or a secret: a reconciliation rebuilds the exact
 * content from the frozen snapshot and these open_ids, and compares the digest.
 *
 * ② (#botiverse-raft-IM-bridge:#81): a delivery with files also records one
 * entry per frozen file (FeishuRecordedAttachment: how it is sent, Feishu's
 * key, its uuid, why it is not sent, the message id once known). The body's
 * notice line counts the files not sent, so a resend rebuilds the same body
 * from the same entries.
 */
import { createHash } from "node:crypto";

import { validFeishuOpaqueId } from "./feishuBridgeOpenApi";
import type { FeishuBridgeRenderSnapshot } from "./feishuBridgeFrozenSnapshot";
import { parseFeishuRecordedAttachments, type FeishuRecordedAttachment } from "./feishuBridgeOutboundAttachments";
import { renderFeishuOutboundMessage } from "./feishuBridgeOutboundRender";
import type { FeishuSendFallback, FeishuSendShape } from "./feishuBridgeSendOutcome";

/**
 * What rendered the content: a change to the renderer that changes bytes must bump this. A resend renders with the
 * version its record names, so each version a record may still name stays renderable and readable here.
 * - v1: the author as a bold `**name**：` first line of the post's md body.
 * - v2: the author as the post's title (#botiverse-raft-IM-bridge, yezizp); the text fallback is unchanged.
 * Reader first: every worker that can claim a Feishu delivery reads and rebuilds both before any writes v2, so a
 * worker of the previous release never claims a record it cannot read (peng, #18737). New requests are v2.
 */
export const FEISHU_OUTBOUND_RENDERER_VERSIONS = ["feishu-outbound-render.v1", "feishu-outbound-render.v2"] as const;
export type FeishuOutboundRendererVersion = (typeof FEISHU_OUTBOUND_RENDERER_VERSIONS)[number];
/** The version new requests are rendered with. */
export const FEISHU_OUTBOUND_RENDERER_VERSION: FeishuOutboundRendererVersion = "feishu-outbound-render.v2";
export const FEISHU_PROVIDER_REQUEST_SCHEMA = "feishu-provider-request.v1" as const;
/** 5.4: the first line of a thread reply sent to the group because its root is gone. */
export const FEISHU_THREAD_GONE_NOTICE = "↪ 原线程已不可用";

export interface FeishuSendRequest {
  shape: FeishuSendShape;
  /** The chat_id (`create`) or the root message_id (`reply*`). */
  target: string;
  uuid: string;
  msgType: "post" | "text";
  /** The `content` field: a JSON string. Never stored. */
  content: string;
  mentionedOpenIds: string[];
  truncated: boolean;
  /** The fallback this shape is (none for the first shape). */
  fallback: FeishuSendFallback | null;
  renderer: FeishuOutboundRendererVersion;
}

/** One shape as recorded: the allowlisted fields of a request, plus when it was first recorded. */
export interface FeishuRecordedShape {
  endpoint: "create" | "reply";
  shape: FeishuSendShape;
  target: string;
  uuid: string;
  msgType: "post" | "text";
  replyInThread: boolean | null;
  contentSha256: string;
  mentionedOpenIds: string[];
  truncated: boolean;
  fallback: FeishuSendFallback | null;
  renderer: FeishuOutboundRendererVersion;
  /** First recorded (the earliest it can have been sent): 5.6 counts 50 minutes from here. */
  recordedAt: string;
}

export interface FeishuProviderRequestRecord {
  schema: typeof FEISHU_PROVIDER_REQUEST_SCHEMA;
  /** Every shape this attempt may have sent, in order; the last one is the one that counts. */
  shapes: FeishuRecordedShape[];
  /** ②: one entry per frozen file, in order; absent for a message without frozen files. */
  attachments?: FeishuRecordedAttachment[];
  /**
   * ②: the body Feishu created, once known while files are still to go (peng #17986): the delivery stays open until
   * every file is done, and a later attempt sends only the files (never the body again). Only with `attachments`.
   */
  body?: FeishuRecordedBody;
  /**
   * ②: set only on the attempt whose preparation really called Feishu's upload (not a resend or a file follow-up
   * that reuses keys): the last upload's result as far as the scope goes, and when. The owner's missing-scope note
   * reads the latest of these (peng #17986).
   */
  upload?: FeishuRecordedUpload;
}

export interface FeishuRecordedUpload {
  result: "ok" | "scope_missing";
  at: string;
}

export interface FeishuRecordedBody {
  messageId: string;
  threadId: string | null;
}

/** How many frozen files a record sends as their own messages (the body's notice line counts the rest). */
export function feishuSentAttachmentCount(record: Pick<FeishuProviderRequestRecord, "attachments"> | null | undefined): number {
  return (record?.attachments ?? []).filter((entry) => entry.unsyncedReason === null).length;
}

export function feishuContentSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** The request's uuid: the delivery id, or with the fallback's suffix (at most 39 characters; Feishu allows 50). */
export function feishuSendUuid(deliveryId: string, fallback: FeishuSendFallback | null): string {
  return fallback === null ? deliveryId : `${deliveryId}:${fallback === "reply_without_thread" ? "r1" : "t1"}`;
}

/** The HTTP path of a request. Ids are checked by the caller (validFeishuOpaqueId). */
export function feishuSendPath(request: Pick<FeishuSendRequest, "shape" | "target">): string {
  return request.shape === "create"
    ? "/open-apis/im/v1/messages?receive_id_type=chat_id"
    : `/open-apis/im/v1/messages/${encodeURIComponent(request.target)}/reply`;
}

/** The JSON body of a request (5.4). */
export function feishuSendBody(request: FeishuSendRequest): Record<string, unknown> {
  return request.shape === "create"
    ? { receive_id: request.target, msg_type: request.msgType, content: request.content, uuid: request.uuid }
    : { msg_type: request.msgType, content: request.content, reply_in_thread: request.shape === "reply_in_thread", uuid: request.uuid };
}

/**
 * Render one request from the frozen snapshot. `mentionableOpenIds`: the
 * frozen members that may be real `<at>` now (addressable in this pair and
 * generation); every other mention is literal text.
 */
export function renderFeishuSendRequest(input: {
  snapshot: FeishuBridgeRenderSnapshot;
  deliveryId: string;
  mentionableOpenIds: ReadonlySet<string>;
  /** `create`: the chat_id; `reply*`: the Feishu root's message_id. */
  shape: FeishuSendShape;
  target: string;
  fallback: FeishuSendFallback | null;
  /** ②: the frozen files sent as their own messages (feishuSentAttachmentCount); the notice line counts the rest. */
  sentAttachmentCount?: number;
  /** The renderer to use: a resend passes its record's; default the current one. */
  renderer?: FeishuOutboundRendererVersion;
}): FeishuSendRequest {
  const renderer = input.renderer ?? FEISHU_OUTBOUND_RENDERER_VERSION;
  const { snapshot } = input;
  const unsynced = Math.max(0, snapshot.unsyncedAttachmentCount - (input.sentAttachmentCount ?? 0));
  const notice = input.fallback === "top_level" ? `${FEISHU_THREAD_GONE_NOTICE}\n\n` : "";
  const rendered = renderFeishuOutboundMessage({
    authorName: snapshot.authorName,
    authorIsAgent: snapshot.senderType === "agent",
    text: notice + snapshot.sanitizedText,
    mentions: snapshot.feishuMentions.map((mention) => ({
      ...mention,
      start: mention.start + notice.length,
      end: mention.end + notice.length,
    })),
    addressableOpenIds: input.mentionableOpenIds,
    unsyncedAttachmentCount: unsynced,
    sourcePermalink: snapshot.sourcePermalink,
    postAuthor: renderer === "feishu-outbound-render.v1" ? "prefix" : "title",
  });
  return {
    shape: input.shape,
    target: input.target,
    uuid: feishuSendUuid(input.deliveryId, input.fallback),
    msgType: rendered.msgType,
    content: rendered.content,
    mentionedOpenIds: [...rendered.mentionedOpenIds],
    truncated: rendered.truncated,
    fallback: input.fallback,
    renderer,
  };
}

/** The record of one request: the allowlisted fields only, whatever else the request object carries. */
export function feishuRecordedShape(request: FeishuSendRequest, recordedAt: Date): FeishuRecordedShape {
  return {
    endpoint: request.shape === "create" ? "create" : "reply",
    shape: request.shape,
    target: request.target,
    uuid: request.uuid,
    msgType: request.msgType,
    replyInThread: request.shape === "create" ? null : request.shape === "reply_in_thread",
    contentSha256: feishuContentSha256(request.content),
    mentionedOpenIds: [...new Set(request.mentionedOpenIds)].sort(),
    truncated: request.truncated,
    fallback: request.fallback,
    renderer: request.renderer,
    recordedAt: recordedAt.toISOString(),
  };
}

const SHAPES = new Set<FeishuSendShape>(["create", "reply_in_thread", "reply"]);
const FALLBACKS = new Set<FeishuSendFallback>(["reply_without_thread", "top_level"]);
const SHAPE_KEYS = [
  "endpoint", "shape", "target", "uuid", "msgType", "replyInThread", "contentSha256", "mentionedOpenIds",
  "truncated", "fallback", "renderer", "recordedAt",
] as const;

/** A stored record read back, or null if it is not exactly one (a resend then refuses). */
export function parseFeishuProviderRequestRecord(value: unknown): FeishuProviderRequestRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schema !== FEISHU_PROVIDER_REQUEST_SCHEMA || !Array.isArray(record.shapes) || record.shapes.length === 0) return null;
  const keys = Object.keys(record);
  if (!keys.every((key) => ["schema", "shapes", "attachments", "body", "upload"].includes(key))) return null;
  if (Object.hasOwn(record, "upload")) {
    const upload = record.upload as Record<string, unknown> | null;
    if (!Object.hasOwn(record, "attachments") || !upload || typeof upload !== "object" || Array.isArray(upload)) return null;
    if (Object.keys(upload).length !== 2 || (upload.result !== "ok" && upload.result !== "scope_missing")) return null;
    if (typeof upload.at !== "string" || upload.at.length > 40 || Number.isNaN(Date.parse(upload.at))) return null;
  }
  if (Object.hasOwn(record, "attachments") && !parseFeishuRecordedAttachments(record.attachments)) return null;
  if (Object.hasOwn(record, "body")) {
    const body = record.body as Record<string, unknown> | null;
    if (!Object.hasOwn(record, "attachments") || !body || typeof body !== "object" || Array.isArray(body)) return null;
    if (Object.keys(body).length !== 2 || !validFeishuOpaqueId(body.messageId)) return null;
    if (body.threadId !== null && !validFeishuOpaqueId(body.threadId)) return null;
  }
  for (const entry of record.shapes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const shape = entry as Record<string, unknown>;
    if (Object.keys(shape).length !== SHAPE_KEYS.length || !SHAPE_KEYS.every((key) => Object.hasOwn(shape, key))) return null;
    if (!SHAPES.has(shape.shape as FeishuSendShape) || shape.endpoint !== (shape.shape === "create" ? "create" : "reply")) return null;
    if (!validFeishuOpaqueId(shape.target) || typeof shape.uuid !== "string" || shape.uuid.length === 0 || shape.uuid.length > 50) return null;
    if (shape.msgType !== "post" && shape.msgType !== "text") return null;
    if (shape.replyInThread !== (shape.shape === "create" ? null : shape.shape === "reply_in_thread")) return null;
    if (typeof shape.contentSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(shape.contentSha256)) return null;
    if (!Array.isArray(shape.mentionedOpenIds) || !shape.mentionedOpenIds.every((id) => validFeishuOpaqueId(id))) return null;
    if (typeof shape.truncated !== "boolean" || !(FEISHU_OUTBOUND_RENDERER_VERSIONS as readonly unknown[]).includes(shape.renderer)) return null;
    if (shape.fallback !== null && !FALLBACKS.has(shape.fallback as FeishuSendFallback)) return null;
    if (typeof shape.recordedAt !== "string" || !Number.isFinite(Date.parse(shape.recordedAt))) return null;
  }
  return record as unknown as FeishuProviderRequestRecord;
}
