import { z } from "zod";

const count = z.number().int().nonnegative();
const nullableId = z.string().nullable();
const ids = z.array(z.string());

export const conversionArchiveSnapshotSchema = z.object({
  archivedAt: nullableId, archivedByUserId: nullableId, archivedByAgentId: nullableId,
});
export const conversionTaskInventorySchema = z.object({
  directTaskCount: count, threadTaskCount: count, totalCount: count,
  canonicalDirectTaskCount: count.optional(), canonicalThreadTaskCount: count.optional(),
  canonicalTaskCount: count.optional(), shadowOnlyTaskCount: count.optional(),
});
export const conversionPrepareOutputSchema = z.object({
  canonicalChannelId: z.string(), canonicalServerId: z.string(), canonicalName: z.string(),
  canonicalDescription: nullableId, canonicalType: z.string(), canonicalParentMessageId: nullableId,
  canonicalCreatedAt: z.string(), jointChannelId: z.string(), jointCanonicalChannelId: z.string(),
  jointCreatedByServerId: z.string(), jointCreatedByUserId: nullableId, jointStatus: z.string(),
  localChannelId: z.string(), projectionServerId: z.string(), projectionJointChannelId: z.string(),
  projectionRole: z.string(), projectionStatus: z.string(), projectionJoinedByUserId: nullableId,
  projectionDisconnectedByUserId: nullableId,
});
export const conversionThreadProjectionSchema = z.object({
  localThreadId: z.string(), canonicalThreadId: z.string(), canonicalServerId: z.string(),
  canonicalParentMessageId: z.string(), jointChannelId: z.string(), jointCreatedByServerId: z.string(),
  jointCreatedByUserId: nullableId, jointStatus: z.string(), projectionServerId: z.string(),
  role: z.string(), status: z.string(), joinedByUserId: nullableId, disconnectedByUserId: nullableId,
});
export const conversionAudienceSchema = z.object({
  threadIds: ids, retainedUserIds: ids, lostUserIds: ids, retainedAgentIds: ids, lostAgentIds: ids,
  sourceType: z.enum(["channel", "private"]),
  /**
   * The gated online switch (channel_conversion_online_gated_switch_v1)
   * records only the channel-level audience: `threadIds` is empty until its
   * first cleanup batch reads the scope and fills it in (then false).
   */
  threadIdsDeferred: z.boolean().optional(),
});
export const conversionAudienceLedgerSchema = z.object({
  epoch: z.string(), sourceType: z.enum(["channel", "private"]), scopeCount: count,
  retainedUserCount: count, lostUserCount: count, retainedAgentCount: count, lostAgentCount: count,
  checksum: z.string(),
});
export const conversionCleanupLedgerSchema = z.object({
  epoch: z.string(), scopeCount: count, checksum: z.string(), lostUserCount: count, lostAgentCount: count,
  followRows: count, pinRows: count, inboxRows: count, readCursorRows: count, displayPrefRows: count,
  notificationFactRows: count, suppressionRows: count, muteRows: count,
  activityRowRows: count, activityChangeRows: count, activityScopeRows: count, pushRows: count,
  agentFollowRows: count, agentNotificationFactRows: count, agentReadCursorRows: count,
});
export const conversionUploadScopeSchema = z.object({ sessionIds: ids, transferIntentIds: ids, reservationIds: ids });
export type ConversionArchiveSnapshot = z.infer<typeof conversionArchiveSnapshotSchema>;
export type ConversionTaskInventory = z.infer<typeof conversionTaskInventorySchema>;
export type ConversionPrepareOutput = z.infer<typeof conversionPrepareOutputSchema>;
export type ConversionThreadProjection = z.infer<typeof conversionThreadProjectionSchema>;
export type ConversionAudienceResult = z.infer<typeof conversionAudienceSchema>;
export type ConversionAudienceLedger = z.infer<typeof conversionAudienceLedgerSchema>;
export type ConversionCleanupLedger = z.infer<typeof conversionCleanupLedgerSchema>;
export type ConversionUploadScope = z.infer<typeof conversionUploadScopeSchema>;
export type ConversionCleanupCounter = {
  [K in keyof ConversionCleanupLedger]: ConversionCleanupLedger[K] extends number ? K : never
}[keyof ConversionCleanupLedger];

export const CONVERSION_RESOURCE_DESCRIPTORS = [
  { family: "messages", label: "Messages", pendingChannel: false, legacyLedger: true },
  { family: "tasks", label: "Tasks", pendingChannel: false, legacyLedger: false },
  { family: "attachments", label: "Attachments", pendingChannel: true, legacyLedger: true },
  { family: "upload_sessions", label: "UploadSessions", pendingChannel: false, legacyLedger: true },
  { family: "upload_reservations", label: "UploadReservations", pendingChannel: false, legacyLedger: true },
  { family: "transfer_intents", label: "TransferIntents", pendingChannel: false, legacyLedger: true },
] as const;
export type ConversionResourceDescriptor = typeof CONVERSION_RESOURCE_DESCRIPTORS[number];
export type ConversionResourceFamily = ConversionResourceDescriptor["family"];
export type ConversionResourceScope = "parent" | "thread";
const resourceSchema = z.object({ moved: count, cursor: nullableId, checksum: nullableId });
export type ConversionResourceProgress = z.infer<typeof resourceSchema>;
export type ConversionResources = Partial<Record<ConversionResourceScope, Partial<Record<ConversionResourceFamily, ConversionResourceProgress>>>>;

export const onlineMoverSchema = z.object({
  direction: z.enum(["forward", "reverse"]),
  /** Rows per family the next batch moves (adapted to ONLINE_MOVE_BATCH_TARGET_MS). */
  batchSize: count,
  batches: count,
  moved: count,
  /** The last row the last batch moved: its family, id and (messages) seq. The rows still to move are found from where they are. */
  cursor: z.object({ family: z.string(), id: z.string(), seq: nullableId }).nullable(),
  lastBatchMs: count.optional(),
  lastBatchAt: z.string().optional(),
  finishedAt: z.string().optional(),
  checksum: z.string().optional(),
});
export type OnlineMoverProgress = z.infer<typeof onlineMoverSchema>;

const progressSchema = z.object({
  version: z.literal(1).default(1), ledgerVersion: z.literal(2).optional(), finalizedAt: z.string().optional(),
  lockedAt: z.string().optional(), preparedAt: z.string().optional(), preparedThreads: count.optional(),
  preparedThreadsCursor: z.string().optional(), preparedTaskConversations: count.optional(), verifiedAt: z.string().optional(),
  audienceCutoverAt: z.string().optional(), residualCleanupAt: z.string().optional(),
  rollbackAt: z.string().optional(), rollbackState: z.enum(["restored", "retained"]).optional(),
  sourceLock: z.enum(["released", "retained"]).optional(), retryState: z.enum(["running", "awaiting_retry"]).optional(),
  previousState: z.string().optional(), taskRowsAffected: count.optional(), threadTaskRowsAffected: count.optional(),
  promotedTaskIds: ids.optional(), canonicalChannelId: z.string().optional(), jointChannelId: z.string().optional(),
  sourceArchiveSnapshot: conversionArchiveSnapshotSchema.optional(), taskInventory: conversionTaskInventorySchema.optional(),
  audienceCutover: conversionAudienceSchema.optional(), audienceCutoverLedger: conversionAudienceLedgerSchema.optional(),
  residualCleanupLedger: conversionCleanupLedgerSchema.optional(), persistedPrepareOutput: conversionPrepareOutputSchema.optional(),
  threadProjectionMap: z.array(conversionThreadProjectionSchema).optional(), uploadScope: conversionUploadScopeSchema.optional(),
  cleanupBatchNumber: count.optional(), residualCleanupDeferred: z.boolean().optional(),
  completionBroadcastAt: nullableId.optional(), relockedAt: z.string().optional(), failedAt: z.string().optional(),
  awaitingRetryAt: z.string().optional(), errorClass: z.string().optional(), errorPhase: z.string().optional(),
  errorCode: z.string().optional(), uploadCount: count.optional(), taskIdentityPreservedAt: z.string().optional(),
  canonicalCopyStarted: z.boolean().optional(), externalBindingsPaused: count.optional(),
  /** channel_conversion_online_move_v1: the start prepared the channel's own pair inline and admitted writers. */
  onlineMovePreparedAt: z.string().optional(),
  /** online_prepare_threads: how many threads and task conversations its batches paired so far (a count, never a list). */
  threadsPrepared: count.optional(),
  /** online_prepare_threads: the last subconversation id its last batch locked. For display only: batches select "no pair yet", not "after the cursor". Dropped once all are prepared. */
  threadCursor: z.string().optional(),
  /** When online_prepare_threads found none left without a pair and set online_move. */
  threadsPreparedAt: z.string().optional(),
  /** How long the online start's work took, in ms (from its read of the source to its prepared threads); only recorded, for the staging calibration of the online cap (CHANNEL_CONVERSION_ONLINE_MAX_SUBCONVERSATIONS). */
  onlineStartMs: count.optional(),
  /** The online move's mover (channelConversionOnlineMover): its direction, batch size, totals and cursor. */
  onlineMover: z.lazy(() => onlineMoverSchema).optional(),
  /** When a cancel turned the online move around (online_cancel). */
  cancelRequestedAt: z.string().optional(),
  /** How many rows the cancel's final transaction moved back itself. */
  onlineCancelDrained: count.optional(),
  /** When the switch (finishOnlineMoveSwitch) committed, and how many late rows it moved itself. */
  onlineSwitchedAt: z.string().optional(),
  onlineSwitchLateRows: count.optional(),
  /** How many times the switch found more late rows than it moves and sent the job back to the mover. */
  onlineSwitchReturns: count.optional(),
  /**
   * The gated switch's writer gate (channel_conversion_online_gated_switch_v1):
   * set in its own transaction under the conversion lock exclusively, it
   * refuses the channel's writers (onlineDrainGateHolds) while its verify
   * transactions recheck the move in chunks and the switch commits. It holds
   * only while the job is running in online_moved with the mover finish it was
   * set on (moverFinishedAt: onlineMover.finishedAt), so any phase change
   * voids it. `verifiedThrough`: the last local id its verify has checked.
   */
  onlineDrainGate: z.object({
    epoch: z.string(), setAt: z.string(), moverFinishedAt: z.string().nullable(),
    verifiedThrough: z.string().optional(), lateRows: count.optional(), verifyTransactions: count.optional(),
  }).optional(),
  /** The gate's epoch once its verify found every pair clean: the switch commits only on a match. */
  onlineDrainVerified: z.string().optional(),
  /** The switch ran gated (its audience's threads deferred to the first cleanup batch, the backstop below due). */
  onlineSwitchGated: z.boolean().optional(),
  /** After a gated switch: when a cleanup batch's forward recheck found nothing left in the local faces (the backstop for a writer that never checks the gate). */
  onlineLateRowsBackstopAt: z.string().optional(),
  /** Rows the cleanup batches' backstop moved after a gated switch. */
  onlineLateRowsAfterSwitch: count.optional(),
  /** The first cleanup batch after the switch found the principals with leftover state (the residue discovery). */
  onlineResidueDiscoveredAt: z.string().optional(),
  /** Cleanup batches after the switch that failed in a row (a busy lock is not one). */
  onlineCleanupFailures: count.optional(),
  /** Cleanup batches after the switch that gave up a lock wait or a statement, in a row. */
  onlineCleanupBusy: count.optional(),
  /** Steps of an online move before its switch that failed in a row (a busy one is not one): ONLINE_MOVE_MAX_FAILURES. */
  onlineMoveFailures: count.optional(),
  /** Steps of an online move before its switch that answered busy in a row, waiting on a lock: ONLINE_MOVE_MAX_BUSY. */
  onlineMoveBusy: count.optional(),
  /** Switches that ran out of their time not waiting on a lock (the channel's size): ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY. */
  onlineSwitchSizeBusy: count.optional(),
  /** When the failure bound ran the move back: its run back ends failed (restored), not canceled. */
  onlineMoveFailedAt: z.string().optional(),
});
/** Internal state: no legacy keys or unvalidated JSON may enter phase functions. */
export type ConversionProgress = z.infer<typeof progressSchema> & { resources: ConversionResources };

const wireObject = z.record(z.string(), z.unknown());
/** Rolling compatibility boundary for previously persisted jobs. New typed fields
 * win over their legacy aliases; malformed present state fails closed. */
export function parseConversionProgress(value: unknown): ConversionProgress {
  const row = wireObject.parse(value ?? {});
  const resources: ConversionResources = {};
  const typed = row.resources === undefined ? {} : wireObject.parse(row.resources);
  for (const scope of ["parent", "thread"] as const) {
    const typedScope = typed[scope] === undefined ? {} : wireObject.parse(typed[scope]);
    for (const descriptor of CONVERSION_RESOURCE_DESCRIPTORS) {
      const legacyKey = `moved${scope === "parent" ? "Parent" : "Thread"}${descriptor.label}`;
      const candidate = typedScope[descriptor.family] ?? (row[legacyKey] === undefined ? undefined : {
        moved: row[legacyKey], cursor: row[`${legacyKey}Cursor`] ?? null, checksum: row[`${legacyKey}Checksum`] ?? null,
      });
      if (candidate !== undefined) (resources[scope] ??= {})[descriptor.family] = resourceSchema.parse(candidate);
    }
  }
  return { ...progressSchema.parse({ ...row, version: 1 }), resources };
}

export type ConversionScopeInput = { serverId: string; sourceChannelId: string; canonicalChannelId?: string | null };
export function conversionScopeIds(input: ConversionScopeInput): string[] {
  return [input.sourceChannelId, ...(input.canonicalChannelId ? [input.canonicalChannelId] : [])];
}
