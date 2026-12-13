/**
 * ② inbound (#botiverse-raft-IM-bridge:#81): images and files sent in a paired Feishu group become Raft attachments.
 * The Feishu row of the provider-neutral inbound attachment kernel (externalInboundAttachmentWorkerService.ts),
 * the counterpart of slackInboundAttachmentAdapter.ts.
 *
 * What is brought in (feishuInboundAttachmentRefs): an `image` message's image, a `file` message's file, a `media`
 * (video) message's file (its cover image is ignored), an `audio` message's file, and the `img` nodes of a `post` in
 * the locale Raft keeps; at most 10 per message, in order. A sticker is never downloaded.
 *
 * The provider file id is `<message_id>:<image|file>:<key>` (≤ 320 characters), parsed strictly
 * (parseFeishuInboundProviderFileId): three plain opaque ids, never a dot segment or a separator.
 *
 * Security conditions (Tenny, #81):
 * - Only resources of messages Raft received by event. Before any request the source resolver finds the inbound
 *   event Raft stored for this exact pair (registration, install, tenant, chat, binding and its epochs) under the
 *   provider message id, still waiting to commit, opens its sealed normalized body, and requires this key in the
 *   files that body listed (providerFileIds and the body's attachmentKeys). Anything else is refused with no request.
 * - The only call is `GET im/v1/messages/:message_id/resources/:file_key?type=image|file` (FeishuOpenApi
 *   downloadMessageResource): no message list, no read by id.
 * - Size: at most 100 MB (Feishu's cap) and the recipient plan's limit; the stream is counted and stopped past
 *   the bound. The content type must pass the kernel's safe-type rule. The filename is the event's file_name
 *   (file, video) with any directory part, control and bidi characters removed; an image or a voice message has
 *   no name: `image.<ext>` / `audio.<ext>` from the content type.
 * - Feishu has no file-metadata call. Inspect is deterministic between the kernel's metadata and download phases:
 *   filename, sender and time come from the stored event; size and type from the download answer's
 *   Content-Length and Content-Type (the body is then dropped unread). An answer without Content-Length is
 *   counted to its end, bounded by the 100 MB cap (aborted past it), and the count is the size; the download
 *   phase must see the same size and type again, and its stream must be exactly that size.
 * - Errors: token codes (99991661/3/5/71) drop the token and retry once with a fresh one, then transient; 429 or
 *   99991400 rate-limited (after Feishu's reset); 99991672 the read scope is missing (`feishu_scope_missing`, for
 *   this message: added later, later messages come in); 234009 the group is external
 *   (`provider_conversation_external`, for this message, as the member sync names it); any other 4xx refused for
 *   good; 5xx and transport failures transient.
 * - A file is not retried forever: the message waits for it, and every later message of its group waits behind it.
 *   Once 30 minutes have passed since its job's first attempt (FEISHU_ATTACHMENT_RETRY_WINDOW_MS; a paused bridge's
 *   claims do not count) and it has been tried at least FEISHU_ATTACHMENT_MIN_ATTEMPTS times, a failure that would be
 *   retried ends the file instead (`provider_attachment_retry_exhausted`), so the message commits, marked
 *   unavailable. A job that waited in a busy queue still gets its tries.
 */
import { createHash } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { Database, DatabaseExecutor } from "../db/index";
import { externalActorProjections, externalInboundEvents } from "../db/schema";
import {
  type ExternalAttachmentAuthority,
  type ExternalAttachmentProviderFailure,
  type ExternalInboundAttachmentProviderAdapter,
  validateExternalAttachmentCapabilityManifest,
} from "./externalAttachmentProviderAdapter";
import {
  type ExternalInboundAttachmentWorkerDependencies,
  safeExternalInboundMimeType,
} from "./externalInboundAttachmentWorkerService";
import {
  type FeishuInboundAttachmentRef,
  type FeishuInboundProviderFileReference,
  FEISHU_MAX_INBOUND_ATTACHMENTS,
  feishuInboundAttachmentRefs,
  parseFeishuInboundProviderFileId,
} from "./feishuBridgeInboundRender";
import {
  FEISHU_RESOURCE_MAX_BYTES,
  type FeishuOpenApi,
  type FeishuResourceDownload,
} from "./feishuBridgeOpenApi";
import { type FeishuBridgeSecretCipher, feishuInboundPayloadAadOf } from "./feishuBridgeSecretCipher";
import type { FeishuTenantTokenAcquireResult, FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { parseFeishuNormalizedBody } from "./feishuInboundRenderer";
import { feishuInboundPairState } from "./feishuInboundSharedEvents";
import type { StorageBackend } from "./storageService";

/** 234009 on a resource download: the group is external (cross-tenant); the bridge pairs only internal groups. */
export const FEISHU_RESOURCE_CHAT_EXTERNAL_CODE = 234009;
const FEISHU_NORMALIZED_SCHEMA_WITH_FILES = "external-inbound-normalized-event.feishu.v2";
const FILENAME_MAX_CHARS = 200;
/**
 * A rate limit's wait is Feishu's reset, in full: the file is never asked for again before it (peng #18045). Bounded
 * only as a sanity limit; classifyFailure ends a file whose wait would hold its group past the retry window.
 */
const RATE_LIMIT_WAIT_MAX_MS = 24 * 60 * 60_000;
/**
 * How long a file is retried after its message was handed off. Well under the shared event's 24 h body expiry: the
 * group's later messages wait behind this one, and an expired body would lose the message instead of marking it.
 */
export const FEISHU_ATTACHMENT_RETRY_WINDOW_MS = 30 * 60_000;
/** Tries a file always gets before the window can end it (a job first worked on late, or behind a busy queue). */
export const FEISHU_ATTACHMENT_MIN_ATTEMPTS = 3;
/** Sizes counted from answers without Content-Length kept in memory, so the next phase does not count again. */
const COUNTED_SIZES_MAX = 256;

/** What the stored inbound event says about one of its files. */
export type FeishuInboundFileSource = Readonly<{
  ref: FeishuInboundAttachmentRef;
  senderOpenId: string;
  createdAt: Date;
}>;

export interface FeishuInboundAttachmentDependencies {
  api: Pick<FeishuOpenApi, "downloadMessageResource">;
  tokens: Pick<FeishuTenantTokenCache, "acquire" | "invalidate">;
  /**
   * The file as the inbound event Raft stored for this pair listed it; null when there is no such event (another
   * pair's, a message never received by event, one already committed) or it did not list this key.
   */
  resolveSource(input: {
    authority: ExternalAttachmentAuthority;
    reference: FeishuInboundProviderFileReference;
    providerFileId: string;
    signal: AbortSignal;
  }): Promise<FeishuInboundFileSource | null>;
  /** Feishu refused the App Secret while getting a token: mark the install (as outbound does). */
  onCredentialsInvalid?(input: {
    authority: ExternalAttachmentAuthority;
    result: Extract<FeishuTenantTokenAcquireResult, { kind: "credentials_invalid" }>;
  }): Promise<void>;
}

type FeishuDownloadHandle = Readonly<{
  providerFileId: string;
  reference: FeishuInboundProviderFileReference;
  declaredSizeBytes: number;
  mimeType: string;
  authorityFingerprint: string;
}>;

export class FeishuInboundAttachmentError extends Error {
  constructor(readonly failure: ExternalAttachmentProviderFailure) {
    super(failure.reason);
    this.name = "FeishuInboundAttachmentError";
  }
}

function fail(
  klass: ExternalAttachmentProviderFailure["class"],
  reason: string,
  scope: ExternalAttachmentProviderFailure["scope"] = "asset_global",
  retryAfterMs: number | null = null,
): never {
  throw new FeishuInboundAttachmentError({ class: klass, reason, retryAfterMs, scope });
}

function authorityFingerprint(authority: ExternalAttachmentAuthority): string {
  return [
    authority.provider,
    authority.appRegistrationId,
    authority.installId,
    authority.workspaceId,
    authority.providerAuthorityId,
    authority.providerConversationId,
    authority.connectionEpoch,
    authority.bindingId,
    authority.bindingEpoch,
  ].join("\0");
}

/** `type/subtype`, lower case, without parameters; octet-stream when Feishu sent none; null when unreadable. */
export function feishuResourceMimeType(raw: string | null): string | null {
  if (raw === null || raw.trim() === "") return "application/octet-stream";
  const mime = raw.split(";", 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u.test(mime) ? mime : null;
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/heic": "heic",
  "image/heif": "heif",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

/** The name a file is stored under: never a directory part, a control or bidi character, or an empty name. */
export function feishuInboundFilename(ref: Pick<FeishuInboundAttachmentRef, "kind" | "fileName">, mimeType: string): string {
  const extension = EXTENSIONS[mimeType] ?? (ref.kind === "audio" ? "opus" : ref.kind === "media" ? "mp4" : "bin");
  const fallback = ref.kind === "image" || ref.kind === "post_img" ? `image.${extension}`
    : ref.kind === "audio" ? `audio.${extension}`
    : ref.kind === "media" ? `video.${extension}`
    : `file.${extension}`;
  if (ref.kind !== "file" && ref.kind !== "media") return fallback;
  const base = (ref.fileName ?? "").split(/[/\\]/u).pop() ?? "";
  const cleaned = base
    // Control and format characters (bidi overrides, isolates, marks, zero-width and soft hyphens, tag characters)
    // and line or paragraph separators: nothing that reorders, hides or breaks the name.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim()
    .replace(/^\.+/u, "")
    .trim();
  if (!cleaned) return fallback;
  const characters = Array.from(cleaned);
  if (characters.length <= FILENAME_MAX_CHARS) return cleaned;
  // Too long: keep the end's extension (when it has a short one).
  const dot = cleaned.lastIndexOf(".");
  const suffix = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
  return Array.from(cleaned.slice(0, cleaned.length - suffix.length)).slice(0, FILENAME_MAX_CHARS - suffix.length).join("") + suffix;
}

function rateLimitWaitMs(reset: string | null): number | null {
  if (reset === null || !/^\d{1,6}$/u.test(reset.trim())) return null;
  return Math.min(Number(reset.trim()) * 1_000, RATE_LIMIT_WAIT_MAX_MS);
}

/** A failed download's answer as the kernel's failure. */
function downloadFailure(result: Exclude<FeishuResourceDownload, { ok: true }>): never {
  switch (result.kind) {
    case "rate_limited":
      return fail("rate_limited", "feishu_rate_limited", "occurrence_local", rateLimitWaitMs(result.rateLimitReset));
    case "token_invalid":
      return fail("transient", "feishu_token_invalid", "occurrence_local");
    case "unavailable":
      return fail("transient", "feishu_resource_unavailable", "occurrence_local");
    case "scope_missing":
      // The read scope is missing: this message's files stay unsynced (the message still comes in, marked); once the
      // owner adds it, later messages' files come in.
      return fail("deterministic", "feishu_scope_missing", "occurrence_local");
    case "refused":
      if (result.code === FEISHU_RESOURCE_CHAT_EXTERNAL_CODE) {
        return fail("deterministic", "provider_conversation_external", "occurrence_local");
      }
      return fail("deterministic", result.code === null ? "feishu_resource_refused" : `feishu_resource_refused:feishu_${result.code}`);
  }
}

async function countBody(body: AsyncIterable<Uint8Array>, bound: number, signal: AbortSignal, planBytes?: number): Promise<number> {
  let total = 0;
  for await (const chunk of body) {
    if (signal.aborted) fail("transient", "provider_attachment_aborted", "occurrence_local");
    total += chunk.byteLength;
    // Leaving the loop closes the stream (the reader is cancelled).
    if (total > bound) fail("deterministic", "provider_file_size_exceeds_limit");
    // Past the recipient plan's limit: stop reading; the kernel's own refusal for that limit.
    if (planBytes !== undefined && total > planBytes) throw new Error("recipient_plan_file_limit_exceeded");
  }
  return total;
}

export function createFeishuInboundAttachmentAdapter(
  dependencies: FeishuInboundAttachmentDependencies,
): ExternalInboundAttachmentProviderAdapter<FeishuDownloadHandle> {
  const token = async (authority: ExternalAttachmentAuthority): Promise<string> => {
    const result = await dependencies.tokens.acquire(authority.appRegistrationId);
    switch (result.kind) {
      case "token":
        return result.token;
      case "registration_inactive":
        return fail("authority_revoked", "provider_authority_inactive", "occurrence_local");
      case "credentials_invalid":
        await dependencies.onCredentialsInvalid?.({ authority, result });
        return fail("transient", "feishu_credentials_invalid", "occurrence_local");
      case "unavailable":
        return result.retryAfterMs !== undefined
          ? fail("rate_limited", "feishu_token_unavailable", "occurrence_local", Math.min(result.retryAfterMs, RATE_LIMIT_WAIT_MAX_MS))
          : fail("transient", "feishu_token_unavailable", "occurrence_local");
      default:
        return fail("transient", `feishu_token_${result.kind}`, "occurrence_local");
    }
  };

  /** One download, with one retry on a fresh token when Feishu refuses the cached one. */
  const open = async (
    authority: ExternalAttachmentAuthority,
    reference: FeishuInboundProviderFileReference,
    signal: AbortSignal,
  ): Promise<Extract<FeishuResourceDownload, { ok: true }>> => {
    const request = (current: string) => dependencies.api.downloadMessageResource(current, {
      messageId: reference.messageId,
      fileKey: reference.key,
      type: reference.resourceType,
      signal,
    });
    let result = await request(await token(authority));
    if (!result.ok && result.kind === "token_invalid") {
      dependencies.tokens.invalidate(authority.appRegistrationId);
      result = await request(await token(authority));
    }
    if (!result.ok) return downloadFailure(result);
    return result;
  };

  // A size counted at one phase's inspect (no Content-Length), for the next phase's inspect on this process: the
  // body is not read a third time. The download still checks it receives exactly that many bytes.
  const countedSizes = new Map<string, number>();
  const rememberCount = (key: string, size: number) => {
    countedSizes.delete(key);
    countedSizes.set(key, size);
    if (countedSizes.size > COUNTED_SIZES_MAX) countedSizes.delete(countedSizes.keys().next().value!);
  };

  const requireFeishu = (authority: ExternalAttachmentAuthority) => {
    if (authority.provider !== "feishu") fail("authority_revoked", "provider_authority_mismatch", "occurrence_local");
  };

  return {
    provider: "feishu",
    capabilities: validateExternalAttachmentCapabilityManifest({
      inboundDownload: true,
      outboundUpload: false,
      batchCompletion: false,
      authenticatedCorrelation: false,
      maximumFilesPerMessage: FEISHU_MAX_INBOUND_ATTACHMENTS,
      maximumBytesPerFile: FEISHU_RESOURCE_MAX_BYTES,
    }),
    async inspectInboundAsset({ authority, providerFileId, signal, maximumBytes }) {
      requireFeishu(authority);
      const reference = parseFeishuInboundProviderFileId(providerFileId);
      if (!reference) return fail("deterministic", "provider_file_id_invalid");
      // Only a file the stored event of this pair listed: checked before any request to Feishu.
      const source = await dependencies.resolveSource({ authority, reference, providerFileId, signal });
      if (!source || source.ref.key !== reference.key || source.ref.resourceType !== reference.resourceType) {
        return fail("deterministic", "provider_file_not_in_received_message");
      }
      if (!source.senderOpenId || source.senderOpenId.length > 160 || !Number.isFinite(source.createdAt.getTime())) {
        return fail("deterministic", "provider_file_source_invalid");
      }
      const answer = await open(authority, reference, signal);
      const mimeType = feishuResourceMimeType(answer.contentType);
      if (mimeType === null) {
        await answer.cancel();
        return fail("deterministic", "provider_file_mime_invalid");
      }
      if (!safeExternalInboundMimeType(mimeType)) {
        await answer.cancel();
        return fail("deterministic", "provider_file_mime_disallowed");
      }
      let size: number;
      const countKey = [authorityFingerprint(authority), providerFileId, mimeType].join("\0");
      const counted = countedSizes.get(countKey);
      if (answer.contentLength !== null) {
        await answer.cancel();
        size = answer.contentLength;
      } else if (counted !== undefined) {
        // Counted at the previous phase on this process.
        await answer.cancel();
        size = counted;
      } else {
        // No Content-Length: the size is the body's length, counted to its end within Feishu's cap (never kept).
        const planBytes = maximumBytes !== undefined && Number.isSafeInteger(maximumBytes) && maximumBytes > 0 ? maximumBytes : undefined;
        size = await countBody(answer.body, FEISHU_RESOURCE_MAX_BYTES, signal, planBytes);
        rememberCount(countKey, size);
      }
      if (size <= 0) return fail("deterministic", "provider_file_size_invalid");
      if (size > FEISHU_RESOURCE_MAX_BYTES) return fail("deterministic", "provider_file_size_exceeds_limit");
      return {
        metadata: {
          providerFileId,
          sourceExternalActorId: source.senderOpenId,
          filename: feishuInboundFilename(source.ref, mimeType),
          declaredSizeBytes: size,
          mimeType,
          providerCreatedAt: source.createdAt,
        },
        downloadHandle: {
          providerFileId,
          reference,
          declaredSizeBytes: size,
          mimeType,
          authorityFingerprint: authorityFingerprint(authority),
        },
      };
    },
    async *downloadInboundAsset({ authority, handle, maximumBytes, signal }) {
      if (authority.provider !== "feishu" || handle.authorityFingerprint !== authorityFingerprint(authority)) {
        fail("authority_revoked", "provider_authority_mismatch", "occurrence_local");
      }
      const bound = Math.min(maximumBytes, FEISHU_RESOURCE_MAX_BYTES);
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0 || handle.declaredSizeBytes > bound) {
        fail("deterministic", "provider_file_size_exceeds_plan", "occurrence_local");
      }
      const answer = await open(authority, handle.reference, signal);
      // The same file as inspected: its length (when sent) and type.
      if (answer.contentLength !== null && answer.contentLength !== handle.declaredSizeBytes) {
        await answer.cancel();
        fail("deterministic", "provider_file_size_changed");
      }
      if (feishuResourceMimeType(answer.contentType) !== handle.mimeType) {
        await answer.cancel();
        fail("deterministic", "provider_file_type_changed");
      }
      let receivedBytes = 0;
      try {
        for await (const chunk of answer.body) {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > handle.declaredSizeBytes || receivedBytes > bound) {
            fail("deterministic", "provider_file_stream_exceeded_bound");
          }
          yield chunk;
        }
      } catch (error) {
        if (error instanceof FeishuInboundAttachmentError) throw error;
        // The connection failed or was aborted mid-body: try again later.
        fail("transient", "provider_file_stream_failed", "occurrence_local");
      }
      if (receivedBytes !== handle.declaredSizeBytes) fail("transient", "provider_file_stream_incomplete");
      countedSizes.delete([handle.authorityFingerprint, handle.providerFileId, handle.mimeType].join("\0"));
    },
    classifyFailure(error, context) {
      const failure = classifyFeishuAttachmentFailure(error);
      if ((failure.class !== "transient" && failure.class !== "rate_limited") || !context) return failure;
      const exhausted = { class: "deterministic", reason: "provider_attachment_retry_exhausted", retryAfterMs: null, scope: "occurrence_local" } as const;
      const windowEnd = (context.firstAttemptAt ?? context.jobCreatedAt).getTime() + FEISHU_ATTACHMENT_RETRY_WINDOW_MS;
      const enoughTries = context.attempts >= FEISHU_ATTACHMENT_MIN_ATTEMPTS;
      // Retried long enough: the message commits with this file marked unavailable rather than hold its group.
      if (enoughTries && context.now.getTime() >= windowEnd) return exhausted;
      if (failure.class === "rate_limited" && failure.retryAfterMs !== null) {
        // Feishu's reset is waited for in full, never cut short. A wait as long as the whole window would hold the
        // group that long: the file ends now. A wait that runs past the window's end ends it now too, once it has
        // had its tries.
        if (failure.retryAfterMs >= FEISHU_ATTACHMENT_RETRY_WINDOW_MS) return exhausted;
        if (enoughTries && context.now.getTime() + failure.retryAfterMs > windowEnd) return exhausted;
      }
      return failure;
    },
  };
}

function classifyFeishuAttachmentFailure(error: unknown): ExternalAttachmentProviderFailure {
  if (error instanceof FeishuInboundAttachmentError) return error.failure;
  // The kernel's storage refuses bytes that are not what Feishu declared (externalInboundAttachmentStorageService):
  // the same file is refused every time, so it is not tried again.
  const message = error instanceof Error ? error.message : "";
  if (message === "External inbound attachment bytes did not match the declared MIME type") {
    return { class: "deterministic", reason: "provider_file_content_mismatch", retryAfterMs: null, scope: "asset_global" };
  }
  if (message === "External inbound attachment stream exceeded its declared bound") {
    return { class: "deterministic", reason: "provider_file_stream_exceeded_bound", retryAfterMs: null, scope: "asset_global" };
  }
  return { class: "transient", reason: "provider_attachment_unavailable", retryAfterMs: null, scope: "asset_global" };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The source resolver (Tenny's first condition): the inbound event Raft stored for exactly this pair under the
 * provider message id, still waiting to commit with its sealed body, whose body listed this file. Reads one row and
 * opens it with the Feishu keyring; makes no request to Feishu.
 */
export function createFeishuStoredInboundFileResolver(input: {
  db: Database;
  cipher: FeishuBridgeSecretCipher;
  now?(): Date;
}): FeishuInboundAttachmentDependencies["resolveSource"] {
  return async ({ authority, reference, providerFileId }) => {
    if (authority.provider !== "feishu") return null;
    const rows = await input.db.select().from(externalInboundEvents).where(and(
      eq(externalInboundEvents.provider, "feishu"),
      eq(externalInboundEvents.appRegistrationId, authority.appRegistrationId),
      eq(externalInboundEvents.installId, authority.installId),
      eq(externalInboundEvents.workspaceId, authority.workspaceId),
      eq(externalInboundEvents.providerAuthorityId, authority.providerAuthorityId),
      eq(externalInboundEvents.providerConversationId, authority.providerConversationId),
      eq(externalInboundEvents.bindingId, authority.bindingId),
      eq(externalInboundEvents.bindingEpoch, authority.bindingEpoch),
      eq(externalInboundEvents.connectionEpoch, authority.connectionEpoch),
      eq(externalInboundEvents.providerEventId, reference.messageId),
      inArray(externalInboundEvents.status, ["queued", "processing"]),
    )).limit(2);
    if (rows.length !== 1) return null;
    const event = rows[0]!;
    const now = input.now?.() ?? new Date();
    if (
      event.payloadSchemaVersion !== 5
      || !event.encryptedPayload
      || !event.envelopeKeyId
      || !event.payloadExpiresAt
      || event.payloadExpiresAt.getTime() <= now.getTime()
    ) return null;
    if (!input.cipher.holdsEnvelopeKey(event.envelopeKeyId)) {
      // A key this replica does not hold yet (a rotation in progress): another try, never a refusal.
      return fail("transient", "payload_key_unavailable", "occurrence_local");
    }
    const plaintext = input.cipher.openInboundPayload(feishuInboundPayloadAadOf(event), {
      encryptedPayload: event.encryptedPayload,
      envelopeKeyId: event.envelopeKeyId,
    });
    if (plaintext === null || sha256(plaintext) !== event.normalizedPayloadDigest) return null;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(plaintext) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      payload = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    if (
      payload.schema !== FEISHU_NORMALIZED_SCHEMA_WITH_FILES
      || payload.providerMessageId !== reference.messageId
      || !Array.isArray(payload.providerFileIds)
      || !payload.providerFileIds.includes(providerFileId)
      || typeof payload.externalActorId !== "string"
      || typeof payload.createdAt !== "string"
      || typeof payload.content !== "string"
    ) return null;
    const body = parseFeishuNormalizedBody(payload.content);
    if (!body?.attachmentKeys?.includes(reference.key)) return null;
    const ref = feishuInboundAttachmentRefs(body, { messageId: reference.messageId })
      .find((candidate) => candidate.key === reference.key && candidate.resourceType === reference.resourceType);
    if (!ref) return null;
    return { ref, senderOpenId: payload.externalActorId, createdAt: new Date(payload.createdAt) };
  };
}

/**
 * The kernel's authority check for a Feishu file: the event's pair as the shared inbound worker sees it
 * (feishuInboundPairState: same binding row, channel, chat, privacy, install connection; a pause and resume is the
 * same pair), and the sender still an active member of this install. A paused pair waits ("paused"); a moved pair
 * revokes. The launch switch is not read: what was already handed off completes (as the shared worker does).
 */
export async function feishuAttachmentAuthorityIsCurrent(
  executor: DatabaseExecutor,
  authority: ExternalAttachmentAuthority,
  sourceActorProjectionId: string,
  custody?: { factId: string; eventId: string; providerFileId: string },
): Promise<boolean | "paused"> {
  if (authority.provider !== "feishu" || !custody) return false;
  const [event] = await executor.select().from(externalInboundEvents)
    .where(eq(externalInboundEvents.id, custody.eventId)).limit(1);
  if (
    !event
    || event.provider !== "feishu"
    || event.appRegistrationId !== authority.appRegistrationId
    || event.installId !== authority.installId
    || event.workspaceId !== authority.workspaceId
    || event.providerAuthorityId !== authority.providerAuthorityId
    || event.providerConversationId !== authority.providerConversationId
    || event.bindingId !== authority.bindingId
    || event.connectionEpoch !== authority.connectionEpoch
  ) return false;
  const state = await feishuInboundPairState(executor, event, { lock: false });
  if (state === "gone") return false;
  const [actor] = await executor.select({
    state: externalActorProjections.state,
    deactivated: externalActorProjections.deactivated,
  }).from(externalActorProjections).where(and(
    eq(externalActorProjections.id, sourceActorProjectionId),
    eq(externalActorProjections.provider, "feishu"),
    eq(externalActorProjections.appRegistrationId, authority.appRegistrationId),
    eq(externalActorProjections.installId, authority.installId),
    eq(externalActorProjections.workspaceId, authority.workspaceId),
  )).limit(1);
  if (!actor || actor.state !== "active" || actor.deactivated) return false;
  return state === "active" ? true : "paused";
}

/** The Feishu inbound attachment worker's dependencies: the adapter above, storage and the plan's file limit. */
export function createFeishuInboundAttachmentWorkerDependencies(input: {
  db: Database;
  cipher: FeishuBridgeSecretCipher;
  api: Pick<FeishuOpenApi, "downloadMessageResource">;
  tokens: Pick<FeishuTenantTokenCache, "acquire" | "invalidate">;
  storage: StorageBackend;
  maximumFileSizeBytes(serverId: string, at: Date): Promise<number>;
  onCredentialsInvalid?: FeishuInboundAttachmentDependencies["onCredentialsInvalid"];
  now?(): Date;
}): ExternalInboundAttachmentWorkerDependencies {
  const adapter = createFeishuInboundAttachmentAdapter({
    api: input.api,
    tokens: input.tokens,
    resolveSource: createFeishuStoredInboundFileResolver({ db: input.db, cipher: input.cipher, ...(input.now ? { now: input.now } : {}) }),
    ...(input.onCredentialsInvalid ? { onCredentialsInvalid: input.onCredentialsInvalid } : {}),
  });
  return {
    storage: input.storage,
    resolveAdapter: (provider) => provider === adapter.provider
      ? adapter as ExternalInboundAttachmentProviderAdapter<unknown>
      : null,
    authorityIsCurrent: (authority, sourceActorProjectionId, executor, custody) => feishuAttachmentAuthorityIsCurrent(
      executor ?? input.db,
      authority,
      sourceActorProjectionId,
      custody,
    ),
    maximumFileSizeBytes: input.maximumFileSizeBytes,
    ...(input.now ? { now: input.now } : {}),
  };
}
