/**
 * #244 (inbox redesign, step 1): does a live message count as unread on its
 * Activity row, for this viewer? One pure rule for web, the app and the
 * server's tests, pinned by the contract cases in
 * `contract-cases/activity-row/` (README there). Nothing calls it yet: web
 * adopts it in step 2.
 *
 * Derived from the rules that serve the count today:
 * - RisingWave `unread_count` (infra/risingwave/sql/075-inbox-cursor-decouple.sql,
 *   rw_inbox_normal_v5 and the muted arms; 070 for followed threads):
 *     NOT (sender = viewer)
 *     AND NOT COALESCE(message_type = 'system' AND causal actor = viewer, FALSE)
 *     AND (system_subtype IS NULL OR system_subtype NOT IN <noise subtypes>)
 *   (Postgres reads add `counts_unread`: messageCountsAsUnreadActivity)
 *   and a muted conversation counts only messages before the mute
 *   (rw_inbox_muted_prefix_v2: `seq < mute_from_seq`).
 * - Task conversations count chat messages only (rw_task_conversation_unread_v1,
 *   countsTowardTaskConversationUnread on the server).
 * - Web's live patch (packages/web/src/store/inboxInPlaceUnread.ts,
 *   liveActivityUnread / liveUnreadFields): own message, read on arrival, an
 *   unfollowed thread, and the system rule above on thread rows.
 *
 * Where web's live patch differs today (a channel or DM row: a system message
 * the viewer caused, a noise subtype, a muted conversation) this follows the
 * server (Tenny, #14988 review); the cases carry a web `knownGaps` entry until
 * step 2 switches web to this predicate.
 */

/**
 * System subtypes never unread for anyone (the born-read registry's `skip`
 * producers; the chain SQL's literal list). The one TypeScript copy of the
 * pair: the server's Postgres reads (INBOX_NOISE_SYSTEM_SUBTYPES) and web's
 * live patch use it through messageCountsAsUnreadActivity. New `skip` rows
 * also carry `countsUnread: false`; the pair stays for the rows written
 * before that column existed (default true) until they are backfilled.
 *
 * RisingWave views cannot import it: each `system_subtype NOT IN (...)` in
 * infra/risingwave/sql (063, 066, 070, 072, 074, 075, 081) is a literal copy,
 * every one pinned equal to this by the server's
 * internalAgentApi.inboxEligibility.test.ts. Change them together.
 */
export const ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES: readonly string[] = ["channel.self_unfollow_thread", "task.deleted_summary"];

/**
 * System subtypes written for agents only (the server registry's
 * SYSTEM_MESSAGE_AUDIENCE `agents` kinds, pinned equal by
 * systemMessageBornReadRegistry.test.ts): never a person's unread activity.
 */
export const AGENT_ONLY_SYSTEM_SUBTYPES: readonly string[] = ["agent.server_role_hint", "channel.self_unfollow_thread"];

/**
 * Whether a message can count as unread activity for a reader of this kind
 * (the half of the rule that does not depend on who exactly reads):
 * `countsUnread` is not false (`messages.counts_unread`: a `skip` notice, or a
 * `history-only` notice where system_messages_history_only is on), its
 * subtype is not a noise subtype, and, for a person (`"user"`), it is not an
 * agents-only kind and not quiet for people (`messages.quiet_for_people`: a
 * task lifecycle line where the flag is on, step 2c). An agent never reads
 * `quietForPeople`. A personal mention of the reader still counts through the
 * mention arm; the caller decides that (peopleActivityRowMessage). Absent
 * `countsUnread` / `quietForPeople` (an older event) counts.
 *
 * SYNC REQUIRED with the server's messageCountsAsUnreadActivitySql and the
 * RisingWave people views' shared fragment (pinned by
 * peopleActivityPredicate.parity tests).
 */
export function messageCountsAsUnreadActivity(
  message: { countsUnread?: boolean | null; quietForPeople?: boolean | null; systemSubtype?: string | null },
  readerType: "user" | "agent",
): boolean {
  if (message.countsUnread === false) return false;
  if (readerType === "user" && message.quietForPeople === true) return false;
  if (message.systemSubtype == null) return true;
  if (readerType === "user" && AGENT_ONLY_SYSTEM_SUBTYPES.includes(message.systemSubtype)) return false;
  return !ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES.includes(message.systemSubtype);
}

export type ActivityUnreadViewer = { type: "user" | "agent"; id: string };

/** The message fields the rule reads, as `message:new` carries them. */
export type ActivityUnreadMessage = {
  senderType: string;
  senderId: string;
  messageType?: "chat" | "system" | null;
  causalActorType?: string | null;
  causalActorId?: string | null;
  /**
   * `null`: a message without a subtype. Absent (`undefined`): the event did
   * not carry the system provenance, so a system message cannot be judged.
   */
  systemSubtype?: string | null;
  /** `messages.counts_unread`; false: history only (messageCountsAsUnreadActivity). Absent on older events. */
  countsUnread?: boolean | null;
  /** `messages.quiet_for_people`; true: not a person's activity unless it mentions them (step 2c). Absent on older events. */
  quietForPeople?: boolean | null;
  mentions?: readonly { type: string; id: string }[] | null;
};

/** What the client knows about the row's conversation when the message arrives. */
export type ActivityUnreadScope = {
  rowKind: "channel" | "dm" | "thread" | "task";
  /** Thread and task rows: the viewer follows it. An unfollowed thread row counts nothing. Default true. */
  threadFollowed?: boolean;
  /**
   * Channel and DM rows: the viewer muted the conversation's Activity. A live
   * message is past the mute boundary, so it does not count; a mention of the
   * viewer still lights the row's @.
   */
  activityMuted?: boolean;
  /**
   * The client reads the message as it arrives (the open conversation at its
   * bottom with its read saved, a read already queued past it, or a read hold).
   */
  readOnArrival?: boolean;
};

export type ActivityUnreadVerdict = {
  /** One more unread on the row. `null`: cannot be judged from the event (a system message without its provenance); leave it to a re-read. */
  counts: boolean | null;
  /** It @-mentions the viewer, so the row's @ lights (also when it does not count). */
  mention: boolean;
  /**
   * It becomes the row's latest activity (its position, preview and order).
   * False for every message past a channel or DM mute, a mention included:
   * RisingWave keeps that row at its last message before the mute
   * (rw_inbox_muted_prefix_v2's latest_seq stops at mute_from_seq;
   * rw_inbox_serving_v9 shows it). The position rule then leaves the row as
   * it is, except that a mention lights its @ (and moves a mention-only row,
   * whose position is its highest mention).
   * On a person's row (step 2c, raft-design #1440; every row kind since
   * #proj-raft-ui:#319): peopleRowMessageMoves, so a quiet line that does not
   * mention them leaves the row's place, time and preview, on a task, thread,
   * channel or DM row alike; with people_activity_rows_v0 on (`rules`,
   * #proj-raft-ui:#321) a thread, channel or DM row also stays for any
   * message that is not activity for them (history-only, agents-only, noise).
   */
  moves: boolean;
};

/**
 * Flag answers the rule takes as input (the caller resolves them for the
 * reader's server; the rule reads no flag). Absent: off.
 */
export type ActivityUnreadRules = {
  /**
   * people_activity_rows_v0 (#proj-raft-ui:#321): a person's thread, channel
   * and DM rows move by the whole people predicate, as task rows
   * (peopleRowMessageMoves `fullRule`).
   */
  peopleActivityRows?: boolean;
};

export function activityLiveUnread(
  message: ActivityUnreadMessage,
  viewer: ActivityUnreadViewer,
  scope: ActivityUnreadScope,
  rules: ActivityUnreadRules = {},
): ActivityUnreadVerdict {
  const own = message.senderType === viewer.type && message.senderId === viewer.id;
  const isThreadRow = scope.rowKind === "thread" || scope.rowKind === "task";
  const mentionsViewer = (message.mentions ?? []).some((target) => target.type === viewer.type && target.id === viewer.id);
  // The mute decides whether a channel or DM row moves, whoever sent it and
  // whether it is read; on a person's row, so does peopleRowMessageMoves
  // (step 2c, #319). Agents' rows never read quietForPeople.
  const moves = (isThreadRow || !scope.activityMuted)
    && (viewer.type !== "user" || peopleRowMessageMoves(message, viewer.id, scope.rowKind, rules.peopleActivityRows === true));
  if (own || scope.readOnArrival) return { counts: false, mention: false, moves };
  // An unfollowed thread row: no count and no @, even for a mention of the
  // viewer. Correct only because a mention makes the server follow the thread
  // for them and send the change that makes the client re-read the row; it
  // does not mean mentions in unfollowed threads are dropped.
  if (isThreadRow && scope.threadFollowed === false) return { counts: false, mention: false, moves };
  return { counts: countsForViewer(message, viewer, scope), mention: mentionsViewer, moves };
}

function countsForViewer(message: ActivityUnreadMessage, viewer: ActivityUnreadViewer, scope: ActivityUnreadScope): boolean | null {
  if (scope.rowKind === "task") return message.messageType == null || message.messageType === "chat";
  if (scope.activityMuted && scope.rowKind !== "thread") return false;
  if (message.messageType !== "system") return true;
  if (message.systemSubtype === undefined) return null;
  if (message.causalActorType === viewer.type && message.causalActorId === viewer.id) return false;
  return messageCountsAsUnreadActivity(message, viewer.type);
}

/**
 * Step 2c (raft-design #1440): whether a message is activity on a PERSON's
 * row: it moves the row (position, time), may be its preview, and can bring
 * back a Done row. True for the person's own message, a message that
 * personally mentions them, and a message of a kind that counts as unread for
 * people (messageCountsAsUnreadActivity, readerType "user"), read or not.
 * A quiet line (`quietForPeople`) is none of these for anyone it does not
 * mention. Agents' rows do not use it.
 *
 * SYNC REQUIRED with the server's peopleActivityMessageSql (the Postgres
 * readers) and the RisingWave people views' shared fragment.
 */
export function peopleActivityRowMessage(
  message: Pick<ActivityUnreadMessage, "senderType" | "senderId" | "countsUnread" | "quietForPeople" | "systemSubtype" | "mentions">,
  userId: string,
): boolean {
  if (message.senderType === "user" && message.senderId === userId) return true;
  if ((message.mentions ?? []).some((target) => target.type === "user" && target.id === userId)) return true;
  return messageCountsAsUnreadActivity(message, "user");
}

/**
 * Whether a message moves a PERSON's Activity row of this kind (its position
 * and time, and becomes its preview), before the mute (activityLiveUnread
 * applies that).
 *
 * - task rows: the whole people predicate (peopleActivityRowMessage), as since
 *   step 2c, whatever `fullRule` says;
 * - thread, channel and DM rows, `fullRule` false (people_activity_rows_v0
 *   off, #proj-raft-ui:#319): every message except a line quiet for people
 *   (`quietForPeople`) that is not activity for them. Other kinds that do not
 *   count as unread (history-only, agents-only, noise subtypes) still move
 *   them;
 * - thread, channel and DM rows, `fullRule` true (people_activity_rows_v0 on,
 *   #proj-raft-ui:#321, Kirby's rule "order a row by the last message of a
 *   kind that counts as unread"): the whole people predicate, as on a task
 *   row: their own message, a personal mention of them, or a kind that counts
 *   as unread for people.
 *
 * `fullRule` is the caller's flag answer for the reader's server; this
 * function reads no flag. Absent `quietForPeople` / `countsUnread` (an older
 * event) moves as before.
 * SYNC REQUIRED with the server's taskRowPeopleActivityMessageSql (task) and
 * peopleRowMovingMessageSql / chatRowPeopleMovingMessageSql (thread, channel,
 * DM), pinned by peopleActivityPredicate.test.ts in both flag states.
 */
export function peopleRowMessageMoves(
  message: Pick<ActivityUnreadMessage, "senderType" | "senderId" | "countsUnread" | "quietForPeople" | "systemSubtype" | "mentions">,
  userId: string,
  rowKind: ActivityUnreadScope["rowKind"],
  fullRule: boolean,
): boolean {
  if (rowKind === "task" || fullRule) return peopleActivityRowMessage(message, userId);
  return message.quietForPeople !== true || peopleActivityRowMessage(message, userId);
}
