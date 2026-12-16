import { sql, type SQL } from "drizzle-orm";
import { ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES, messageCountsAsUnreadActivity } from "@botiverse/raft-shared";
import { messageMentions, messages } from "../db/schema";
import { messageVisibleToPeopleSql } from "./systemMessageBornReadRegistry";

/**
 * THE rule for "is this persisted message unread for this receiver", on the
 * application side. It is the per-row half of the unified inbox chain's unread
 * predicate (rw_inbox_normal_v5, infra/risingwave/sql/075-inbox-cursor-decouple.sql):
 *
 *   NOT (sender = receiver)
 *   AND NOT COALESCE(message_type = 'system' AND causal_actor = receiver, FALSE)
 *   AND (system_subtype IS NULL OR system_subtype NOT IN <noise subtypes>)
 *
 * and, on Postgres reads and live transports, `counts_unread` (false for a
 * `skip` notice and, where system_messages_history_only is on, a
 * `history-only` one). RisingWave's live generation (075/078) does not read
 * it; the 081 generation does, with quiet_for_people and agent_only for a
 * person (rw_inbox_normal_jcm_v1 and the other arms on rw_message_target_v5,
 * rw_followed_threads_v6; infra/risingwave/sql/081-computed-joint-members,
 * #raft-architecture:#76). A personal mention overrides the born-read, noise
 * and counts_unread exclusions (in RisingWave: the mention arm).
 *
 * (the read cursor / join boundary half lives in the chain and read positions).
 *
 * Every transport that hands a message to a receiver must agree with it: live
 * agent delivery (managed `agent:deliver` and the external inbox signal that
 * drives the notice push), the inbox fact rows, and the external pull. A message
 * the inbox considers born-read for a receiver (it caused it: "@X joined / was
 * added" by X itself) or noise must never wake that receiver or appear in its
 * notice, because its pull (`/events`) will never return it.
 */

/**
 * System subtypes that are never unread for anyone: the shared pair
 * (ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES), pinned to exactly the `skip`
 * producers of the born-read registry by systemMessageBornReadRegistry.test.ts
 * and to the chain SQL's literal list by internalAgentApi.inboxEligibility.test.ts.
 * Kept for rows written before `counts_unread` (default true).
 */
export const INBOX_NOISE_SYSTEM_SUBTYPES: readonly string[] = [...ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES].sort();

/**
 * The half of the rule that depends only on the reader's kind, as SQL over a
 * `messages` alias (shared messageCountsAsUnreadActivity): counts_unread, not
 * a noise subtype, and for a person (`"user"`) not an agents-only kind
 * (messageVisibleToPeopleSql) and not quiet for people (quiet_for_people,
 * step 2c). Every Postgres unread read uses this one definition; for people
 * it is the kind half of THE people predicate (peopleActivityMessageSql).
 * Agents' reads never read quiet_for_people.
 *
 * `mentionedReceiver`: a counts_unread=false row still counts for a receiver
 * it personally mentions (a history-only notice's subject), for reads where
 * that receiver can be one (an agent's own-send cursor advance).
 */
export function messageCountsAsUnreadActivitySql(
  messageAlias: SQL,
  readerType: InboxReceiver["type"],
  mentionedReceiver?: { type: InboxReceiver["type"]; id: string },
): SQL {
  const m = messageAlias;
  // A person's half also reads quiet_for_people (step 2c); an agent's never does.
  const kindCounts = readerType === "user" ? sql`(${m}.counts_unread AND NOT ${m}.quiet_for_people)` : sql`${m}.counts_unread`;
  const countsUnread = mentionedReceiver
    ? sql`(${kindCounts} OR EXISTS (
        SELECT 1 FROM message_mentions mm
        WHERE mm.message_id = ${m}.id
          AND mm.target_type = ${mentionedReceiver.type} AND mm.target_id = ${mentionedReceiver.id}::uuid
          AND (mm.notifiable_at_send OR mm.notified_at IS NOT NULL)
      ))`
    : kindCounts;
  const forPeople = readerType === "user" ? sql` AND ${messageVisibleToPeopleSql(sql`${m}.system_subtype`)}` : sql``;
  return sql`(${countsUnread} AND (${m}.system_subtype IS NULL OR ${m}.system_subtype NOT IN (${sql.join(INBOX_NOISE_SYSTEM_SUBTYPES.map((subtype) => sql`${subtype}`), sql`, `)}))${forPeople})`;
}

export type InboxReceiver = { type: "user" | "agent"; id: string };

export const VOICE_CALL_RECORD_SEND_KEY_PREFIX = "voice-call:";
export const VOICE_CALL_RECORD_SEND_KEY_SUFFIX = ":record";

/**
 * Agent-projection-only prefix prepended when delivering a completed voice
 * call record back to the agent's main session (#wg-call:#1). Never stored in
 * `messages.content` or shown to humans.
 */
export const VOICE_CALL_RECORD_AGENT_PREFIX =
  "[Voice call ended. The voice model spoke in your name below — these are not your own words. "
  + "Review this record (or read the attached transcript) to fold relevant context into your memory, "
  + "and verify before acting on or correcting anything promised during the call. "
  + "Do not reply merely to acknowledge.]";

/** The message columns the rule reads (a `messages` row satisfies it). */
export type InboxEligibilityMessage = {
  senderType: string;
  senderId: string;
  messageType?: "chat" | "system" | null;
  causalActorType?: string | null;
  causalActorId?: string | null;
  systemSubtype?: string | null;
  /** `messages.counts_unread`; absent (an older or synthetic row) counts. */
  countsUnread?: boolean | null;
  /** `messages.voice_call_id`: set on voice-call posts in an agent's name. */
  voiceCallId?: string | null;
  /** `messages.agent_send_key`: `voice-call:<id>:record` marks the call's final record. */
  agentSendKey?: string | null;
  /** `messages.quiet_for_people`; read for a person only; absent counts. */
  quietForPeople?: boolean | null;
};

/**
 * #wg-call:#1: a completed voice call's record is posted in the agent's name
 * (`senderType="agent"`, `senderId=agentId`, `voiceCallId`,
 * `agentSendKey="voice-call:<id>:record"`), but the voice model wrote it — not
 * the agent's main session. Unlike normal agent sends (and unlike `tell_user` /
 * late `ask_agent`), it counts as unread for that agent on the Postgres and
 * live-delivery paths so the main session reconciles what happened on the call.
 *
 * Known RisingWave gap (#wg-call:#2, scheduled after RW081): `rw_message_target_v3`
 * does not project `voice_call_id` / `agent_send_key` and `rw_inbox_normal_v5` /
 * `rw_inbox_normal_jcm_v1` filter `NOT (sender = receiver)`. An agent that is
 * stopped mid-call or whose Computer drops and misses live delivery will not get
 * an unread row from `rw_agent_inbox_v7` on restart unless that DM also has
 * another unread message from someone else; the record itself stays in DM history.
 */
export function isVoiceCallRecordForAgent(
  message: Pick<InboxEligibilityMessage, "senderType" | "senderId" | "voiceCallId" | "agentSendKey">,
  receiver: InboxReceiver,
): boolean {
  return receiver.type === "agent"
    && message.senderType === "agent"
    && message.senderId === receiver.id
    && Boolean(message.voiceCallId)
    && typeof message.agentSendKey === "string"
    && message.agentSendKey.startsWith(VOICE_CALL_RECORD_SEND_KEY_PREFIX)
    && message.agentSendKey.endsWith(VOICE_CALL_RECORD_SEND_KEY_SUFFIX);
}

export function isMessageUnreadEligibleForReceiver(
  message: InboxEligibilityMessage,
  receiver: InboxReceiver,
  opts: {
    /**
     * The receiver holds a notifiable personal mention on this message. The
     * chain's mention arm (rw_inbox_mention_v6) counts it unread regardless of
     * the born-read / noise exclusions, so they do not apply to it.
     */
    personallyMentioned?: boolean;
  } = {},
): boolean {
  if (
    message.senderType === receiver.type
    && message.senderId === receiver.id
    && !isVoiceCallRecordForAgent(message, receiver)
  ) return false;
  if (opts.personallyMentioned) return true;
  // NULL causal actor / message type means no exclusion applies (chain NULL rule).
  if (
    message.messageType === "system"
    && message.causalActorType === receiver.type
    && message.causalActorId === receiver.id
  ) return false;
  return messageCountsAsUnreadActivity(message, receiver.type);
}

/** The same rule as a SQL condition over `messages` (Postgres reads). */
export function messageUnreadEligibleForReceiverSql(receiver: InboxReceiver): SQL {
  const selfRule = receiver.type === "agent"
    ? sql`(NOT (${messages.senderType} = ${receiver.type} AND ${messages.senderId} = ${receiver.id})
      OR (${messages.senderType} = 'agent'
        AND ${messages.senderId} = ${receiver.id}
        AND ${messages.voiceCallId} IS NOT NULL
        AND ${messages.agentSendKey} LIKE 'voice-call:%:record'))`
    : sql`NOT (${messages.senderType} = ${receiver.type} AND ${messages.senderId} = ${receiver.id})`;
  return sql`(${selfRule}
    AND (
      EXISTS (
        SELECT 1 FROM ${messageMentions}
        WHERE ${messageMentions.messageId} = ${messages.id}
          AND ${messageMentions.targetType} = ${receiver.type} AND ${messageMentions.targetId} = ${receiver.id}
          AND (${messageMentions.notifiableAtSend} OR ${messageMentions.notifiedAt} IS NOT NULL)
      )
      OR (
        NOT COALESCE(${messages.messageType} = 'system' AND ${messages.causalActorType} = ${receiver.type} AND ${messages.causalActorId} = ${receiver.id}, FALSE)
        AND ${messageCountsAsUnreadActivitySql(sql`${messages}`, receiver.type)}
      )
    ))`;
}

/**
 * Task v2: what a task conversation's human-facing unread counts — "N new" on
 * its Activity row, the followed list and the sidebar — on the same basis as
 * its reply count: chat messages from people and agents, not the lifecycle
 * lines (system messages: status moves, assignment receipts). Applied on top of
 * the cursor and own-send halves of the rule above, so "new" never exceeds the
 * replies. RisingWave: rw_task_conversation_unread_v1
 * (infra/risingwave/sql/078-task-conversations.sql). Web live increment:
 * applyTaskConversationReply (packages/web/src/store/socketBridge.ts).
 *
 * Deliberately NOT part of isMessageUnreadEligibleForReceiver: agent delivery
 * and the inbox facts keep the transport rule (an agent is still woken by a
 * status change it did not cause), and personal attention is separate — a
 * mention on a lifecycle line (the assignment notice) still reaches the
 * assignee through the mention arm and its inbox fact.
 */
export function countsTowardTaskConversationUnread(message: Pick<InboxEligibilityMessage, "messageType">): boolean {
  return message.messageType == null || message.messageType === "chat";
}

/**
 * countsTowardTaskConversationUnread as a SQL condition over a `messages` alias,
 * guarded by whether the row is a task conversation (`isTaskConversation`): a
 * thread or channel row keeps every eligible message.
 */
export function taskConversationUnreadMessageSql(messageAlias: SQL, isTaskConversation: SQL): SQL {
  return sql`(NOT (${isTaskConversation}) OR ${messageAlias}.message_type = 'chat')`;
}

/**
 * The canonical Postgres Activity read's unread rule (getInboxItems: search,
 * guest access, forced reads) for one message on one of a user's rows, as a SQL
 * condition over a `messages` alias. It counts toward the row's `unreadCount`,
 * the first unread anchor and the active unread total when it is after the read
 * cursor (the caller's half) and:
 *
 * - not the user's own message;
 * - not a system message the user caused, and one that counts as unread
 *   activity (messageCountsAsUnreadActivitySql: counts_unread, not a noise
 *   subtype), on every row kind;
 * - before the row's mute boundary (`muteFromSeq`; NULL = no boundary): in a
 *   muted conversation a later message does not count, a mention of the user
 *   included (it lights the @ through inboxPersonalMentionSql instead);
 * - on a task conversation, a chat message (taskConversationUnreadMessageSql).
 *
 * SYNC REQUIRED with the RisingWave unread_count FILTER
 * (infra/risingwave/sql/075-inbox-cursor-decouple.sql rw_inbox_normal_v5 and
 * the rw_inbox_muted_prefix_v2 boundary; 078-task-conversations.sql
 * rw_task_conversation_unread_v1) and the shared predicate
 * (packages/shared/src/activityUnreadPredicate.ts). Both SQL rules run the
 * activity-row predicate contract cases
 * (activityUnreadPredicate.contractCases.test.ts).
 */
export function inboxRowMessageCountsUnreadSql(opts: {
  message: SQL;
  userId: string;
  muteFromSeq: SQL;
  isTaskConversation: SQL;
}): SQL {
  const m = opts.message;
  return sql`(NOT (${m}.sender_type = 'user' AND ${m}.sender_id = ${opts.userId})
    AND NOT COALESCE(${m}.message_type = 'system' AND ${m}.causal_actor_type = 'user' AND ${m}.causal_actor_id = ${opts.userId}, FALSE)
    AND ${messageCountsAsUnreadActivitySql(m, "user")}
    AND (${opts.muteFromSeq} IS NULL OR ${m}.seq < ${opts.muteFromSeq})
    AND ${taskConversationUnreadMessageSql(m, opts.isTaskConversation)})`;
}

/**
 * The canonical Postgres Activity read's @ rule, as a SQL condition over a
 * `message_mentions` alias: a notifying personal mention of the user (notifiable
 * at send, or notified later). Neither the mute nor the system exclusions of
 * inboxRowMessageCountsUnreadSql apply: a mention in a muted conversation, or on
 * a system line the user caused, still lights the @. The caller adds the read
 * cursor / done boundary and the row's channel. SYNC REQUIRED with
 * rw_inbox_mention_v7 (infra/risingwave/sql/078-task-conversations.sql).
 */
export function inboxPersonalMentionSql(mention: SQL, userId: string): SQL {
  return sql`(${mention}.target_type = 'user' AND ${mention}.target_id = ${userId}::uuid
    AND (${mention}.notifiable_at_send OR ${mention}.notified_at IS NOT NULL))`;
}

/**
 * Step 2c (raft-design #1440; Tenny's one-predicate condition): THE people
 * predicate for a message on one of a person's Activity rows, as SQL over a
 * `messages` alias. A message is activity for the person, so it can move the
 * row (time, position), be its preview and bring back a Done row, when it is:
 *
 * - the person's own message; or
 * - a personal mention of them (notifiable at send, or notified later); or
 * - of a kind that counts as unread for people, read or not
 *   (messageCountsAsUnreadActivitySql "user":
 *   counts_unread AND NOT quiet_for_people AND NOT agent_only, not a noise
 *   subtype).
 *
 * A quiet line (a task lifecycle line where task_lines_quiet_for_people_v0 is
 * on) is therefore none of these for everyone it does not mention; a status
 * marker updates in place regardless. Agents' rows never use it.
 *
 * Mirrored by the shared peopleActivityRowMessage (web's live path) and, in
 * RisingWave, by the people views' shared SQL fragment (Ray). The parity is
 * pinned by peopleActivityPredicate.test.ts (this SQL and the TypeScript on
 * the same rows).
 */
export function peopleActivityMessageSql(messageAlias: SQL, userId: string): SQL {
  const m = messageAlias;
  // Written cheapest-first: in a `FILTER (WHERE ...)` the order decides what
  // runs, so the message_mentions probe is reached only for the rows the kind
  // half rejects (quiet, history-only, agents-only, noise).
  return sql`(${messageCountsAsUnreadActivitySql(m, "user")}
    OR (${m}.sender_type = 'user' AND ${m}.sender_id = ${userId}::text)
    OR EXISTS (
      SELECT 1 FROM message_mentions people_mm
      WHERE people_mm.message_id = ${m}.id
        AND ${inboxPersonalMentionSql(sql`people_mm`, userId)}
    ))`;
}

/**
 * Which messages a person's TASK row reads for its time, position and preview
 * (step 2c): those that are activity for them (peopleActivityMessageSql), or
 * the conversation's first message. The first message only wins when nothing
 * later is activity for the person (it has the lowest seq), so a row whose
 * conversation so far holds only quiet lines still shows, at its first line,
 * and later quiet lines do not move it. Thread, channel and DM rows use
 * peopleRowMovingMessageSql / chatRowPeopleMovingMessageSql.
 */
export function taskRowPeopleActivityMessageSql(messageAlias: SQL, userId: string, storageChannelId: SQL): SQL {
  const m = messageAlias;
  return sql`(${peopleActivityMessageSql(m, userId)}
    OR ${m}.seq = (SELECT min(first_message.seq) FROM messages first_message WHERE first_message.channel_id = ${storageChannelId}))`;
}

/**
 * Which messages a person's THREAD, CHANNEL or DM row reads for its time,
 * position and preview, and which bring back its Done.
 *
 * - `fullRule` false (people_activity_rows_v0 off; #proj-raft-ui:#319, Kirby
 *   71732dab: one quiet-line rule for every row): every message except a line
 *   quiet for people (`quiet_for_people`) that is not activity for them
 *   (peopleActivityMessageSql: it personally mentions them). Other kinds that
 *   do not count as unread (history-only, agents-only, noise subtypes) still
 *   move these rows, as RisingWave has it today. Cheapest-first: `NOT
 *   quiet_for_people` settles every ordinary message, so the people predicate
 *   (and its message_mentions probe) runs for quiet lines only.
 * - `fullRule` true (people_activity_rows_v0 on for the reader's server,
 *   #proj-raft-ui:#321, Kirby's rule "order a row by the last message of a
 *   kind that counts as unread"): the whole people predicate
 *   (peopleActivityMessageSql), as on a task row: their own message, a
 *   personal mention, or a kind that counts as unread for people.
 *
 * The caller resolves the flag (peopleActivityRowsEnabled); this reads none.
 * A thread row with no such reply falls back to its parent message, as with
 * no reply. Mirrored by the shared peopleRowMessageMoves(.., fullRule).
 */
export function peopleRowMovingMessageSql(messageAlias: SQL, userId: string, fullRule: boolean): SQL {
  const m = messageAlias;
  if (fullRule) return peopleActivityMessageSql(m, userId);
  return sql`(NOT ${m}.quiet_for_people OR ${peopleActivityMessageSql(m, userId)})`;
}

/**
 * peopleRowMovingMessageSql for a CHANNEL or DM row, or the conversation's
 * first message, as on a task row: a channel whose messages so far are all
 * lines that do not move it still shows, at its first message.
 */
export function chatRowPeopleMovingMessageSql(messageAlias: SQL, userId: string, storageChannelId: SQL, fullRule: boolean): SQL {
  const m = messageAlias;
  return sql`(${peopleRowMovingMessageSql(m, userId, fullRule)}
    OR ${m}.seq = (SELECT min(first_message.seq) FROM messages first_message WHERE first_message.channel_id = ${storageChannelId}))`;
}
