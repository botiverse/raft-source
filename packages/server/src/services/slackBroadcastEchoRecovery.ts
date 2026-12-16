/**
 * Recovery of Slack "Also send to channel" replies lost before v1.64.0
 * (#botiverse-raft-IM-bridge:#93). Such a reply reached us twice: its
 * `thread_broadcast` was discarded as an unsupported subtype and its
 * `message_changed` echo, whose inner message is the reply, was quarantined as
 * `invalid_event_shape` with its payload. The echo is the only copy left.
 *
 * The set is closed: only receipts quarantined as `invalid_event_shape` with
 * `held_at` before the v1.64.0 deploy (SLACK_ECHO_RECOVERY_CUTOFF). Nothing
 * after it is a candidate, whatever its shape.
 *
 * Stage 1 (always on): the ingress worker classifies each candidate into
 * `outcome_detail.recovery` from its payload, metadata only, and delivers
 * nothing (classifyQuarantinedSlackEchoes).
 * Stage 2 (redelivery) is not here: it waits for a read model that keeps a
 * late reply from counting unread, and for a check against Slack that the
 * reply still exists unedited (#93, Tenny 6789a2ad).
 */
import { and, asc, eq, lt, notInArray, sql } from "drizzle-orm";
import type { Database } from "../db/index";
import { slackVerifiedIngressEvents, slackVerifiedIngressPartitions } from "../db/schema";
import { describeSlackIngressOutcome, type SlackEchoRecoveryBranch, type SlackEchoRecoveryDetail,
  type SlackIngressReceiptDetail } from "./slackIngressOutcomeDetail";
import { openVerifiedSlackEnvelope, type SlackVerifiedIngressAad,
  type SlackVerifiedIngressPayloadCrypto } from "./slackVerifiedIngressContracts";
import { isSlackMetadataOnlyChange, readVerifiedSlackMessage, SLACK_CONTENT_MESSAGE_SUBTYPES } from "./slackVerifiedIngressNormalize";
import { withSlackIngressProtocol } from "./slackVerifiedIngressRollout";

/** Backend v1.64.0 (c1bdc8ae) went live: from then on echoes are discarded and replies delivered. */
export const SLACK_ECHO_RECOVERY_CUTOFF = new Date("2026-12-12T10:06:57.000Z");

type Envelope = Record<string, unknown>;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Which recovery branch a verified envelope is in. Pure; reads no text into the result. */
export function classifySlackBroadcastEcho(envelope: unknown): { branch: SlackEchoRecoveryBranch; wouldRedeliver: boolean } {
  const branch = (value: SlackEchoRecoveryBranch) => ({ branch: value, wouldRedeliver: value === "broadcast_echo_person" });
  const event = record(record(envelope)?.event);
  const inner = record(event?.message);
  if (event?.type !== "message" || event.subtype !== "message_changed" || !inner) return branch("not_message_changed");
  if (!isSlackMetadataOnlyChange(envelope)) return branch("changed_message_edit");
  if (inner.subtype !== "thread_broadcast") {
    return branch(inner.subtype === undefined || (typeof inner.subtype === "string" && SLACK_CONTENT_MESSAGE_SUBTYPES.includes(inner.subtype))
      ? "metadata_change_other" : "changed_message_notice");
  }
  if (inner.bot_id != null || inner.app_id != null || inner.bot_profile != null || inner.user === "USLACKBOT") return branch("broadcast_echo_bot");
  if (typeof inner.user !== "string" || !inner.user.trim()) return branch("broadcast_echo_no_sender");
  const reply = readVerifiedSlackMessage(unwrap(envelope as Envelope, event, inner));
  if ("failure" in reply || !reply.providerThreadId || reply.providerEditedTs) return branch("broadcast_echo_unparseable");
  return branch("broadcast_echo_person");
}

function unwrap(envelope: Envelope, event: Record<string, unknown>, inner: Record<string, unknown>): Envelope {
  // The reply as Slack's own thread_broadcast callback carries it: the inner
  // message in the echo's channel. Same ts (the Slack message id), same thread.
  return { ...envelope, event: { ...inner, type: "message", channel: event.channel } };
}

const candidate = () => and(
  eq(slackVerifiedIngressPartitions.partitionKind, "conversation"),
  eq(slackVerifiedIngressEvents.state, "quarantined"),
  eq(slackVerifiedIngressEvents.outcomeReason, "invalid_event_shape"),
  lt(slackVerifiedIngressEvents.heldAt, SLACK_ECHO_RECOVERY_CUTOFF),
);

/**
 * Stage 1, one bounded batch: describe unclassified candidates from their
 * payload into `outcome_detail.recovery`. Delivers nothing and changes nothing
 * else on the receipt (state, reason, held_at, payload). Idempotent: a
 * classified receipt is never selected again. A receipt whose key service read
 * fails is skipped (listed in `unavailable`) for the caller to exclude from its
 * next batch, so it cannot hold up the others.
 */
export async function classifyQuarantinedSlackEchoes(input: {
  db: Database; crypto: SlackVerifiedIngressPayloadCrypto; registrationId: string;
  environment: "test" | "production"; now: Date; limit?: number; excludeIds?: readonly string[];
}): Promise<{ selected: number; classified: number; unavailable: string[] }> {
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isFinite(input.now.getTime())) {
    throw new Error("Invalid Slack echo recovery classification");
  }
  const rows = await input.db.select({ event: slackVerifiedIngressEvents, partition: slackVerifiedIngressPartitions })
    .from(slackVerifiedIngressEvents).innerJoin(slackVerifiedIngressPartitions,
      eq(slackVerifiedIngressPartitions.id, slackVerifiedIngressEvents.partitionId))
    .where(and(candidate(), eq(slackVerifiedIngressPartitions.appRegistrationId, input.registrationId),
      eq(slackVerifiedIngressPartitions.environment, input.environment),
      sql`(${slackVerifiedIngressEvents.outcomeDetail} -> 'recovery') IS NULL`,
      input.excludeIds?.length ? notInArray(slackVerifiedIngressEvents.id, [...input.excludeIds]) : undefined))
    .orderBy(asc(slackVerifiedIngressEvents.heldAt), asc(slackVerifiedIngressEvents.id)).limit(limit);
  let classified = 0;
  const unavailable: string[] = [];
  for (const { event, partition } of rows) {
    let envelope: Envelope | undefined;
    if (event.encryptedPayload && event.envelopeKeyId) {
      const aad: SlackVerifiedIngressAad = { purpose: "slack-verified-ingress", version: 1,
        registrationId: event.appRegistrationId, environment: partition.environment, providerAppId: event.providerAppId,
        providerAuthorityId: partition.providerAuthorityId, providerEventId: event.providerEventId,
        providerConversationId: partition.providerConversationId };
      const opened = await openVerifiedSlackEnvelope(input.crypto, { encryptedPayload: event.encryptedPayload,
        envelopeKeyId: event.envelopeKeyId, aad });
      if (opened.kind === "unavailable") { unavailable.push(event.id); continue; }
      if (opened.kind === "verified") envelope = opened.envelope;
    }
    const { branch, wouldRedeliver } = envelope ? classifySlackBroadcastEcho(envelope)
      : { branch: "payload_unreadable" as const, wouldRedeliver: false };
    const recovery: SlackEchoRecoveryDetail = { schema: "slack-echo-recovery.v1", branch, wouldRedeliver,
      classifiedAt: input.now.toISOString() };
    // Keep whatever the receipt already holds (a delivered message's `attachments`, #92); describe the event only
    // when no discard/isolation detail was recorded yet.
    const was = event.outcomeDetail;
    const detail: SlackIngressReceiptDetail = was?.schema === "slack-ingress-outcome.v1" ? { ...was, recovery }
      : { ...was, ...describeSlackIngressOutcome(envelope, envelope ? "recorded_before_detail" : "payload_unreadable"), recovery };
    // A single-row annotation: it takes only this row's lock and leaves
    // updated_at alone, so retention and replay see the receipt unchanged.
    const written = await withSlackIngressProtocol({ db: input.db, purpose: "settle", run: tx => tx.update(slackVerifiedIngressEvents)
      .set({ outcomeDetail: detail }).where(and(eq(slackVerifiedIngressEvents.id, event.id),
        eq(slackVerifiedIngressEvents.state, "quarantined"), eq(slackVerifiedIngressEvents.outcomeReason, "invalid_event_shape"),
        eq(slackVerifiedIngressEvents.heldAt, event.heldAt!), sql`(${slackVerifiedIngressEvents.outcomeDetail} -> 'recovery') IS NULL`))
      .returning({ id: slackVerifiedIngressEvents.id }) });
    if (written.length) classified++;
  }
  return { selected: rows.length, classified, unavailable };
}

/**
 * The stage-1 table for approval, read-only (run it on a replica): per
 * recovery branch and in total, how many candidate receipts, on how many Raft
 * servers (any pair of their Slack channel, current or past) and Slack
 * channels, the earliest and latest `held_at`, and when quarantine retention
 * erases the first of them (earliest `held_at` + 30 days). `unclassified`:
 * stage 1 has not reached them yet. Metadata only: no text, no people.
 * docs/operations/slack-bridge-production-app.md carries the same text.
 */
export const SLACK_ECHO_RECOVERY_SUMMARY_SQL = `WITH candidates AS (
  SELECT e.id, e.held_at, e.partition_id,
    COALESCE(e.outcome_detail -> 'recovery' ->> 'branch', 'unclassified') AS branch
  FROM slack_verified_ingress_events e
  JOIN slack_verified_ingress_partitions p ON p.id = e.partition_id
  WHERE p.partition_kind = 'conversation' AND e.state = 'quarantined'
    AND e.outcome_reason = 'invalid_event_shape' AND e.held_at < '${SLACK_ECHO_RECOVERY_CUTOFF.toISOString()}'
), servers AS (
  SELECT DISTINCT p.id AS partition_id, b.server_id
  FROM slack_verified_ingress_partitions p
  JOIN external_app_installs i ON i.registration_id::text = p.app_registration_id
    AND i.provider_authority_id = p.provider_authority_id
  JOIN external_channel_bindings b ON b.install_id = i.id AND b.provider_conversation_id = p.provider_conversation_id
  WHERE p.id IN (SELECT partition_id FROM candidates)
)
SELECT CASE WHEN GROUPING(c.branch) = 1 THEN 'all' ELSE c.branch END AS branch,
  count(DISTINCT c.id)::int AS receipts,
  count(DISTINCT s.server_id)::int AS servers,
  count(DISTINCT c.partition_id)::int AS channels,
  min(c.held_at) AS earliest_held_at,
  max(c.held_at) AS latest_held_at,
  min(c.held_at) + interval '720 hours' AS earliest_expires_at
FROM candidates c LEFT JOIN servers s ON s.partition_id = c.partition_id
GROUP BY GROUPING SETS ((c.branch), ())
ORDER BY GROUPING(c.branch), c.branch;`;

export type SlackEchoRecoverySummaryRow = {
  branch: SlackEchoRecoveryBranch | "unclassified" | "all"; receipts: number; servers: number; channels: number;
  earliestHeldAt: string | null; latestHeldAt: string | null; earliestExpiresAt: string | null;
};

/**
 * Per UTC day, how many receipts a redelivery could still need (classified
 * `wouldRedeliver`, or not classified yet) lose their payload to quarantine
 * retention that day. Read-only, metadata only; the docs carry the same text.
 */
export const SLACK_ECHO_RECOVERY_EXPIRY_SQL = `SELECT ((e.held_at + interval '720 hours') AT TIME ZONE 'UTC')::date::text AS expires_on,
  count(*) FILTER (WHERE e.outcome_detail -> 'recovery' ->> 'wouldRedeliver' = 'true')::int AS would_redeliver,
  count(*) FILTER (WHERE e.outcome_detail -> 'recovery' IS NULL)::int AS unclassified
FROM slack_verified_ingress_events e
JOIN slack_verified_ingress_partitions p ON p.id = e.partition_id
WHERE p.partition_kind = 'conversation' AND e.state = 'quarantined'
  AND e.outcome_reason = 'invalid_event_shape' AND e.held_at < '${SLACK_ECHO_RECOVERY_CUTOFF.toISOString()}'
  AND (e.outcome_detail -> 'recovery' IS NULL OR e.outcome_detail -> 'recovery' ->> 'wouldRedeliver' = 'true')
GROUP BY 1
ORDER BY 1;`;

export type SlackEchoRecoveryExpiryRow = { expiresOn: string; wouldRedeliver: number; unclassified: number };

export async function readSlackEchoRecoverySummary(db: Database): Promise<SlackEchoRecoverySummaryRow[]> {
  const result = await db.execute(sql.raw(SLACK_ECHO_RECOVERY_SUMMARY_SQL));
  const iso = (value: unknown) => value == null ? null : new Date(value as string | Date).toISOString();
  return (result.rows as Record<string, unknown>[]).map(row => ({ branch: row.branch as SlackEchoRecoverySummaryRow["branch"],
    receipts: Number(row.receipts), servers: Number(row.servers), channels: Number(row.channels),
    earliestHeldAt: iso(row.earliest_held_at), latestHeldAt: iso(row.latest_held_at),
    earliestExpiresAt: iso(row.earliest_expires_at) }));
}

export async function readSlackEchoRecoveryExpiry(db: Database): Promise<SlackEchoRecoveryExpiryRow[]> {
  const result = await db.execute(sql.raw(SLACK_ECHO_RECOVERY_EXPIRY_SQL));
  return (result.rows as Record<string, unknown>[]).map(row => ({ expiresOn: String(row.expires_on),
    wouldRedeliver: Number(row.would_redeliver), unclassified: Number(row.unclassified) }));
}
