import { clearClockInterval, currentDate, setClockInterval } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import type { Database, DatabaseExecutor } from "../db/index";
import {
  channels,
  externalAttachmentAssets,
  externalAttachmentMessageFacts,
  externalAttachmentTransferJobs,
  externalInboundEvents,
} from "../db/schema";
import type {
  ExternalAttachmentAuthority,
  ExternalAttachmentProviderFailure,
  ExternalInboundAttachmentProviderAdapter,
} from "./externalAttachmentProviderAdapter";
import {
  beginInboundExternalAttachmentMaterialization,
  claimExternalAttachmentTransferJob,
  EXTERNAL_ATTACHMENT_TRANSFER_LEASE_MS,
  recordInboundExternalAttachmentMetadata,
  recordInboundExternalAttachmentStored,
  releaseExternalAttachmentTransferClaimQueued,
  releaseExternalAttachmentTransferClaimForRetry,
  renewInboundExternalAttachmentTransferLease,
  terminalizeInboundExternalAttachmentUnavailable,
} from "./externalAttachmentTransferService";
import {
  reuseStoredExternalInboundAttachmentWithExecutor,
  storeExternalInboundAttachment,
} from "./externalInboundAttachmentStorageService";
import type { StorageBackend } from "./storageService";

const DEFAULT_RETRY_MS = 30_000;
const MATERIALIZATION_WAIT_MS = 1_000;
const MAX_INBOUND_ATTACHMENT_BATCH_BYTES = 512 * 1024 * 1024;

class InboundAttachmentAuthorityError extends Error {}
class InboundAttachmentPausedError extends Error {}

export interface ExternalInboundAttachmentWorkerDependencies {
  storage: StorageBackend;
  resolveAdapter(provider: string): ExternalInboundAttachmentProviderAdapter<unknown> | null;
  authorityIsCurrent(
    authority: ExternalAttachmentAuthority,
    sourceActorProjectionId: string,
    executor?: DatabaseExecutor,
    custody?: { factId: string; eventId: string; providerFileId: string },
  ): Promise<boolean | "paused">;
  maximumFileSizeBytes(serverId: string, now: Date): Promise<number>;
  now?(): Date;
}

export type ExternalInboundAttachmentWorkerResult =
  | { kind: "empty" }
  | { kind: "metadata_ready"; jobId: string; assetId: string }
  | { kind: "stored"; jobId: string; assetId: string; attachmentProjectionId: string }
  | { kind: "retry"; jobId: string; reason: string; retryAt: Date }
  | { kind: "unavailable"; jobId: string; reason: string };

/** Whether an inbound file's content type may be stored (adapters may refuse earlier with the same rule). */
export function safeExternalInboundMimeType(value: string): boolean {
  const mime = value.split(";", 1)[0]?.trim().toLowerCase();
  return Boolean(mime)
    && mime !== "text/html"
    && mime !== "image/svg+xml"
    && mime !== "application/javascript"
    && mime !== "application/x-javascript"
    && mime !== "application/x-msdownload"
    && mime !== "application/x-sh"
    && mime !== "application/x-httpd-php";
}

function validClock(value: Date): boolean {
  return Number.isFinite(value.getTime());
}

function retryAt(now: Date, failure: ExternalAttachmentProviderFailure): Date {
  const delay = failure.class === "rate_limited" && failure.retryAfterMs !== null
    ? Math.max(0, failure.retryAfterMs)
    : DEFAULT_RETRY_MS;
  return new Date(now.getTime() + Math.min(delay, 24 * 60 * 60_000));
}

async function loadFrozenWork(db: Database, assetId: string, messageFactId: string) {
  const [asset] = await db.select().from(externalAttachmentAssets)
    .where(eq(externalAttachmentAssets.id, assetId)).limit(1);
  const [messageFact] = await db.select().from(externalAttachmentMessageFacts)
    .where(eq(externalAttachmentMessageFacts.id, messageFactId)).limit(1);
  const [event] = messageFact?.inboundEventId
    ? await db.select().from(externalInboundEvents)
      .where(eq(externalInboundEvents.id, messageFact.inboundEventId)).limit(1)
    : [];
  const [channel] = event
    ? await db.select({ serverId: channels.serverId }).from(channels)
      .where(eq(channels.id, event.raftChannelId)).limit(1)
    : [];
  if (!asset || !messageFact || !event || !channel || !messageFact.sourceActorProjectionId) return null;
  const authority: ExternalAttachmentAuthority = {
    provider: asset.provider,
    appRegistrationId: asset.appRegistrationId,
    installId: asset.installId,
    workspaceId: asset.workspaceId,
    providerAuthorityId: messageFact.providerAuthorityId,
    providerConversationId: event.providerConversationId,
    connectionEpoch: messageFact.connectionEpoch,
    bindingId: messageFact.bindingId,
    bindingEpoch: messageFact.bindingEpoch,
  };
  return {
    asset,
    messageFact,
    event,
    authority,
    serverId: channel.serverId,
    sourceActorProjectionId: messageFact.sourceActorProjectionId,
  };
}

async function loadInboundBatchMetadata(db: Database, inboundEventId: string, now: Date) {
  const rows = await db.select({
    factState: externalAttachmentMessageFacts.state,
    assetState: externalAttachmentAssets.state,
    declaredSizeBytes: externalAttachmentAssets.declaredSizeBytes,
    jobState: externalAttachmentTransferJobs.state,
    jobNextAttemptAt: externalAttachmentTransferJobs.nextAttemptAt,
  }).from(externalAttachmentMessageFacts)
    .innerJoin(
      externalAttachmentAssets,
      eq(externalAttachmentAssets.id, externalAttachmentMessageFacts.assetId),
    )
    .innerJoin(
      externalAttachmentTransferJobs,
      eq(externalAttachmentTransferJobs.messageFactId, externalAttachmentMessageFacts.id),
    )
    .where(and(
      eq(externalAttachmentMessageFacts.inboundEventId, inboundEventId),
      eq(externalAttachmentMessageFacts.direction, "provider_inbound"),
    ));
  const pendingMetadata = rows.some((row) => (
    row.factState === "pending"
    && row.assetState === "observed"
  ));
  const invalidMetadata = rows.some((row) => (
    row.factState === "pending"
    && row.assetState !== "observed"
    && row.assetState !== "metadata_ready"
    && row.assetState !== "transferring"
  ));
  const totalDeclaredBytes = rows.reduce(
    (total, row) => total + (row.declaredSizeBytes ?? 0),
    0,
  );
  const pendingMetadataRetryAt = rows.reduce<Date | null>((latest, row) => {
    if (row.factState !== "pending" || row.assetState !== "observed") return latest;
    const peerReadyAt = row.jobState === "leased"
      ? now
      : row.jobNextAttemptAt > now
        ? row.jobNextAttemptAt
        : now;
    const candidate = new Date(peerReadyAt.getTime() + MATERIALIZATION_WAIT_MS);
    return !latest || candidate > latest ? candidate : latest;
  }, null);
  return { pendingMetadata, pendingMetadataRetryAt, invalidMetadata, totalDeclaredBytes };
}

export async function processExternalInboundAttachmentOnce(input: {
  db: Database;
  leaseOwner: string;
  dependencies: ExternalInboundAttachmentWorkerDependencies;
  /** Claim only this provider's files (each bridge runs its own worker); absent: any provider's. */
  provider?: string;
  signal?: AbortSignal;
  /** How often the lease is renewed while the file is inspected and downloaded (default a third of the lease). */
  leaseRenewIntervalMs?: number;
}): Promise<ExternalInboundAttachmentWorkerResult> {
  const claimAt = input.dependencies.now?.() ?? currentDate();
  if (!validClock(claimAt)) throw new Error("External inbound attachment worker clock is invalid");
  const claim = await input.db.transaction((tx) => claimExternalAttachmentTransferJob(tx, {
    leaseOwner: input.leaseOwner,
    direction: "provider_inbound",
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    now: claimAt,
  }));
  if (!claim) return { kind: "empty" };
  if (!claim.job.assetId || !claim.job.messageFactId) {
    await input.db.transaction((tx) => terminalizeInboundExternalAttachmentUnavailable(tx, claim, {
      state: "quarantined",
      errorClass: "attachment_coordinates_invalid",
      failureScope: "occurrence_local",
      now: claimAt,
    }));
    return { kind: "unavailable", jobId: claim.job.id, reason: "attachment_coordinates_invalid" };
  }
  const work = await loadFrozenWork(input.db, claim.job.assetId, claim.job.messageFactId);
  const adapter = work ? input.dependencies.resolveAdapter(work.asset.provider) : null;
  if (!work || !adapter) {
    await input.db.transaction((tx) => terminalizeInboundExternalAttachmentUnavailable(tx, claim, {
      state: "quarantined",
      errorClass: "attachment_provider_unavailable",
      failureScope: "occurrence_local",
      now: claimAt,
    }));
    return { kind: "unavailable", jobId: claim.job.id, reason: "attachment_provider_unavailable" };
  }

  const requireCurrentAuthority = async (executor?: DatabaseExecutor) => {
    const authority = await input.dependencies.authorityIsCurrent(
      work.authority,
      work.sourceActorProjectionId,
      executor,
      { factId: work.messageFact.id, eventId: work.event.id, providerFileId: work.asset.providerFileId },
    );
    if (authority === "paused") throw new InboundAttachmentPausedError("bridge_disabled");
    if (!authority) throw new InboundAttachmentAuthorityError("attachment_authority_revoked");
  };

  const reuseStoredAsset = async (
    asset: typeof work.asset,
    activeClaim: typeof claim,
  ): Promise<ExternalInboundAttachmentWorkerResult> => {
    if (
      (asset.state !== "stored" && asset.state !== "linked")
      || !asset.raftObjectId
      || !asset.sourceContentDigest
      || !asset.filename
      || !asset.mimeType
      || !asset.declaredSizeBytes
    ) {
      throw new Error("provider_file_materialization_incomplete");
    }
    const reused = await input.db.transaction(async (tx) => {
      await requireCurrentAuthority(tx);
      const projection = await reuseStoredExternalInboundAttachmentWithExecutor(tx, {
        objectId: asset.raftObjectId!,
        messageFactId: work.messageFact.id,
        serverId: work.serverId,
        channelId: work.event.raftChannelId,
        uploaderId: work.sourceActorProjectionId,
        uploaderType: "external_projection",
        filename: asset.filename!,
        mimeType: asset.mimeType!,
        declaredSizeBytes: asset.declaredSizeBytes!,
        contentHash: asset.sourceContentDigest!,
        now: claimAt,
      });
      return recordInboundExternalAttachmentStored(tx, activeClaim, {
        attachmentProjectionId: projection.id,
        now: claimAt,
      });
    });
    return {
      kind: "stored",
      jobId: reused.job.id,
      assetId: reused.asset.id,
      attachmentProjectionId: reused.messageFact.attachmentProjectionId!,
    };
  };

  let activeClaim = claim;

  // A download may take longer than the lease (a large file, a slow link): the lease is renewed while this worker
  // works on the job, so no other worker takes it mid-download. A lost lease aborts the work.
  const leaseLost = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, leaseLost.signal]) : leaseLost.signal;
  let renewing: Promise<void> | null = null;
  const renewal = setClockInterval(() => {
    if (renewing) return;
    renewing = input.db.transaction((tx) => renewInboundExternalAttachmentTransferLease(tx, claim, {
      now: input.dependencies.now?.() ?? currentDate(),
    })).then((held) => {
      if (!held) leaseLost.abort();
    }, () => undefined).finally(() => {
      renewing = null;
    });
  }, input.leaseRenewIntervalMs ?? Math.floor(EXTERNAL_ATTACHMENT_TRANSFER_LEASE_MS / 3)) as ReturnType<typeof setInterval>;
  renewal.unref?.();

  try {
    await requireCurrentAuthority();
    if (
      claim.job.phase !== "metadata"
      && claim.job.phase !== "download"
      && claim.job.phase !== "store"
    ) {
      throw new Error("attachment_retry_phase_unsupported");
    }
    if (work.asset.state === "failed" || work.asset.state === "revoked") {
      const reason = work.asset.terminalFailureClass ?? "provider_file_materialization_unavailable";
      await input.db.transaction((tx) => terminalizeInboundExternalAttachmentUnavailable(tx, activeClaim, {
        state: work.asset.state === "revoked" ? "revoked" : "failed",
        errorClass: reason,
        failureScope: "asset_global",
        now: claimAt,
      }));
      return { kind: "unavailable", jobId: claim.job.id, reason };
    }
    if (work.asset.state === "stored" || work.asset.state === "linked") {
      return reuseStoredAsset(work.asset, activeClaim);
    }
    if (
      claim.job.phase !== "metadata"
      && work.asset.materializationOwnerJobId !== claim.job.id
      && (work.asset.state === "metadata_ready" || work.asset.state === "transferring")
    ) {
      await input.db.transaction((tx) => releaseExternalAttachmentTransferClaimQueued(tx, activeClaim, {
        nextAttemptAt: new Date(claimAt.getTime() + MATERIALIZATION_WAIT_MS),
        now: claimAt,
      }));
      return { kind: "metadata_ready", jobId: claim.job.id, assetId: work.asset.id };
    }
    const maximumFileSizeBytes = await input.dependencies.maximumFileSizeBytes(
      work.serverId,
      claimAt,
    );
    const inspected = await adapter.inspectInboundAsset({
      authority: work.authority,
      providerFileId: work.asset.providerFileId,
      signal,
      ...(Number.isSafeInteger(maximumFileSizeBytes) && maximumFileSizeBytes > 0 ? { maximumBytes: maximumFileSizeBytes } : {}),
    });
    if (
      !Number.isSafeInteger(maximumFileSizeBytes)
      || maximumFileSizeBytes <= 0
      || inspected.metadata.declaredSizeBytes > maximumFileSizeBytes
    ) {
      throw new Error("recipient_plan_file_limit_exceeded");
    }
    if (!safeExternalInboundMimeType(inspected.metadata.mimeType)) {
      throw new Error("provider_file_mime_disallowed");
    }
    if (claim.job.phase === "metadata") {
      const metadata = await input.db.transaction((tx) => recordInboundExternalAttachmentMetadata(
        tx,
        claim,
        {
          sourceActorProjectionId: work.sourceActorProjectionId,
          filename: inspected.metadata.filename,
          declaredSizeBytes: inspected.metadata.declaredSizeBytes,
          mimeType: inspected.metadata.mimeType,
          providerCreatedAt: inspected.metadata.providerCreatedAt,
          now: claimAt,
        },
      ));
      if (
        (metadata.asset.state === "stored" || metadata.asset.state === "linked")
        && metadata.asset.raftObjectId
        && metadata.asset.sourceContentDigest
      ) {
        return reuseStoredAsset(metadata.asset, metadata.claim);
      }
      await input.db.transaction((tx) => releaseExternalAttachmentTransferClaimQueued(tx, metadata.claim, {
        nextPhase: "download",
        nextAttemptAt: metadata.asset.materializationOwnerJobId === claim.job.id
          ? claimAt
          : new Date(claimAt.getTime() + MATERIALIZATION_WAIT_MS),
        now: claimAt,
      }));
      return { kind: "metadata_ready", jobId: claim.job.id, assetId: work.asset.id };
    }
    if (
      work.asset.materializationOwnerJobId !== claim.job.id
      || (claim.job.phase === "download" && work.asset.state !== "metadata_ready")
      || (claim.job.phase === "store" && work.asset.state !== "transferring")
      || work.asset.filename !== inspected.metadata.filename
      || work.asset.mimeType !== inspected.metadata.mimeType
      || work.asset.declaredSizeBytes !== inspected.metadata.declaredSizeBytes
      || work.asset.providerCreatedAt?.getTime() !== inspected.metadata.providerCreatedAt?.getTime()
    ) {
      throw new Error("provider_file_metadata_changed");
    }
    const batch = await loadInboundBatchMetadata(input.db, work.event.id, claimAt);
    if (batch.invalidMetadata) throw new Error("provider_file_batch_metadata_invalid");
    if (batch.pendingMetadata) {
      await input.db.transaction((tx) => releaseExternalAttachmentTransferClaimQueued(tx, claim, {
        nextPhase: "download",
        nextAttemptAt: batch.pendingMetadataRetryAt
          ?? new Date(claimAt.getTime() + MATERIALIZATION_WAIT_MS),
        now: claimAt,
      }));
      return { kind: "metadata_ready", jobId: claim.job.id, assetId: work.asset.id };
    }
    const aggregateLimit = Math.min(
      MAX_INBOUND_ATTACHMENT_BATCH_BYTES,
      maximumFileSizeBytes * adapter.capabilities.maximumFilesPerMessage,
    );
    if (batch.totalDeclaredBytes > aggregateLimit) {
      throw new Error("provider_file_batch_limit_exceeded");
    }
    await requireCurrentAuthority();
    const materialization = await input.db.transaction((tx) => beginInboundExternalAttachmentMaterialization(
      tx,
      activeClaim,
      {
        now: claimAt,
      },
    ));
    activeClaim = materialization.claim;
    const projection = await storeExternalInboundAttachment({
      assetId: work.asset.id,
      messageFactId: work.messageFact.id,
      serverId: work.serverId,
      channelId: work.event.raftChannelId,
      uploaderId: work.sourceActorProjectionId,
      uploaderType: "external_projection",
      filename: inspected.metadata.filename,
      mimeType: inspected.metadata.mimeType,
      declaredSizeBytes: inspected.metadata.declaredSizeBytes,
      maximumSizeBytes: Math.min(maximumFileSizeBytes, adapter.capabilities.maximumBytesPerFile),
      bytes: adapter.downloadInboundAsset({
        authority: work.authority,
        handle: inspected.downloadHandle,
        maximumBytes: Math.min(maximumFileSizeBytes, adapter.capabilities.maximumBytesPerFile),
        signal,
      }),
      storage: input.dependencies.storage,
      db: input.db,
      beforePublish: requireCurrentAuthority,
      now: claimAt,
    });
    await requireCurrentAuthority();
    const stored = await input.db.transaction(async (tx) => {
      await requireCurrentAuthority(tx);
      return recordInboundExternalAttachmentStored(tx, activeClaim, {
        attachmentProjectionId: projection.id,
        now: input.dependencies.now?.() ?? currentDate(),
      });
    });
    return {
      kind: "stored",
      jobId: stored.job.id,
      assetId: stored.asset.id,
      attachmentProjectionId: stored.messageFact.attachmentProjectionId!,
    };
  } catch (error) {
    const now = input.dependencies.now?.() ?? currentDate();
    const failure: ExternalAttachmentProviderFailure = error instanceof InboundAttachmentPausedError
      ? { class: "transient", reason: "bridge_disabled", retryAfterMs: DEFAULT_RETRY_MS, scope: "occurrence_local" }
      : error instanceof InboundAttachmentAuthorityError
      ? {
        class: "authority_revoked",
        reason: "attachment_authority_revoked",
        retryAfterMs: null,
        scope: "occurrence_local",
      }
      : error instanceof Error && (
          error.message === "recipient_plan_file_limit_exceeded"
          || error.message === "provider_file_mime_disallowed"
          || error.message === "provider_file_metadata_changed"
          || error.message === "provider_file_batch_metadata_invalid"
          || error.message === "provider_file_batch_limit_exceeded"
        )
        ? {
          class: "deterministic",
          reason: error.message,
          retryAfterMs: null,
          scope: error.message === "recipient_plan_file_limit_exceeded"
            || error.message === "provider_file_batch_metadata_invalid"
            || error.message === "provider_file_batch_limit_exceeded"
            ? "occurrence_local"
            : "asset_global",
        }
        : adapter.classifyFailure(error, {
          jobCreatedAt: activeClaim.job.createdAt,
          firstAttemptAt: activeClaim.job.startedAt,
          attempts: activeClaim.job.attempts,
          now,
        });
    if (failure.class === "rate_limited" || failure.class === "transient") {
      const nextAttempt = retryAt(now, failure);
      await input.db.transaction((tx) => releaseExternalAttachmentTransferClaimForRetry(tx, activeClaim, {
        errorClass: failure.reason,
        retryAt: nextAttempt,
        retryPhase: activeClaim.job.phase === "store" ? "store" : "metadata",
        // A paused bridge's wait is not the file's: its next real attempt starts the retry window afresh.
        ...(error instanceof InboundAttachmentPausedError ? { restartAttemptWindow: true } : {}),
        now,
      }));
      return { kind: "retry", jobId: claim.job.id, reason: failure.reason, retryAt: nextAttempt };
    }
    await input.db.transaction((tx) => terminalizeInboundExternalAttachmentUnavailable(tx, activeClaim, {
      state: failure.class === "authority_revoked" ? "revoked" : "failed",
      errorClass: failure.reason,
      failureScope: failure.scope,
      now,
    }));
    return { kind: "unavailable", jobId: claim.job.id, reason: failure.reason };
  } finally {
    clearClockInterval(renewal);
    await renewing;
  }
}

export function createExternalInboundAttachmentWorkerRuntime(input: {
  db: Database;
  leaseOwner: string;
  dependencies: ExternalInboundAttachmentWorkerDependencies;
  /** Claim only this provider's files. */
  provider?: string;
  intervalMs?: number;
  onResult?(result: ExternalInboundAttachmentWorkerResult): void;
  /** A tick that throws; a tick aborted by stop() is not reported. */
  onError?(error: unknown): void;
}) {
  const intervalMs = input.intervalMs ?? 1_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new Error("External inbound attachment worker interval must be positive");
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<unknown> | null = null;
  let controller: AbortController | null = null;
  const tick = () => {
    if (running) return;
    const tickController = new AbortController();
    controller = tickController;
    running = processExternalInboundAttachmentOnce({
      db: input.db,
      leaseOwner: input.leaseOwner,
      dependencies: input.dependencies,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      signal: tickController.signal,
    }).then((result) => input.onResult?.(result)).catch((error: unknown) => {
      if (!tickController.signal.aborted) input.onError?.(error);
    }).finally(() => {
      running = null;
      controller = null;
    });
  };
  return {
    start() {
      if (timer) return;
      tick();
      timer = setClockInterval(tick, intervalMs) as ReturnType<typeof setInterval>;
      timer.unref?.();
    },
    async stop() {
      if (timer) clearClockInterval(timer);
      timer = null;
      controller?.abort();
      await running?.catch(() => undefined);
    },
    tick,
  };
}
