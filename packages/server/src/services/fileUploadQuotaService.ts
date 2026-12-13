import { and, eq, sql } from "drizzle-orm";
import { APPSUMO_PLAN_LIMITS, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES, canUseProBillingFeatures, currentDate, type BillingEntitlementProjection, type ServerPlan } from "@botiverse/raft-shared";
import type { DatabaseExecutor, DatabaseTransaction } from "../db/index";
import { getDb } from "../db/index";
import { serverFileUploadUsageMonths, servers } from "../db/schema";
import { getAppUrl } from "../config/appUrl";
import { refreshSubscriptionForServerIfStale } from "./billingService";
import { getServerBillingEntitlement, lockServerResourceInTransaction, withServerResourceLock } from "./planService";

const FILE_UPLOAD_QUOTA_LOCK_NAMESPACE = 4;

export interface FileUploadQuotaSummary {
  month: string;
  plan: ServerPlan;
  appsumo?: BillingEntitlementProjection["appsumo"];
  limited: boolean;
  enforced: boolean;
  limitBytes: number;
  usedBytes: number;
  reservedBytes: number;
  remainingBytes: number;
}

export interface FileUploadQuotaReservation {
  serverId: string;
  month: string;
  bytes: number;
  limited: boolean;
}

export class FileUploadQuotaExceededError extends Error {
  readonly errorCode = "FILE_UPLOAD_QUOTA_EXCEEDED";
  readonly status = 403;

  constructor(readonly summary: FileUploadQuotaSummary, readonly requestedBytes: number) {
    super(`${summary.appsumo ? "AppSumo storage limit" : "Monthly file upload quota"} exceeded (${summary.usedBytes}/${summary.limitBytes} bytes used; requested ${requestedBytes} bytes)`);
  }
}

export interface FileUploadQuotaExceededResponse {
  error: string;
  errorCode: string;
  requestedBytes: number;
  quota: FileUploadQuotaSummary;
  billingUrl: string;
  suggestedNextAction: string;
}

export const FILE_UPLOAD_APPSUMO_QUOTA_EXCEEDED_MESSAGE =
  "The AppSumo storage limit has been reached. Delete unused files to free space.";

const MIB = 1024 * 1024;
const EN_NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * A size as the web app writes upload sizes and quotas (formatUploadSize in
 * packages/web/src/utils/attachmentLimitPresentation.ts, used by the upgrade
 * dialog's "{remaining} left of this month's {monthly}"): 1024-based, MB with
 * one decimal and no trailing ".0", KB with one decimal, bytes below 1 KB.
 */
function formatQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${EN_NUMBER.format(Number((bytes / MIB).toFixed(1)))} MB`;
}

/** When `month` ("YYYY-MM", a UTC month: billingUsageMonth) starts over, e.g. "Dec 1, 2026". */
function quotaResetDate(month: string): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return null;
  const reset = new Date(Date.UTC(Number(match[1]), Number(match[2]), 1));
  return `${EN_MONTHS[reset.getUTCMonth()]} ${reset.getUTCDate()}, ${reset.getUTCFullYear()}`;
}

/**
 * The sentence a refusal for the monthly file upload quota gives its reader
 * (agents and the CLI print it as is): how much is used and left this month,
 * and when it resets (cindyz, #customer-support:#135). Not for AppSumo
 * (FILE_UPLOAD_APPSUMO_QUOTA_EXCEEDED_MESSAGE). It starts "Monthly file upload
 * quota exceeded" as the old sentence did, which clients match.
 *
 * "Used" is limit - remaining, as Settings > Plan & billing shows it: uploads
 * still in flight (reservedBytes) count against the month, so used + left is
 * always the monthly quota.
 *
 * `subject` names `requestedBytes`: "this file" where the request is one file
 * (upload sessions), "this upload" where it can be several (buffered uploads,
 * Artifact publishes).
 */
export function fileUploadQuotaExceededMessage(
  summary: FileUploadQuotaSummary,
  requestedBytes?: number,
  subject: "this file" | "this upload" = "this upload",
): string {
  const limit = summary.limitBytes;
  const remaining = Math.max(0, Math.min(limit, summary.remainingBytes));
  // "this server's": the quota is the whole server's, members and agents together (cs43, Cat's wording).
  const left = `${formatQuotaBytes(remaining)} of this server's ${formatQuotaBytes(limit)} monthly quota is left (${formatQuotaBytes(limit - remaining)} used)`;
  const usage = requestedBytes !== undefined && requestedBytes > 0
    ? `${subject} is ${formatQuotaBytes(requestedBytes)}, but only ${left}`
    : left;
  const resetDate = quotaResetDate(summary.month);
  const reset = resetDate ? ` It resets on ${resetDate} at 00:00 UTC.` : "";
  // Pro's 200 MB per-file cap holds for attachments only ("this file", upload sessions); Artifact
  // publishes and saves have their own smaller per-file caps, so a multi-file "this upload" doesn't say it.
  const perFile = subject === "this file" ? ", and single files can be up to 200 MB" : "";
  return `Monthly file upload quota exceeded: ${usage}.${reset} See usage in Settings > Plan & billing. Free includes 100 MB of file uploads per month; Pro has no monthly upload limit${perFile}.`;
}

/**
 * Who reads a quota refusal's next action: a person (the web app's upload
 * route) or an agent (the agent API's uploads, through
 * agentFileUploadQuotaExceededResponse, and the workspace Artifacts agent API
 * the CLI and SDK call).
 */
export type FileUploadQuotaRefusalReader = "human" | "agent";

/**
 * The quota refusal's next action. A person is told to ask an owner to
 * upgrade. An agent without an upgrade card to offer (agentUploadUpgradeHint)
 * says why the file wasn't uploaded and may suggest Pro: Raft never requires
 * payment (cindyz).
 */
function fileUploadQuotaNextAction(reader: FileUploadQuotaRefusalReader, billingUrl: string): string {
  return reader === "agent"
    ? `Say in the conversation that the file wasn't uploaded and why. If upgrading to Pro would help the person here, you can suggest that a server owner look at Settings > Plan & billing: ${billingUrl}`
    : `Ask a server owner to open Settings > Plan & billing and upgrade to Pro: ${billingUrl}`;
}

export async function buildFileUploadQuotaExceededResponse(
  serverId: string,
  err: FileUploadQuotaExceededError,
  reader: FileUploadQuotaRefusalReader,
): Promise<FileUploadQuotaExceededResponse> {
  const [server] = await getDb()
    .select({ slug: servers.slug })
    .from(servers)
    .where(eq(servers.id, serverId));
  const billingPath = server
    ? `/s/${encodeURIComponent(server.slug)}/settings/billing`
    : "/settings/billing";
  const billingUrl = new URL(billingPath, getAppUrl()).toString();
  return {
    error: Boolean(err.summary.appsumo)
      ? FILE_UPLOAD_APPSUMO_QUOTA_EXCEEDED_MESSAGE
      : fileUploadQuotaExceededMessage(err.summary, err.requestedBytes),
    errorCode: err.errorCode,
    requestedBytes: err.requestedBytes,
    quota: err.summary,
    billingUrl,
    suggestedNextAction: Boolean(err.summary.appsumo)
      ? `Ask the server owner to review the AppSumo plan and storage usage in Settings > Plan & billing: ${billingUrl}`
      : fileUploadQuotaNextAction(reader, billingUrl),
  };
}

export function billingUsageMonth(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

async function getUsageBytes(tx: DatabaseExecutor, serverId: string, month: string, retained: boolean): Promise<{ usedBytes: number; reservedBytes: number }> {
  if (retained) {
    // One snapshot covers committed files and outstanding reservations, including
    // uploads begun last month. Pre-license files already belong to this server.
    const result = await tx.execute(sql`
      SELECT (
        (SELECT coalesce(sum(o.size_bytes), 0) FROM attachment_objects o
          WHERE o.origin_server_id = ${serverId} AND o.lifecycle_state = 'active'
            AND (EXISTS (SELECT 1 FROM attachment_upload_reservations r WHERE r.object_id = o.id AND r.state = 'pending')
              OR EXISTS (SELECT 1 FROM attachments a WHERE a.object_id = o.id AND a.message_id IS NOT NULL AND a.revoked_at IS NULL)))
        + (SELECT coalesce(sum(f.size_bytes), 0) FROM object_files f
          WHERE (f.billed_server_id = ${serverId} OR (f.billed_server_id IS NULL AND f.server_id = ${serverId}))
            AND f.state <> 'deleted' AND f.quota IS DISTINCT FROM 'exempt')
        + (SELECT coalesce(sum(b.size_bytes), 0) FROM app_artifacts.blobs b
          WHERE b.server_id = ${serverId} AND b.state = 'ready'
            AND (NOT EXISTS (SELECT 1 FROM app_artifacts.version_files vf WHERE vf.blob_id = b.id)
              OR EXISTS (SELECT 1 FROM app_artifacts.version_files vf
                JOIN app_artifacts.versions v ON v.id = vf.version_id
                JOIN app_artifacts.items i ON i.id = v.item_id
                WHERE vf.blob_id = b.id AND i.deleted_at IS NULL)))
      ) AS used,
      (
        -- An ordinary buffered write can straddle midnight on the first.
        -- Older aggregate rows can include an abandoned pre-session writer:
        -- count only still-open durable sessions and blob uploads in those months.
        SELECT coalesce(sum(bytes), 0) FROM (
          SELECT reserved_bytes AS bytes FROM server_file_upload_usage_months
          WHERE server_id = ${serverId} AND month >= to_char(to_date(${month}, 'YYYY-MM') - interval '1 month', 'YYYY-MM')
          UNION ALL
          SELECT quota_reserved_bytes FROM attachment_upload_sessions
          WHERE server_id = ${serverId} AND quota_state = 'reserved'
            AND (NOT quota_limited OR quota_month < to_char(to_date(${month}, 'YYYY-MM') - interval '1 month', 'YYYY-MM'))
          UNION ALL
          SELECT size_bytes FROM app_artifacts.blobs WHERE server_id = ${serverId}
            AND state = 'pending' AND (quota_month IS NULL OR quota_month < to_char(to_date(${month}, 'YYYY-MM') - interval '1 month', 'YYYY-MM'))
        ) outstanding
      ) AS reserved
    `);
    return { usedBytes: Number(result.rows[0]!.used), reservedBytes: Number(result.rows[0]!.reserved) };
  }
  const [row] = await tx
    .select({
      usedBytes: serverFileUploadUsageMonths.usedBytes,
      reservedBytes: serverFileUploadUsageMonths.reservedBytes,
    })
    .from(serverFileUploadUsageMonths)
    .where(and(
      eq(serverFileUploadUsageMonths.serverId, serverId),
      eq(serverFileUploadUsageMonths.month, month),
    ));
  return {
    usedBytes: row?.usedBytes ?? 0,
    reservedBytes: row?.reservedBytes ?? 0,
  };
}

async function restoredArtifactBytes(tx: DatabaseExecutor, serverId: string, hashes: readonly string[]): Promise<number> {
  if (!hashes.length) return 0;
  const delta = await tx.execute(sql`
    SELECT coalesce(sum(b.size_bytes), 0) AS bytes FROM app_artifacts.blobs b
    WHERE b.server_id = ${serverId} AND b.sha256 IN (${sql.join(hashes.map(hash => sql`${hash}`), sql`, `)})
      AND EXISTS (SELECT 1 FROM app_artifacts.version_files vf WHERE vf.blob_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM app_artifacts.version_files vf
        JOIN app_artifacts.versions v ON v.id = vf.version_id
        JOIN app_artifacts.items i ON i.id = v.item_id
        WHERE vf.blob_id = b.id AND i.deleted_at IS NULL)
  `);
  return Number(delta.rows[0]!.bytes);
}

/** Reusing blobs kept only by deleted Artifacts makes them billable again.
 * Serialize that transition with new uploads until the version commits. */
export async function checkArtifactStorageReuse(tx: DatabaseTransaction, serverId: string, hashes: string[]): Promise<void> {
  if (!hashes.length) return;
  const entitlement = await getServerBillingEntitlement(tx, serverId);
  if (!entitlement.appsumo) return;
  await lockServerResourceInTransaction(tx, serverId, FILE_UPLOAD_QUOTA_LOCK_NAMESPACE, "retained-storage");
  const bytes = await restoredArtifactBytes(tx, serverId, hashes);
  if (!bytes) return;
  const month = billingUsageMonth(currentDate());
  const usage = await getUsageBytes(tx, serverId, month, true);
  const summary = summarize(entitlement, month, usage.usedBytes, usage.reservedBytes);
  if (bytes > summary.remainingBytes) throw new FileUploadQuotaExceededError(summary, bytes);
}

function summarize(entitlement: BillingEntitlementProjection, month: string, usedBytes: number, reservedBytes = 0, now = new Date()): FileUploadQuotaSummary {
  const { plan, appsumo } = entitlement;
  const limited = plan === "free" || Boolean(appsumo);
  const enforced = Boolean(appsumo) || (limited && !canUseProBillingFeatures(plan, now));
  const limitBytes = appsumo ? APPSUMO_PLAN_LIMITS[appsumo.tier].monthlyUploadBytes : limited ? FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES : -1;
  return {
    month,
    plan,
    ...(appsumo ? { appsumo } : {}),
    limited,
    enforced,
    limitBytes,
    usedBytes,
    reservedBytes: limited ? reservedBytes : 0,
    remainingBytes: limited ? Math.max(0, limitBytes - usedBytes - reservedBytes) : -1,
  };
}

export async function getFileUploadQuotaSummary(serverId: string, now = new Date()): Promise<FileUploadQuotaSummary> {
  const db = getDb();
  const month = billingUsageMonth(now);
  await refreshSubscriptionForServerIfStale(serverId, now);
  const entitlement = await getServerBillingEntitlement(db, serverId);
  const usage = await getUsageBytes(db, serverId, month, Boolean(entitlement.appsumo));
  return summarize(entitlement, month, usage.usedBytes, usage.reservedBytes, now);
}

/**
 * Throws FileUploadQuotaExceededError when `requestedBytes` would not fit in
 * what is left this month; reserves nothing. A refusal before any work (a
 * request's bytes counted up front): the reservation still decides.
 */
export async function assertFileUploadQuotaAvailable(serverId: string, requestedBytes: number, now = currentDate(), reusedHashes: readonly string[] = []): Promise<void> {
  const safeRequestedBytes = Math.max(0, Math.ceil(requestedBytes));
  if (safeRequestedBytes === 0 && !reusedHashes.length) return;
  const summary = await getFileUploadQuotaSummary(serverId, now);
  const restored = summary.appsumo ? await restoredArtifactBytes(getDb(), serverId, reusedHashes) : 0;
  const total = safeRequestedBytes + restored;
  if (summary.enforced && total > summary.remainingBytes) {
    throw new FileUploadQuotaExceededError(summary, total);
  }
}

export async function reserveFileUploadQuotaForSession<T>(
  serverId: string,
  requestedBytes: number,
  work: (tx: DatabaseTransaction, reservation: FileUploadQuotaReservation) => Promise<T>,
  now = currentDate(),
): Promise<T> {
  const safeRequestedBytes = Math.max(0, Math.ceil(requestedBytes));
  const month = billingUsageMonth(now);
  await refreshSubscriptionForServerIfStale(serverId, now);
  return withServerResourceLock(serverId, FILE_UPLOAD_QUOTA_LOCK_NAMESPACE, month, async (tx) => {
    const entitlement = await getServerBillingEntitlement(tx, serverId);
    if (entitlement.appsumo) {
      await lockServerResourceInTransaction(tx, serverId, FILE_UPLOAD_QUOTA_LOCK_NAMESPACE, "retained-storage");
    }
    const usage = await getUsageBytes(tx, serverId, month, Boolean(entitlement.appsumo));
    const summary = summarize(entitlement, month, usage.usedBytes, usage.reservedBytes, now);

    if (summary.enforced && safeRequestedBytes > summary.remainingBytes) {
      throw new FileUploadQuotaExceededError(summary, safeRequestedBytes);
    }

    if (summary.limited && safeRequestedBytes > 0) {
      await tx
        .insert(serverFileUploadUsageMonths)
        .values({
          serverId,
          month,
          usedBytes: 0,
          reservedBytes: safeRequestedBytes,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [serverFileUploadUsageMonths.serverId, serverFileUploadUsageMonths.month],
          set: {
            reservedBytes: sql`${serverFileUploadUsageMonths.reservedBytes} + ${safeRequestedBytes}`,
            updatedAt: new Date(),
          },
        });
    }

    const reservation = {
      serverId,
      month,
      bytes: safeRequestedBytes,
      limited: summary.limited,
    };
    return work(tx, reservation);
  });
}

export async function reserveFileUploadQuota(serverId: string, requestedBytes: number, now = new Date()): Promise<FileUploadQuotaReservation> {
  return reserveFileUploadQuotaForSession(serverId, requestedBytes, async (_tx, reservation) => reservation, now);
}

export async function withFileUploadQuotaReservationLock<T>(
  reservation: FileUploadQuotaReservation,
  work: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  return withServerResourceLock(
    reservation.serverId,
    FILE_UPLOAD_QUOTA_LOCK_NAMESPACE,
    reservation.month,
    work,
  );
}

export async function finalizeFileUploadQuotaReservationInTransaction(
  tx: DatabaseTransaction,
  reservation: FileUploadQuotaReservation,
): Promise<void> {
  if (!reservation.limited || reservation.bytes <= 0) return;
  await tx
    .update(serverFileUploadUsageMonths)
    .set({
      usedBytes: sql`${serverFileUploadUsageMonths.usedBytes} + ${reservation.bytes}`,
      reservedBytes: sql`GREATEST(${serverFileUploadUsageMonths.reservedBytes} - ${reservation.bytes}, 0)`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(serverFileUploadUsageMonths.serverId, reservation.serverId),
      eq(serverFileUploadUsageMonths.month, reservation.month),
    ));
}

export async function releaseFileUploadQuotaReservationInTransaction(
  tx: DatabaseTransaction,
  reservation: FileUploadQuotaReservation,
): Promise<void> {
  if (!reservation.limited || reservation.bytes <= 0) return;
  await tx
    .update(serverFileUploadUsageMonths)
    .set({
      reservedBytes: sql`GREATEST(${serverFileUploadUsageMonths.reservedBytes} - ${reservation.bytes}, 0)`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(serverFileUploadUsageMonths.serverId, reservation.serverId),
      eq(serverFileUploadUsageMonths.month, reservation.month),
    ));
}

/**
 * finalizeFileUploadQuotaReservationInTransaction in the caller's
 * transaction, under the reservation's lock taken there: the bytes become
 * used exactly when the caller's write commits (object files: with the row
 * that names them).
 */
export async function finalizeFileUploadQuotaReservationWith(
  tx: DatabaseTransaction,
  reservation: FileUploadQuotaReservation,
): Promise<void> {
  if (!reservation.limited || reservation.bytes <= 0) return;
  await lockServerResourceInTransaction(tx, reservation.serverId, FILE_UPLOAD_QUOTA_LOCK_NAMESPACE, reservation.month);
  await finalizeFileUploadQuotaReservationInTransaction(tx, reservation);
}

/**
 * Give `bytes` counted as used in `month` back to `serverId`, in the caller's
 * transaction under that month's lock (never below 0). The caller makes it
 * once per upload: object files refund in the statement that lets the
 * upload go, conditioned on its state (services/objectFiles.ts sweep).
 */
export async function refundFileUploadQuotaWith(tx: DatabaseExecutor, serverId: string, month: string, bytes: number): Promise<void> {
  const safeBytes = Math.max(0, Math.floor(bytes));
  if (safeBytes === 0) return;
  await lockServerResourceInTransaction(tx, serverId, FILE_UPLOAD_QUOTA_LOCK_NAMESPACE, month);
  await tx
    .update(serverFileUploadUsageMonths)
    .set({
      usedBytes: sql`GREATEST(${serverFileUploadUsageMonths.usedBytes} - ${safeBytes}, 0)`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(serverFileUploadUsageMonths.serverId, serverId),
      eq(serverFileUploadUsageMonths.month, month),
    ));
}

export async function finalizeFileUploadQuotaReservation(reservation: FileUploadQuotaReservation): Promise<void> {
  await withFileUploadQuotaReservationLock(reservation, async (tx) => {
    await finalizeFileUploadQuotaReservationInTransaction(tx, reservation);
  });
}

export async function releaseFileUploadQuotaReservation(reservation: FileUploadQuotaReservation): Promise<void> {
  await withFileUploadQuotaReservationLock(reservation, async (tx) => {
    await releaseFileUploadQuotaReservationInTransaction(tx, reservation);
  });
}

export async function withFileUploadQuota<T>(
  serverId: string,
  requestedBytes: number,
  work: () => Promise<T>,
  now = new Date(),
): Promise<T> {
  const reservation = await reserveFileUploadQuota(serverId, requestedBytes, now);
  try {
    const result = await work();
    await finalizeFileUploadQuotaReservation(reservation);
    return result;
  } catch (err) {
    await releaseFileUploadQuotaReservation(reservation);
    throw err;
  }
}
