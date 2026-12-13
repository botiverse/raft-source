/**
 * ② (#botiverse-raft-IM-bridge:#81): the scopes a connected Feishu app was last seen to lack, for the owner's card.
 *
 * A connection made before a feature's scope existed keeps working; when Feishu refuses a call for a missing scope
 * (99991672), the runtime keeps the message going without that part and records why. This reads that record back:
 * for files, the latest upload Feishu answered for this connection's pairs (the attempt record's `upload`, written
 * only where the preparation really called the upload: never on a resend or a file follow-up that reuses a key)
 * says whether `im:resource` was missing then, however many messages without files came after it (peng #17986). A
 * later upload that succeeds clears it. Only deliveries whose frozen snapshot has files are looked at, and only the
 * attempt records' metadata (never message content).
 *
 * ② inbound: the same for `im:message:readonly`, read from the inbound side: the latest refusal for the missing scope
 * (`feishu_scope_missing`) shows it, however many messages without files (or files left out for other reasons) came
 * after it, until a file is downloaded from Feishu after that refusal (Feishu's latest answer). Reads only the files'
 * state, reason and job times.
 */
import { sql } from "drizzle-orm";

import type { DatabaseExecutor } from "../db/index";
import {
  externalAttachmentAssets,
  externalAttachmentMessageFacts,
  externalAttachmentTransferJobs,
  externalChannelBindings,
  externalDeliveryAttempts,
  externalOutboundDeliveries,
} from "../db/schema";
import { parseFeishuProviderRequestRecord } from "./feishuBridgeOutboundRequest";

/** The scope an upload needs (POST im/v1/images, im/v1/files). */
export const FEISHU_FILE_SCOPE = "im:resource" as const;
/** The scope a download of a received message's file needs (GET im/v1/messages/:id/resources/:key). */
export const FEISHU_READ_SCOPE = "im:message:readonly" as const;
export type FeishuBridgeMissingScope = typeof FEISHU_FILE_SCOPE | typeof FEISHU_READ_SCOPE;
/** The reason the Feishu inbound attachment adapter records for a download refused for a missing scope. */
export const FEISHU_INBOUND_SCOPE_MISSING_REASON = "feishu_scope_missing";


export async function feishuBridgeMissingScopes(
  executor: DatabaseExecutor,
  connection: { registrationId: string; installId: string },
  /** `readScope`: also the inbound read scope (only for a page that asked: older pages know `im:resource` alone). */
  options: { readScope: boolean },
): Promise<FeishuBridgeMissingScope[]> {
  const result = await executor.execute(sql`
    SELECT a.provider_request AS "providerRequest"
    FROM ${externalChannelBindings} b
    JOIN ${externalOutboundDeliveries} d ON d.binding_id = b.id::text
    JOIN ${externalDeliveryAttempts} a ON a.delivery_id = d.id
    WHERE b.registration_id = ${connection.registrationId}
      AND b.install_id = ${connection.installId}
      AND jsonb_typeof(d.render_snapshot -> 'attachments') = 'array'
      AND jsonb_array_length(d.render_snapshot -> 'attachments') > 0
      AND jsonb_typeof(a.provider_request -> 'upload') = 'object'
    ORDER BY a.provider_request -> 'upload' ->> 'at' DESC, a.created_at DESC
    LIMIT 1
  `);
  const [row] = (result as unknown as { rows: Array<{ providerRequest: unknown }> }).rows;
  const record = row ? parseFeishuProviderRequestRecord(row.providerRequest) : null;
  const missing: FeishuBridgeMissingScope[] = [];
  if (record?.upload?.result === "scope_missing") missing.push(FEISHU_FILE_SCOPE);
  if (options.readScope && await inboundReadScopeMissing(executor, connection)) missing.push(FEISHU_READ_SCOPE);
  return missing;
}

/**
 * Whether the read scope was refused after the last proof that it works: Feishu's latest answer decides. The proof is
 * a file downloaded from Feishu: an inbound asset of this connection that came in, by the job that fetched its bytes
 * (its materialization owner), timed when that successful attempt became due (its next_attempt_at, which nothing
 * moves once the job completes): never later than the request Feishu answered, so a slow object-storage write after
 * the bytes were read cannot pass over a newer refusal (peng #18045). A
 * message that only attaches a file fetched earlier (no new request to Feishu) proves nothing about the scope now; a
 * file that failed for a while and then downloaded after the refusal does. The refusal is timed by the job Feishu
 * refused (its terminal_at): its fact's updated_at moves again when the message commits. A file left out for another reason (a
 * paused pair, a size limit, Feishu unavailable) neither shows nor clears it. Assets are found by the prefix of
 * their unique index (provider, app_registration_id, install_id).
 */
async function inboundReadScopeMissing(
  executor: DatabaseExecutor,
  connection: { registrationId: string; installId: string },
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT
      (SELECT max(coalesce(j.terminal_at, f.updated_at))
        FROM ${externalAttachmentMessageFacts} f
        JOIN ${externalAttachmentAssets} a ON a.id = f.asset_id
        LEFT JOIN ${externalAttachmentTransferJobs} j ON j.message_fact_id = f.id
          AND j.last_error_class = ${FEISHU_INBOUND_SCOPE_MISSING_REASON}
        WHERE f.direction = 'provider_inbound'
          AND a.provider = 'feishu'
          AND a.app_registration_id = ${connection.registrationId}
          AND a.install_id = ${connection.installId}
          AND f.state = 'unavailable'
          AND f.terminal_failure_class = ${FEISHU_INBOUND_SCOPE_MISSING_REASON}) AS "refusedAt",
      (SELECT max(j.next_attempt_at)
        FROM ${externalAttachmentAssets} a
        JOIN ${externalAttachmentTransferJobs} j ON j.id = a.materialization_owner_job_id
        WHERE a.provider = 'feishu'
          AND a.app_registration_id = ${connection.registrationId}
          AND a.install_id = ${connection.installId}
          AND a.origin_direction = 'provider_inbound'
          AND a.state IN ('stored', 'linked')) AS "fetchedAt"
  `);
  const [row] = (result as unknown as { rows: Array<{ refusedAt: Date | string | null; fetchedAt: Date | string | null }> }).rows;
  if (!row?.refusedAt) return false;
  if (!row.fetchedAt) return true;
  return new Date(row.fetchedAt).getTime() <= new Date(row.refusedAt).getTime();
}

/**
 * ② (Tenny #17986): messages of this connection's pairs sent to Feishu since `since` without some of their files:
 * the delivery was accepted and its last attempt gave up file messages that never went (`gave_up:`). Newest first,
 * at most 50 (the caller filters by channel and keeps 20). Metadata only.
 */
export async function feishuBridgeUnsentFiles(
  executor: DatabaseExecutor,
  connection: { registrationId: string; installId: string },
  since: Date,
): Promise<Array<{ deliveryId: string; raftChannelId: string; files: number; since: Date }>> {
  const result = await executor.execute(sql`
    SELECT d.id AS "deliveryId", b.channel_id AS "raftChannelId", d.updated_at AS "updatedAt", a.provider_request AS "providerRequest"
    FROM ${externalChannelBindings} b
    JOIN ${externalOutboundDeliveries} d ON d.binding_id = b.id::text
    CROSS JOIN LATERAL (
      SELECT x.provider_request FROM ${externalDeliveryAttempts} x
      WHERE x.delivery_id = d.id ORDER BY x.attempt_number DESC LIMIT 1
    ) a
    WHERE b.registration_id = ${connection.registrationId}
      AND b.install_id = ${connection.installId}
      AND d.state = 'accepted'
      AND d.updated_at >= ${since.toISOString()}::timestamptz
      AND jsonb_typeof(d.render_snapshot -> 'attachments') = 'array'
      AND jsonb_array_length(d.render_snapshot -> 'attachments') > 0
      AND jsonb_path_exists(a.provider_request, '$.attachments[*] ? (@.sendFailure starts with "gave_up:")')
    ORDER BY d.updated_at DESC
    LIMIT 50
  `);
  const rows = (result as unknown as { rows: Array<{ deliveryId: string; raftChannelId: string; updatedAt: Date | string; providerRequest: unknown }> }).rows;
  return rows.flatMap((row) => {
    const files = parseFeishuProviderRequestRecord(row.providerRequest)?.attachments
      ?.filter((entry) => entry.sendFailure?.startsWith("gave_up:")).length ?? 0;
    return files > 0 ? [{ deliveryId: row.deliveryId, raftChannelId: row.raftChannelId, files, since: new Date(row.updatedAt) }] : [];
  });
}
