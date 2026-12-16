export type ExternalAttachmentCapabilityManifest = Readonly<{
  inboundDownload: boolean;
  outboundUpload: boolean;
  batchCompletion: boolean;
  authenticatedCorrelation: boolean;
  maximumFilesPerMessage: number;
  maximumBytesPerFile: number;
}>;

export type ExternalAttachmentAuthority = Readonly<{
  provider: string;
  appRegistrationId: string;
  installId: string;
  workspaceId: string;
  providerAuthorityId: string;
  providerConversationId: string;
  connectionEpoch: number;
  bindingId: string;
  bindingEpoch: number;
}>;

export type ExternalAttachmentMetadata = Readonly<{
  providerFileId: string;
  sourceExternalActorId: string;
  filename: string;
  declaredSizeBytes: number;
  mimeType: string;
  providerCreatedAt: Date | null;
}>;

export type ExternalAttachmentUploadRequest = Readonly<{
  sourceAttachmentId: string;
  filename: string;
  byteSize: number;
  mimeType: string;
  contentDigest: string;
}>;

export type ExternalOutboundFrozenAttachment = Readonly<{
  sourceAttachmentId: string;
  objectId: string;
  originServerId: string;
  storageKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentDigest: string | null;
  messagePosition: number;
}>;

/**
 * The provider-neutral subset of an immutable outbound delivery snapshot used
 * by the asset state machine. Provider renderers may carry additional fields,
 * but the transfer kernel must not import a provider-specific snapshot type.
 */
export type ExternalOutboundAttachmentSnapshot = Readonly<{
  sanitizedText: string;
  authorPresentation: Readonly<{
    displayName: string;
    fallbackKind: "human" | "agent";
    avatar: Readonly<{ publicUrl: string }> | null;
  }>;
  attachments: readonly ExternalOutboundFrozenAttachment[];
  bindingAuthority: ExternalAttachmentAuthority;
}>;

/** An immutable provider-owned decision; the transfer kernel never infers omissions. */
export type ExternalOutboundAttachmentSelection = Readonly<{
  includedAttachmentIds: readonly string[];
  omittedAttachmentIds: readonly string[];
}>;

export type ExternalAttachmentCompletionRequest = Readonly<{
  providerConversationId: string;
  providerRootThreadId: string | null;
  providerFileIds: readonly string[];
  renderedText: string;
  reconciliationMarker: string;
  author: Readonly<{
    displayName: string;
    avatarPublicUrl: string | null;
    fallbackKind: "human" | "agent";
  }>;
}>;

export type ExternalAttachmentCorrelationRequest = Readonly<{
  providerConversationId: string;
  providerRootThreadId: string | null;
  providerFileIds: readonly string[];
  reconciliationMarker: string;
}>;

export type ExternalAttachmentProviderFailure = Readonly<{
  class:
    | "rate_limited"
    | "transient"
    | "deterministic"
    | "outcome_unknown"
    | "authority_revoked";
  reason: string;
  retryAfterMs: number | null;
  /** Whether the failure invalidates provider bytes or only this occurrence. */
  scope: "asset_global" | "occurrence_local";
}>;

/**
 * Thin provider boundary for file transfer. Handle types are intentionally
 * adapter-private and transient: the kernel may persist the stable provider
 * file ID, but never a bearer credential, private locator, or upload ticket.
 */
export interface ExternalInboundAttachmentProviderAdapter<TDownloadHandle> {
  readonly provider: string;
  readonly capabilities: ExternalAttachmentCapabilityManifest;

  inspectInboundAsset(input: {
    authority: ExternalAttachmentAuthority;
    providerFileId: string;
    signal: AbortSignal;
    /**
     * The recipient plan's file limit, when known: an adapter that has to read a body to learn its size may stop
     * past it (throwing `recipient_plan_file_limit_exceeded`). The kernel checks the declared size against it anyway.
     */
    maximumBytes?: number;
  }): Promise<{
    metadata: ExternalAttachmentMetadata;
    downloadHandle: TDownloadHandle;
  }>;

  downloadInboundAsset(input: {
    authority: ExternalAttachmentAuthority;
    handle: TDownloadHandle;
    maximumBytes: number;
    signal: AbortSignal;
  }): AsyncIterable<Uint8Array>;

  /**
   * `context` (given by the inbound worker): the transfer job of this occurrence, so an adapter can stop retrying a
   * file whose message has waited long enough.
   */
  classifyFailure(error: unknown, context?: ExternalInboundAttachmentFailureContext): ExternalAttachmentProviderFailure;
}

/** The inbound transfer job a failure happened in. */
export type ExternalInboundAttachmentFailureContext = Readonly<{
  /** When the job was created: the message was handed off and started waiting for this file. */
  jobCreatedAt: Date;
  /**
   * When a worker first claimed the job to work on it (the claim that failed included); null when not recorded.
   * A paused bridge's claims restart it (the bridge's own wait is not the file's).
   */
  firstAttemptAt: Date | null;
  /** Claims of the job so far, this one included. */
  attempts: number;
  now: Date;
}>;

/**
 * How long an inbound file is retried after its first attempt. Its conversation's later messages wait behind its
 * message, so past this the message lands with the file marked unavailable instead (Feishu since #81, Slack since
 * #botiverse-raft-IM-bridge:#92). Well under a Feishu shared event's 24 h body expiry, which would lose the message.
 */
export const INBOUND_ATTACHMENT_RETRY_WINDOW_MS = 30 * 60_000;
/** Tries a file always gets before the window can end it (a job first worked on late, or behind a busy queue). */
export const INBOUND_ATTACHMENT_MIN_ATTEMPTS = 3;

/**
 * Ends a retryable inbound file failure once the file has had its tries and its window: the message then commits
 * with this file marked unavailable rather than hold its conversation. A provider's rate-limit wait is never cut
 * short, but a wait as long as the whole window, or one running past its end once the tries are spent, ends now.
 */
export function boundInboundAttachmentRetry(
  failure: ExternalAttachmentProviderFailure,
  context: ExternalInboundAttachmentFailureContext | undefined,
): ExternalAttachmentProviderFailure {
  if ((failure.class !== "transient" && failure.class !== "rate_limited") || !context) return failure;
  const exhausted = { class: "deterministic", reason: "provider_attachment_retry_exhausted", retryAfterMs: null, scope: "occurrence_local" } as const;
  const windowEnd = (context.firstAttemptAt ?? context.jobCreatedAt).getTime() + INBOUND_ATTACHMENT_RETRY_WINDOW_MS;
  const enoughTries = context.attempts >= INBOUND_ATTACHMENT_MIN_ATTEMPTS;
  if (enoughTries && context.now.getTime() >= windowEnd) return exhausted;
  if (failure.class === "rate_limited" && failure.retryAfterMs !== null) {
    if (failure.retryAfterMs >= INBOUND_ATTACHMENT_RETRY_WINDOW_MS) return exhausted;
    if (enoughTries && context.now.getTime() + failure.retryAfterMs > windowEnd) return exhausted;
  }
  return failure;
}

export interface ExternalOutboundAttachmentProviderAdapter<TUploadHandle> {
  readonly provider: string;
  readonly capabilities: ExternalAttachmentCapabilityManifest;

  createOutboundUpload(input: {
    authority: ExternalAttachmentAuthority;
    asset: ExternalAttachmentUploadRequest;
    signal: AbortSignal;
  }): Promise<{
    providerFileId: string;
    uploadHandle: TUploadHandle;
  }>;

  uploadOutboundAsset(input: {
    authority: ExternalAttachmentAuthority;
    handle: TUploadHandle;
    bytes: AsyncIterable<Uint8Array>;
    expectedByteSize: number;
    expectedContentDigest: string;
    signal: AbortSignal;
  }): Promise<{
    uploadedByteSize: number;
    uploadedContentDigest: string;
  }>;

  completeOutboundMessage(input: {
    authority: ExternalAttachmentAuthority;
    completion: ExternalAttachmentCompletionRequest;
    signal: AbortSignal;
  }): Promise<
    | { kind: "accepted_pending_correlation" }
    | { kind: "outcome_unknown"; reason: string }
  >;

  correlateOutboundMessage(input: {
    authority: ExternalAttachmentAuthority;
    correlation: ExternalAttachmentCorrelationRequest;
    signal: AbortSignal;
  }): Promise<
    | { kind: "pending" }
    | { kind: "matched"; providerMessageId: string }
    | { kind: "conflict"; reason: string }
  >;

  classifyFailure(error: unknown): ExternalAttachmentProviderFailure;
}

export interface ExternalAttachmentProviderAdapter<TDownloadHandle, TUploadHandle>
  extends ExternalInboundAttachmentProviderAdapter<TDownloadHandle>,
    ExternalOutboundAttachmentProviderAdapter<TUploadHandle> {
  classifyFailure(error: unknown, context?: ExternalInboundAttachmentFailureContext): ExternalAttachmentProviderFailure;
}

export function validateExternalAttachmentCapabilityManifest(
  raw: ExternalAttachmentCapabilityManifest,
): ExternalAttachmentCapabilityManifest {
  if (!Number.isSafeInteger(raw.maximumFilesPerMessage) || raw.maximumFilesPerMessage <= 0) {
    throw new Error("External attachment provider file-count capability is invalid");
  }
  if (!Number.isSafeInteger(raw.maximumBytesPerFile) || raw.maximumBytesPerFile <= 0) {
    throw new Error("External attachment provider byte capability is invalid");
  }
  if (raw.outboundUpload && (!raw.batchCompletion || !raw.authenticatedCorrelation)) {
    throw new Error("External attachment outbound upload requires completion and correlation capabilities");
  }
  return Object.freeze({ ...raw });
}
