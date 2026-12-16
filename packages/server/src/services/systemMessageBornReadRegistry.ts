import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { SystemMessageInboxFactProducer } from "./messageService";

/**
 * Born-read classification registry for system-message / persisted-fact producers.
 *
 * ## Why this exists (anti-regression forced declaration)
 *
 * `broadcastSystemMessage` records a fact with `senderType:"system"`, so the
 * ordinary receiver===sender born-read shortcut can never fire for the human or
 * agent who actually caused the message. That made every self-caused system
 * message (I add a member, I create a task, I join a channel) show up UNREAD in
 * my own Activity. The fix threads the real `causalActor` down to the unread
 * gate for the born-read producers below.
 *
 * The risk with a per-call-site fix is drift: a NEW system-message producer is
 * added and silently regresses (its actor's own row is unread again), or an
 * onboarding-style notice is wrongly born-read and vanishes for the reader who
 * needed it. This registry closes that gap by forcing every production producer
 * to declare its born-read policy.
 *
 * The `satisfies Record<ProductionSystemMessageProducer, ...>` below is the gate:
 * adding a new literal to `SystemMessageInboxFactProducer` fails `tsc` (missing
 * key) until it is classified here. The accompanying contract test
 * (`systemMessageBornReadRegistry.test.ts`) re-asserts completeness at runtime
 * and pins the critical classifications.
 *
 * ## Classifications
 *
 * - `born-read`   — self-caused system message. The producing call site passes
 *                   `causalActor`; the actor's own inbox row is written
 *                   `unreadEligible=false` while every other receiver stays
 *                   unread. (channel/task/join structural notices.)
 * - `history-only` — an admin notice that stays in history but is nobody's
 *                   unread activity (notifications noise cut, step 1a). Where
 *                   `system_messages_history_only` is on for the server the
 *                   row is written `counts_unread=false`: no inbox fact for
 *                   any receiver except its subjects (the call site's
 *                   `personalAttentionTargets`, e.g. the added or removed
 *                   agent), who get it as a personal mention; it wakes and
 *                   holds only them. Where the flag is off it is exactly
 *                   `born-read` (the call site passes `causalActor` either way).
 * - `skip`        — no inbox fact is recorded at all (`inboxFactPolicy.mode:"skip"`).
 *                   Lifecycle churn and zero-audience notices. The row is
 *                   written `counts_unread=false`.
 * - `notify-exclude` — recorded as unread, deliberately NOT born-read: the actor
 *                   IS the intended reader and must still see it unread
 *                   (onboarding instructions to the joiner). Do NOT pass
 *                   `causalActor` for these.
 * - `real-sender` — not a `broadcastSystemMessage` producer. Recorded through
 *                   `recordInboxFactsForPersistedMessages` carrying the message's
 *                   own real (non-"system") sender, so the actor is already
 *                   born-read by the ordinary receiver===sender shortcut with no
 *                   `causalActor` needed.
 */
export type SystemMessageBornReadClassification =
  | "born-read"
  | "history-only"
  | "skip"
  | "notify-exclude"
  | "real-sender";

/**
 * All non-test producers. `test.*` producers are exercised only by tests and are
 * intentionally excluded from the forced-declaration registry.
 */
export type ProductionSystemMessageProducer = Exclude<
  SystemMessageInboxFactProducer,
  `test.${string}`
>;

export const SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION = {
  // Self-caused system messages: actor born-read, everyone else unread.
  // History-only (step 1a): actor born-read and, where the flag is on, nobody
  // else's unread either, except the notice's subjects.
  "agent.join_channel": "history-only",
  // The human who changed the role reads it; the agent gets it unread.
  "agent.server_role_changed": "born-read",
  // The agents-only hint posted just before it (audience below): unread for
  // the agent; the actor is the DM's one human and never sees it.
  "agent.server_role_hint": "born-read",
  // The owner must fix the agent's credential or model. Born-read for the
  // agent (the causal actor): it is not for the agent, and an unread fact
  // would be carried into its next start as a message to act on.
  "agent.runtime_action_required": "born-read",
  // The migrated agent is the intended reader; keep the completed receipt unread.
  "agent.migration_completed_receipt": "notify-exclude",
  "agent.migration_canceled_receipt": "notify-exclude",
  "agent.migration_failed_receipt": "notify-exclude",
  "agent.migration_aborted_receipt": "notify-exclude",
  // #triage:#830: how a migration ended, in its starter's DM with the agent.
  // Caused by the agent (causalActor): born-read for it (it has its own
  // receipt above and is not delivered this one); unread for the starter.
  "agent.migration_completed_starter_notice": "born-read",
  "agent.migration_failed_starter_notice": "born-read",
  "agent.migration_canceled_starter_notice": "born-read",
  // An official app's due reminder in the agent's private dm:@reminders; the
  // agent is the only and intended reader, so it stays unread.
  "app.agent_reminder": "notify-exclude",
  // The added or removed agent is the subject (personalAttentionTargets).
  "channel.agent_membership": "history-only",
  // An agent made or removed as a channel admin is its subject
  // (personalAttentionTargets, both flag states: it alone is woken, through
  // its mute); the actor reads it.
  "channel.agent_admin_role": "history-only",
  "channel.human_membership": "history-only",
  // An agent that still uses the old name learns the new one from the
  // refusal (services/channelNameHistory.ts), so the notice need not wake it.
  "channel.rename": "history-only",
  // Setting, replacing or removing a channel's announcement: the actor reads it.
  "channel.announcement": "history-only",
  "channel.archive": "history-only",
  "channel.joint_disconnect": "history-only",
  "channel.joint_connect": "history-only",
  // A Feishu group paired with the channel, unpaired, paused or resumed by an
  // owner or admin (feishuBridgeControlPlane.ts): the channel learns its
  // messages now go to or stop going to Feishu; the actor reads it.
  "im_bridge.feishu_pairing": "history-only",
  "channel.unarchive": "history-only",
  "task.created_summary": "born-read",
  "task.assignment_receipt": "born-read",
  "task.converted_summary": "born-read",
  // Task status transitions are a collaboration signal (like task.created_summary):
  // recorded for the thread audience, born-read for the actor who moved the task.
  // Product ruling #9 (Tenny): born-read, not skip. Two call sites post it
  // with inboxFactPolicy mode "skip" (no facts at all): the resource receipt
  // line and the "created from this message" label in a source thread.
  "task.lifecycle_thread": "born-read",
  // A hosted Cindy's Day-2 recap wake (the server fires it, no Computer):
  // unread for her, born-read for the owner whose thread it lands in.
  "onboarding.hosted_recap_wake": "born-read",
  // Action-card result reply in the card thread: @mentions the preparing
  // agent (unread for it); born-read for the human who executed the card.
  "action_card.result_reply": "born-read",
  // RFC 077 PR 2b: the receipt of a message (or artifact) an assistant sent as
  // its owner, in their DM. Caused by the assistant (born-read for it);
  // history-only for the owner where the flag is on, unread where it is off.
  "assistant.delegated_receipt": "history-only",
  // An admin stopped someone's assistant: unread for the owner, in their DM
  // with it; born-read for the admin who stopped it (not normally a reader).
  "assistant.stopped_by_admin": "born-read",

  // No fact recorded (mode:"skip"): lifecycle churn / zero-audience.
  "channel.self_unfollow_thread": "skip",
  "task.deleted_summary": "skip",

  // Recorded and intentionally kept unread for the actor (the joiner is the
  // intended reader). Never pass causalActor for these.
  "onboarding.owner_instruction": "notify-exclude",
  "onboarding.owner_opener_v2_ledger": "notify-exclude",
  "onboarding.member_instruction": "notify-exclude",
  "onboarding.all_channel_unlock": "notify-exclude",
  "onboarding.cross_channel_hint": "notify-exclude",
  // A Slack Bridge pair paused on its first blocked send. No human caused it
  // at that moment; the configurer it mentions must see it unread.
  "slack_bridge.binding_paused": "notify-exclude",
  // A Feishu pair paused or resumed by the Feishu group itself (the bot
  // removed or added back, the group disbanded or made external;
  // feishuBridgeInboundWorker.ts). No Raft person caused it: everyone reads it unread.
  "im_bridge.feishu_pair_state": "notify-exclude",
  // A notice to a server's owners and admins in their own DM with themselves
  // (#13746; retired by #wg-rbac:#42, no longer sent, kept for the rows it
  // wrote): someone else, often on another server, caused it.
  "server.admin_notice": "notify-exclude",
  // WeChat was bound to the owner's assistant (wechatBridgeService). The owner
  // scanned, but the notice is for the case they did not: it stays unread.
  "assistant.wechat_connected": "notify-exclude",
  // The WeChat bridge's token went stale (iLink -14; wechatBridgeWorker). No
  // one caused it; the owner must see it unread to reconnect.
  "assistant.wechat_reconnect_required": "notify-exclude",
  // Not broadcastSystemMessage — real sender already drives the born-read gate.
  "action_card.carrier": "real-sender",
  "task.body": "real-sender",
  // Provider projections are persisted chat messages, not system notices. Their
  // immutable external projection identity is carried through the ordinary
  // persisted-message fact path; no causalActor system-message exception applies.
  "external_projection.inbound": "real-sender",
  // Worker v1 (docs/contracts/worker-events.md): a Worker's ended record in the conversation it handled.
  // History only, nobody's unread whatever system_messages_history_only says: its writer stores
  // counts_unread false itself and records no inbox fact (design 12.0 item 9). Not `skip`: skip
  // subtypes are a literal list in the RisingWave views, which a new one would have to change.
  "worker.ended": "history-only",
} satisfies Record<ProductionSystemMessageProducer, SystemMessageBornReadClassification>;

/**
 * Whether a new system row of this producer can count as unread activity
 * (`messages.counts_unread`). `skip`: never. `history-only`: not where
 * `system_messages_history_only` is on for the server (`historyOnlyEnabled`).
 * Every other producer, and an unregistered (`test.*`) one: yes.
 */
export function systemMessageCountsUnread(producer: string, historyOnlyEnabled: boolean): boolean {
  const classification = (SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION as Record<string, SystemMessageBornReadClassification | undefined>)[producer];
  if (classification === "skip") return false;
  if (classification === "history-only") return !historyOnlyEnabled;
  return true;
}

/** The `history-only` producers, sorted (SQL filters that must not touch `skip` rows). */
export const HISTORY_ONLY_SYSTEM_SUBTYPES: readonly string[] = Object.entries(SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION)
  .filter(([, classification]) => classification === "history-only")
  .map(([producer]) => producer)
  .sort();

export function isHistoryOnlyProducer(producer: string): boolean {
  return (SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION as Record<string, SystemMessageBornReadClassification | undefined>)[producer] === "history-only";
}

/**
 * The `born-read` and `history-only` producers — the subset whose call site MUST pass `causalActor`.
 * Derived from the classification registry (single source of truth), so adding a
 * producer and classifying it `born-read` updates this automatically. Used to
 * build the compile-time discriminated union on `broadcastSystemMessage`'s
 * `inboxFactPolicy`.
 */
export type RequiresCausalActorProducer = {
  [P in ProductionSystemMessageProducer]:
    (typeof SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION)[P] extends "born-read" | "history-only" ? P : never;
}[ProductionSystemMessageProducer];

/**
 * Which system-message producers are notification events (every transport,
 * through the notification outbox: services/notifications/enqueue.ts).
 * Same forced declaration as the born-read registry: a new producer fails
 * `tsc` until it is classified here. `none`: the message counts as unread
 * activity and notifies only the people it @mentions (design D10); a
 * `real-sender` producer above notifies like any message.
 *
 * - `task_assigned`         — the personal-attention targets (the assignee;
 *                             on a reassignment also the one it was taken from).
 * - `agent_action_required` — the human in the owner↔agent DM (or, for a
 *                             migration's starter notice, the starter↔agent DM).
 *
 * A persisted message whose producer is no longer listed (e.g. the retired
 * `agent.tool_stuck` owner notice) classifies as `none`. The task status
 * line was a `task_status` event until #wg-task-v2:#31; it is `none` now (a
 * state-change line), and rows enqueued before keep their `task_status`
 * category.
 */
export type SystemMessageNotificationEvent =
  | "task_assigned"
  | "agent_action_required"
  | "none";

export const SYSTEM_MESSAGE_NOTIFICATION_EVENT = {
  "agent.join_channel": "none",
  "agent.server_role_changed": "none",
  "agent.server_role_hint": "none",
  "agent.runtime_action_required": "agent_action_required",
  "agent.migration_completed_receipt": "none",
  "agent.migration_canceled_receipt": "none",
  "agent.migration_failed_receipt": "none",
  "agent.migration_aborted_receipt": "none",
  // The starter (the DM's human) is notified like any notice an agent causes
  // in its DM (agent_attention); the agent is the causal actor, never notified.
  "agent.migration_completed_starter_notice": "agent_action_required",
  "agent.migration_failed_starter_notice": "agent_action_required",
  "agent.migration_canceled_starter_notice": "agent_action_required",
  // The reminder's agent is the reader; the human creator is notified from the
  // fire path instead (reminderFiredNotification).
  "app.agent_reminder": "none",
  "channel.agent_membership": "none",
  "channel.agent_admin_role": "none",
  "channel.human_membership": "none",
  "channel.rename": "none",
  // Like a rename: unread activity (a muted channel's stays out), no push (tygg, #proj-chat:#29).
  "channel.announcement": "none",
  "channel.archive": "none",
  "channel.joint_disconnect": "none",
  "channel.joint_connect": "none",
  "im_bridge.feishu_pairing": "none",
  "channel.unarchive": "none",
  "task.created_summary": "none",
  "task.assignment_receipt": "task_assigned",
  "task.converted_summary": "none",
  // A state-change line, like a join or a rename (#wg-task-v2:#31): the task's
  // status shows on the task itself, so the line is a timeline record and
  // pushes to no human (it did as `task_status`: followers, the task's
  // creator and a human assignee). It still records its facts and reaches
  // agents as before (agent delivery does not read this map); a person it
  // @mentions (the one a task was taken from) is still notified, as a mention.
  "task.lifecycle_thread": "none",
  "onboarding.hosted_recap_wake": "none",
  "action_card.result_reply": "none",
  "assistant.delegated_receipt": "none",
  "assistant.stopped_by_admin": "none",
  "assistant.wechat_connected": "none",
  "assistant.wechat_reconnect_required": "none",
  "channel.self_unfollow_thread": "none",
  "task.deleted_summary": "none",
  "onboarding.owner_instruction": "none",
  "onboarding.owner_opener_v2_ledger": "none",
  "onboarding.member_instruction": "none",
  "onboarding.all_channel_unlock": "none",
  "onboarding.cross_channel_hint": "none",
  "action_card.carrier": "none",
  "task.body": "none",
  "external_projection.inbound": "none",
  // Reaches the configurer as a personal mention in the channel's inbox.
  "slack_bridge.binding_paused": "none",
  "im_bridge.feishu_pair_state": "none",
  // Retired (#wg-rbac:#42): it notified through its own `system_notice` outbox row.
  "server.admin_notice": "none",
  // A Worker's ended record: history only, no push (design 12.0 item 9: wakes no one).
  "worker.ended": "none",
} satisfies Record<ProductionSystemMessageProducer, SystemMessageNotificationEvent>;

export function systemMessageNotificationEvent(producer: string): SystemMessageNotificationEvent {
  return (SYSTEM_MESSAGE_NOTIFICATION_EVENT as Record<string, SystemMessageNotificationEvent | undefined>)[producer] ?? "none";
}

/**
 * Who a system message of this kind is written for (notifications noise cut,
 * step 1c). Same forced declaration as the registries above: a new producer
 * fails `tsc` until it is classified here.
 *
 * - `everyone` — people and agents see it (every human read and socket).
 * - `agents`   — written only for agents: the whole agent text is the
 *                persisted `content` (what an agent gets live is what it reads
 *                in history later). It is never a person's unread activity
 *                (shared messageCountsAsUnreadActivity, readerType "user"),
 *                records no human inbox fact, reaches no human socket, and
 *                these Postgres reads leave it out (messageVisibleToPeopleSql /
 *                isAgentOnlySystemSubtype): history, sync, around reads,
 *                a person's message-id resolution, the hidden-history target,
 *                the DM list's last message, thread summaries (reply count,
 *                last reply, unread). Activity rows still show it as a
 *                latest preview / count it as a reply (Postgres and
 *                RisingWave; docs/contracts/notifications.md lists the gaps).
 *                Because RisingWave does not read this registry, an `agents`
 *                kind must be `skip` or `born-read` with a single-human
 *                audience (registry test).
 *
 * NOT a secrecy mechanism. `agents` is noise reduction: the row is an ordinary
 * message any agent in the conversation reads and can quote, and the surfaces
 * above that do not filter yet still show it. Never put anything a person must
 * not see in an agents-only message.
 */
export type SystemMessageAudience = "everyone" | "agents";

export const SYSTEM_MESSAGE_AUDIENCE = {
  "agent.join_channel": "everyone",
  "agent.server_role_changed": "everyone",
  // What to do with the new role (`raft server info`): CLI/tool guidance.
  "agent.server_role_hint": "agents",
  "agent.runtime_action_required": "everyone",
  "agent.migration_completed_receipt": "everyone",
  "agent.migration_canceled_receipt": "everyone",
  "agent.migration_failed_receipt": "everyone",
  "agent.migration_aborted_receipt": "everyone",
  "agent.migration_completed_starter_notice": "everyone",
  "agent.migration_failed_starter_notice": "everyone",
  "agent.migration_canceled_starter_notice": "everyone",
  "app.agent_reminder": "everyone",
  "channel.agent_membership": "everyone",
  // The command hint rides on the agent's live delivery only (agentDeliveryNote).
  "channel.agent_admin_role": "everyone",
  "channel.human_membership": "everyone",
  "channel.rename": "everyone",
  "channel.announcement": "everyone",
  "channel.archive": "everyone",
  "channel.joint_disconnect": "everyone",
  "channel.joint_connect": "everyone",
  "im_bridge.feishu_pairing": "everyone",
  "channel.unarchive": "everyone",
  "task.created_summary": "everyone",
  "task.assignment_receipt": "everyone",
  "task.converted_summary": "everyone",
  "task.lifecycle_thread": "everyone",
  "onboarding.hosted_recap_wake": "everyone",
  "action_card.result_reply": "everyone",
  "assistant.delegated_receipt": "everyone",
  "assistant.stopped_by_admin": "everyone",
  "assistant.wechat_connected": "everyone",
  "assistant.wechat_reconnect_required": "everyone",
  // "@agent stopped following this thread: <reason>": the reason is the
  // agent's note to the other agents in the thread.
  "channel.self_unfollow_thread": "agents",
  "task.deleted_summary": "everyone",
  "onboarding.owner_instruction": "everyone",
  "onboarding.owner_opener_v2_ledger": "everyone",
  "onboarding.member_instruction": "everyone",
  "onboarding.all_channel_unlock": "everyone",
  "onboarding.cross_channel_hint": "everyone",
  "action_card.carrier": "everyone",
  "task.body": "everyone",
  "external_projection.inbound": "everyone",
  "slack_bridge.binding_paused": "everyone",
  "im_bridge.feishu_pair_state": "everyone",
  "server.admin_notice": "everyone",
  // A Worker's ended record is for the people of the conversation (design §7).
  "worker.ended": "everyone",
} satisfies Record<ProductionSystemMessageProducer, SystemMessageAudience>;

/** The `agents` audience kinds, sorted (the `system_subtype` values human reads drop). */
export const AGENT_ONLY_SYSTEM_SUBTYPES: readonly string[] = Object.entries(SYSTEM_MESSAGE_AUDIENCE)
  .filter(([, audience]) => audience === "agents")
  .map(([producer]) => producer)
  .sort();

/** Whether a message of this `system_subtype` is written for agents only (null / unregistered: no). */
export function isAgentOnlySystemSubtype(systemSubtype: string | null | undefined): boolean {
  return systemSubtype != null && AGENT_ONLY_SYSTEM_SUBTYPES.includes(systemSubtype);
}

/**
 * The `messages.agent_only` value a new row is written with: a system message
 * of an agents-only kind. Set once at insert, never updated; reads still use
 * the subtype (messageVisibleToPeopleSql). Not a permission.
 */
export function systemMessageAgentOnly(messageType: string, systemSubtype: string | null | undefined): boolean {
  return messageType === "system" && isAgentOnlySystemSubtype(systemSubtype);
}

/**
 * THE human-read predicate, as SQL over a `system_subtype` column or
 * expression (`messages.systemSubtype`, sql`m.system_subtype`): the message is
 * not an agents-only kind. Every human-facing Postgres read of messages uses
 * this one definition.
 */
export function messageVisibleToPeopleSql(systemSubtype: SQLWrapper): SQL {
  if (AGENT_ONLY_SYSTEM_SUBTYPES.length === 0) return sql`TRUE`;
  return sql`(${systemSubtype} IS NULL OR ${systemSubtype} NOT IN (${sql.join(AGENT_ONLY_SYSTEM_SUBTYPES.map((subtype) => sql`${subtype}`), sql`, `)}))`;
}

/**
 * How a system message of this kind shows on people's Activity rows
 * (notifications noise cut, step 2c; raft-design #1440). Same forced
 * declaration as the registries above: a new producer fails `tsc` until it is
 * classified here.
 *
 * - `default`      — `messages.quiet_for_people=false`: it counts for people
 *                    exactly as `counts_unread` / `agent_only` say.
 * - `people-quiet` — where task_lines_quiet_for_people_v0 (the write gate, off
 *                    until the RisingWave people views read the column) is on
 *                    for the server, written `quiet_for_people=true`
 *                    (systemMessageQuietForPeople),
 *                    with `counts_unread` unchanged: it still counts, wakes
 *                    and moves the row for agents, but for a person it is not
 *                    unread and does not move their row, become its preview or
 *                    bring back a Done row (peopleActivityMessageSql), unless
 *                    it personally mentions them. Where the gate is off,
 *                    `default`. A person still sees the line in history.
 *
 * Written once at insert and never updated; rows written before the column
 * read false. Never an `agents` audience kind (the column's CHECK forbids
 * quiet_for_people with agent_only; registry test).
 */
export type SystemMessagePeopleDisplay = "default" | "people-quiet";

export const SYSTEM_MESSAGE_PEOPLE_DISPLAY = {
  "agent.join_channel": "default",
  "agent.server_role_changed": "default",
  "agent.server_role_hint": "default",
  "agent.runtime_action_required": "default",
  "agent.migration_completed_receipt": "default",
  "agent.migration_canceled_receipt": "default",
  "agent.migration_failed_receipt": "default",
  "agent.migration_aborted_receipt": "default",
  "agent.migration_completed_starter_notice": "default",
  "agent.migration_failed_starter_notice": "default",
  "agent.migration_canceled_starter_notice": "default",
  "app.agent_reminder": "default",
  "channel.agent_membership": "default",
  "channel.agent_admin_role": "default",
  "channel.human_membership": "default",
  "channel.rename": "default",
  "channel.announcement": "default",
  "channel.archive": "default",
  "channel.joint_disconnect": "default",
  "channel.joint_connect": "default",
  "im_bridge.feishu_pairing": "default",
  "channel.unarchive": "default",
  "task.created_summary": "people-quiet",
  // The assignee (and the one a task was taken from) is its reader: it
  // keeps moving their row like any message that counts.
  "task.assignment_receipt": "default",
  "task.converted_summary": "people-quiet",
  // Status moves, took / released / assigned-without-mention, the 📌 line,
  // the resource receipt and the "created from this message" label.
  "task.lifecycle_thread": "people-quiet",
  "onboarding.hosted_recap_wake": "default",
  "action_card.result_reply": "default",
  "assistant.delegated_receipt": "default",
  "assistant.stopped_by_admin": "default",
  "assistant.wechat_connected": "default",
  "assistant.wechat_reconnect_required": "default",
  "channel.self_unfollow_thread": "default",
  "task.deleted_summary": "default",
  "onboarding.owner_instruction": "default",
  "onboarding.owner_opener_v2_ledger": "default",
  "onboarding.member_instruction": "default",
  "onboarding.all_channel_unlock": "default",
  "onboarding.cross_channel_hint": "default",
  "action_card.carrier": "default",
  "task.body": "default",
  "external_projection.inbound": "default",
  "slack_bridge.binding_paused": "default",
  "im_bridge.feishu_pair_state": "default",
  "server.admin_notice": "default",
  // history-only (counts_unread=false) already: nothing to quiet for people.
  "worker.ended": "default",
} satisfies Record<ProductionSystemMessageProducer, SystemMessagePeopleDisplay>;

/** The `people-quiet` kinds, sorted. */
export const PEOPLE_QUIET_SYSTEM_SUBTYPES: readonly string[] = Object.entries(SYSTEM_MESSAGE_PEOPLE_DISPLAY)
  .filter(([, display]) => display === "people-quiet")
  .map(([producer]) => producer)
  .sort();

export function isPeopleQuietProducer(producer: string | null | undefined): boolean {
  return producer != null
    && (SYSTEM_MESSAGE_PEOPLE_DISPLAY as Record<string, SystemMessagePeopleDisplay | undefined>)[producer] === "people-quiet";
}

/**
 * The `messages.quiet_for_people` value a new row is written with: a system
 * message of a `people-quiet` kind, where its server's write gate is on
 * (`gateEnabled`: task_lines_quiet_for_people_v0,
 * resolveSystemMessageQuietForPeople). Set once at insert, never updated.
 */
export function systemMessageQuietForPeople(
  messageType: string,
  systemSubtype: string | null | undefined,
  gateEnabled: boolean,
): boolean {
  return gateEnabled && messageType === "system" && isPeopleQuietProducer(systemSubtype);
}
