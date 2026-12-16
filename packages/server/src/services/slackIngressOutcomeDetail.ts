/**
 * Why a verified Slack receipt was discarded or isolated, without its body.
 * Recorded on the receipt row so an operator can tell a person's message from
 * a metadata callback without decrypting (or, for discards, without the
 * payload at all: discarding erases it). Identifiers, names and text are never
 * copied here; actor kind is what the payload claims, not the directory.
 */
import type { SlackMessageShapeFailure } from "./slackVerifiedIngressNormalize";
import type { SlackClassifiedDiscardReason, SlackPairDiscardReason, SlackUnrecognizedEventReason } from "./slackVerifiedIngressWorker";

export type SlackIngressActorKind = "person" | "bot" | "unknown";

/** The decision branch behind an outcome reason; a reason alone names its own branch. */
export type SlackIngressRule = SlackClassifiedDiscardReason | SlackUnrecognizedEventReason | SlackMessageShapeFailure
  | "authority_partition" | "payload_unreadable" | "author_grace" | "event_type_unsupported"
  | "message_subtype_unsupported" | "changed_message_subtype_unsupported" | "changed_message_unchanged"
  | "message_sender_and_text_missing" | "reaction_shape_invalid" | "actor_id_invalid" | "conversation_missing"
  | "bot_event_not_message" | SlackPairDiscardReason
  /** Quarantined before outcome_detail existed; described later from its payload. */
  | "recorded_before_detail";

/**
 * What a receipt quarantined as invalid_event_shape before v1.64.0 holds
 * (#botiverse-raft-IM-bridge:#93). `broadcast_echo_person` is the only branch
 * a later redelivery may consider: the echo of a person's "Also send to
 * channel" reply, whose thread_broadcast was discarded then.
 */
export type SlackEchoRecoveryBranch = "broadcast_echo_person" | "broadcast_echo_bot" | "broadcast_echo_no_sender"
  | "broadcast_echo_unparseable" | "metadata_change_other" | "changed_message_notice" | "changed_message_edit"
  | "not_message_changed" | "payload_unreadable";

export type SlackEchoRecoveryDetail = {
  schema: "slack-echo-recovery.v1";
  branch: SlackEchoRecoveryBranch;
  wouldRedeliver: boolean;
  classifiedAt: string;
};

export type SlackIngressOutcomeDetail = {
  schema: "slack-ingress-outcome.v1";
  rule: SlackIngressRule;
  /** Slack `event.type`, or null when the payload could not be read. */
  eventType: string | null;
  /** The outer `event.subtype`. */
  subtype: string | null;
  /** `message.subtype` of a `message_changed`, `previous_message.subtype` of a `message_deleted`. */
  innerSubtype: string | null;
  actorKind: SlackIngressActorKind;
  /** Set when a receipt once quarantined as invalid_event_shape would now be
   * discarded for this reason, and went back to quarantine instead. */
  retainedDiscard?: SlackClassifiedDiscardReason | SlackPairDiscardReason;
  /** The #93 recovery's stage-1 classification. */
  recovery?: SlackEchoRecoveryDetail;
};

/**
 * Why a delivered message's files did not come over (#botiverse-raft-IM-bridge:#92), recorded on its receipt under
 * `outcome_detail.attachments` while the message waits for them and once it lands without them. Merged on top of
 * whatever the receipt already holds (a replayed or redelivered receipt keeps its discard detail and `recovery`).
 * Metadata only: Slack file ids, reason codes and counts, never a file's name or content.
 */
export type SlackIngressAttachmentOutcome = {
  schema: "slack-ingress-attachments.v1";
  /** The normalized event this describes (an operator replay materializes a new one, which starts afresh). */
  inboundEventId: string;
  /** Failed attempts to set up the files' transfer; null when that step never failed. */
  prepare: { failures: number; firstFailedAt: string; lastReason: string } | null;
  /** Files the delivered message went without; empty while it waits, or when they came over after all. */
  unavailable: { providerFileId: string; reason: string; attempts: number }[];
};

/** What a receipt's `outcome_detail` holds: a discard/isolation detail, a delivered message's files, or both. */
export type SlackIngressReceiptDetail =
  | (SlackIngressOutcomeDetail & { attachments?: SlackIngressAttachmentOutcome })
  | { schema?: never; attachments: SlackIngressAttachmentOutcome };

const SLUG = /^[a-z][a-z0-9_]{0,63}$/u;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Provider-chosen strings are kept only when they look like Slack's own enum values. */
function slug(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && SLUG.test(value) ? value : "unrecognized";
}

function actorKind(body: Record<string, unknown> | null): SlackIngressActorKind {
  if (!body) return "unknown";
  if (body.bot_id != null || body.app_id != null || body.bot_profile != null || body.subtype === "bot_message") return "bot";
  // Slackbot authors system notices such as a deleted parent's tombstone.
  if (body.user === "USLACKBOT") return "bot";
  return typeof body.user === "string" && body.user.trim() ? "person" : "unknown";
}

/** Describe a verified envelope for its receipt. Never reads text or identifiers into the result. */
export function describeSlackIngressOutcome(envelope: unknown, rule: SlackIngressRule): SlackIngressOutcomeDetail {
  const event = record(record(envelope)?.event);
  if (!event) return { schema: "slack-ingress-outcome.v1", rule, eventType: null, subtype: null, innerSubtype: null, actorKind: "unknown" };
  const inner = event.subtype === "message_changed" ? record(event.message)
    : event.subtype === "message_deleted" ? record(event.previous_message) : null;
  return { schema: "slack-ingress-outcome.v1", rule, eventType: slug(event.type), subtype: slug(event.subtype),
    innerSubtype: inner ? slug(inner.subtype) : null, actorKind: actorKind(inner ?? event) };
}
