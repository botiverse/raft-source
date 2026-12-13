/**
 * ② Raft → 飞书 files and images (#botiverse-raft-IM-bridge:#81; gap list ②). Pure.
 *
 * Feishu has no "message with files": each file is its own message. A Raft message with files becomes its body
 * message (as before, with the notice line only for the files that are not sent) and then one `image` or `file`
 * message per sent file, in order, to the same place as the body (the group, or the body's thread).
 *
 * - Which file goes how (planFeishuAttachment): an image Feishu can show (JPEG, PNG, WEBP, GIF, BMP, TIFF, ICO, HEIC)
 *   up to 10 MB is an `image`; any other file up to 30 MB (an image over 10 MB too) is a `file` with Feishu's
 *   file_type; an empty file or one over 30 MB stays in the notice line. Feishu's limits:
 *   https://open.feishu.cn/document/server-docs/im-v1/image/create and .../im-v1/file/create
 * - Uploads come first (private: nothing shows in the chat until a message names the key), so the body knows
 *   which files are not sent before it is sent. An upload Feishu refuses for this file stays in the notice line;
 *   an upload refused for a missing `im:resource` scope does too, and the owner sees "missing scope"; so does a
 *   file storage or Feishu still could not take 5 minutes after the first try.
 * - Each file message has its own uuid, `<delivery id>:a<position>` (Feishu de-duplicates a uuid for 1 h), so a
 *   resend of the delivery resends each file message as itself.
 * - What is recorded per file on the attempt row (FeishuRecordedAttachment) is metadata only: the Raft attachment
 *   id, the position, the message type, Feishu's key, the uuid, why it is not sent, and the message id Feishu
 *   answered. Never a filename, bytes or a digest of them.
 */
import { validFeishuOpaqueId, type FeishuUploadFileType } from "./feishuBridgeOpenApi";

/** `POST im/v1/images`: at most 10 MB. */
export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** `POST im/v1/files`: at most 30 MB, never empty. */
export const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;
/** Files sent per Raft message at most; the rest stay in the notice line (bounds one delivery's work). */
export const FEISHU_ATTACHMENTS_PER_MESSAGE = 10;

/** The image formats `POST im/v1/images` takes, by MIME type. */
const FEISHU_IMAGE_MIME_TYPES = new Set([
  "image/jpeg", "image/jpg", "image/pjpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/x-ms-bmp",
  "image/tiff", "image/x-icon", "image/vnd.microsoft.icon", "image/heic",
]);

/** A file frozen at enqueue (the shared shape of a frozen attachment: Slack's v5 fields). */
export interface FeishuBridgeFrozenAttachment {
  sourceAttachmentId: string;
  objectId: string;
  originServerId: string;
  storageKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** sha256 hex of the stored bytes when Raft has it; checked again on read. */
  contentDigest: string | null;
  messagePosition: number;
}

/** Why a frozen file is not sent (it stays in the notice line). */
export type FeishuAttachmentUnsyncedReason =
  | "too_large"
  | "empty"
  | "over_file_limit"
  /** The app lacks `im:resource` (99991672): the owner adds it in the developer console. */
  | "scope_missing"
  /** Feishu refused this file's upload for good (`feishu_<code>`). */
  | `upload_refused:${string}`
  /** The stored bytes were not the frozen ones (size or digest). */
  | "source_mismatch"
  /** Removed from its message (or its stored object retired) after it was queued: never uploaded. */
  | "source_removed"
  /** Storage or Feishu still failed (no answer, rate limit) 5 minutes after the first try: the body went without it. */
  | "upload_unavailable";

export type FeishuAttachmentPlan =
  | { kind: "image" }
  | { kind: "file"; fileType: FeishuUploadFileType }
  | { kind: "unsynced"; reason: FeishuAttachmentUnsyncedReason };

/** How one frozen file goes to Feishu, from its size and type alone (before any upload). */
export function planFeishuAttachment(file: Pick<FeishuBridgeFrozenAttachment, "filename" | "mimeType" | "sizeBytes">, index: number): FeishuAttachmentPlan {
  if (index >= FEISHU_ATTACHMENTS_PER_MESSAGE) return { kind: "unsynced", reason: "over_file_limit" };
  if (file.sizeBytes <= 0) return { kind: "unsynced", reason: "empty" };
  if (file.sizeBytes > FEISHU_FILE_MAX_BYTES) return { kind: "unsynced", reason: "too_large" };
  const mime = file.mimeType.trim().toLowerCase().split(";")[0]!.trim();
  if (FEISHU_IMAGE_MIME_TYPES.has(mime) && file.sizeBytes <= FEISHU_IMAGE_MAX_BYTES) return { kind: "image" };
  return { kind: "file", fileType: feishuFileType(file.filename, mime) };
}

/** Feishu's file_type: its named kinds by extension or MIME type, everything else `stream`. */
export function feishuFileType(filename: string, mimeType: string): FeishuUploadFileType {
  const extension = /\.([A-Za-z0-9]{1,8})$/u.exec(filename.trim())?.[1]?.toLowerCase() ?? "";
  const mime = mimeType.trim().toLowerCase();
  if (extension === "pdf" || mime === "application/pdf") return "pdf";
  if (["doc", "docx"].includes(extension) || mime === "application/msword"
    || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "doc";
  if (["xls", "xlsx"].includes(extension) || mime === "application/vnd.ms-excel"
    || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xls";
  if (["ppt", "pptx"].includes(extension) || mime === "application/vnd.ms-powerpoint"
    || mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return "ppt";
  if (extension === "mp4" || mime === "video/mp4") return "mp4";
  if (extension === "opus" || mime === "audio/opus") return "opus";
  return "stream";
}

/** Feishu's file_name, at most this many UTF-16 units (Feishu shows it as the file's title). */
const FEISHU_FILE_NAME_MAX = 200;

/**
 * The name Feishu shows for an uploaded file: the Raft filename without any directory part, control or
 * bidirectional-override characters, or characters a multipart header would carry badly (`"`, `\`), trimmed and
 * bounded (the extension kept). Never empty: `file` with the extension, or `file`.
 */
export function feishuUploadFileName(filename: string): string {
  const base = filename.split(/[/\\]/u).pop() ?? "";
  let cleaned = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069"\\]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const extension = /\.[A-Za-z0-9]{1,8}$/u.exec(cleaned)?.[0] ?? "";
  // No hidden-file name: leading dots go; a name that was only an extension becomes `file.<ext>`.
  cleaned = cleaned.replace(/^\.+/u, "").trim();
  if (!cleaned || cleaned === extension.slice(1)) cleaned = `file${extension}`;
  if (cleaned.length > FEISHU_FILE_NAME_MAX) {
    const stem = Array.from(cleaned.slice(0, cleaned.length - extension.length));
    // Cut by code point so a surrogate pair is never split.
    let kept = "";
    for (const char of stem) {
      if (kept.length + char.length > FEISHU_FILE_NAME_MAX - extension.length) break;
      kept += char;
    }
    cleaned = `${kept}${extension}`;
  }
  return cleaned;
}

/** A file message's uuid: `<delivery id>:a<position>` (at most 41 characters; Feishu allows 50). */
export function feishuAttachmentUuid(deliveryId: string, position: number): string {
  return `${deliveryId}:a${position}`;
}

/** One frozen file as recorded on the attempt row. */
export interface FeishuRecordedAttachment {
  sourceAttachmentId: string;
  position: number;
  /** The message type it is sent as; null when it is not sent. */
  msgType: "image" | "file" | null;
  /** Feishu's image_key / file_key from the upload; null when it is not sent. */
  key: string | null;
  /** The file message's uuid; null when it is not sent. */
  uuid: string | null;
  /** Why it is not sent (it is counted in the body's notice line); null when it is sent. */
  unsyncedReason: FeishuAttachmentUnsyncedReason | null;
  /** The file message Feishu created (once known): what a later recall removes. */
  messageId: string | null;
  /** The last send's reason code when it did not create the message (kept for support); null otherwise. */
  sendFailure: string | null;
}

const RECORDED_KEYS = ["sourceAttachmentId", "position", "msgType", "key", "uuid", "unsyncedReason", "messageId", "sendFailure"] as const;

function validUnsyncedReason(value: unknown): value is FeishuAttachmentUnsyncedReason {
  return typeof value === "string" && (
    ["too_large", "empty", "over_file_limit", "scope_missing", "source_mismatch", "source_removed", "upload_unavailable"].includes(value)
    || /^upload_refused:[a-z0-9_]{1,60}$/u.test(value)
  );
}

/** Recorded files read back, or null if any entry is not exactly one. */
export function parseFeishuRecordedAttachments(value: unknown): FeishuRecordedAttachment[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    if (Object.keys(row).length !== RECORDED_KEYS.length || !RECORDED_KEYS.every((key) => Object.hasOwn(row, key))) return null;
    if (typeof row.sourceAttachmentId !== "string" || !/^[0-9a-f-]{36}$/u.test(row.sourceAttachmentId) || seen.has(row.sourceAttachmentId)) return null;
    seen.add(row.sourceAttachmentId);
    if (row.position !== index) return null;
    const sent = row.unsyncedReason === null;
    if (sent) {
      if (row.msgType !== "image" && row.msgType !== "file") return null;
      if (!validFeishuOpaqueId(row.key, 320) || typeof row.uuid !== "string" || row.uuid.length === 0 || row.uuid.length > 50) return null;
      if (row.messageId !== null && !validFeishuOpaqueId(row.messageId)) return null;
    } else {
      if (!validUnsyncedReason(row.unsyncedReason)) return null;
      if (row.msgType !== null || row.key !== null || row.uuid !== null || row.messageId !== null) return null;
    }
    if (row.sendFailure !== null && (typeof row.sendFailure !== "string" || row.sendFailure.length === 0 || row.sendFailure.length > 160)) return null;
  }
  return value as FeishuRecordedAttachment[];
}

/**
 * A file message whose outcome Feishu left unknown (it may exist): `unknown:<ms>:<code>`, resent with the same uuid
 * only as a body would be (the auto-reconcile flag, within 50 minutes of `<ms>`, once); `unknown_again:<ms>:<code>`
 * once that resend reached Feishu without bringing the message back (for a person). `<ms>` is this file uuid's first
 * possible send (peng #17986), kept as it was through a resend. Any other `sendFailure` is final.
 */
export const FEISHU_FILE_UNKNOWN = "unknown:";
export const FEISHU_FILE_UNKNOWN_AGAIN = "unknown_again:";

export function feishuFileUnknownMarker(again: boolean, firstSendMs: number, reasonCode: string): string {
  return `${again ? FEISHU_FILE_UNKNOWN_AGAIN : FEISHU_FILE_UNKNOWN}${Math.max(0, Math.floor(firstSendMs))}:${reasonCode}`.slice(0, 160);
}

/** The first possible send of a file whose outcome is unknown, from its marker; null if it carries none. */
export function feishuFileUnknownSince(sendFailure: string | null): number | null {
  const match = sendFailure ? /^unknown(?:_again)?:(\d{1,15}):/u.exec(sendFailure) : null;
  return match ? Number(match[1]) : null;
}
/**
 * A file message that never went in its follow-up budget (30 minutes after the body, or 6 follow-up attempts):
 * `gave_up:<last code>`, final; the delivery is accepted as its body and the pair's queue moves on (Tenny #17986).
 * Managers see it (feishuBridgeOutboundNotes).
 */
export const FEISHU_FILE_GAVE_UP = "gave_up:";

/** A sent file whose message is still to go (never tried, or its outcome unknown). */
export function feishuAttachmentPending(entry: FeishuRecordedAttachment): boolean {
  return entry.unsyncedReason === null && entry.messageId === null
    && (entry.sendFailure === null || entry.sendFailure.startsWith(FEISHU_FILE_UNKNOWN) || entry.sendFailure.startsWith(FEISHU_FILE_UNKNOWN_AGAIN));
}

/** The `content` of a file message (`msg_type` image / file). */
export function feishuAttachmentContent(entry: Pick<FeishuRecordedAttachment, "msgType" | "key">): string {
  return entry.msgType === "image" ? JSON.stringify({ image_key: entry.key }) : JSON.stringify({ file_key: entry.key });
}
