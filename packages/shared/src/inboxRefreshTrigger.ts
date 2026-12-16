/**
 * Which realtime event made the web re-read its whole Activity list
 * (`GET /api/channels/inbox` with `X-Raft-Fetch-Reason: realtime_fallback`),
 * so the server span can say which event to apply in place next
 * (#triage:#229). The web sends one of these as `X-Raft-Fetch-Trigger`; the
 * server records exactly these values, anything else as `other`, no header as
 * `unknown`. Enum values only. Sent only when the read's final reason is
 * `realtime_fallback`.
 *
 * The web throttles these reads to one per window: the read that is sent
 * carries the trigger of the FIRST request folded into it, and
 * `X-Raft-Fetch-Coalesced` the number of requests it stands for (1 = itself).
 */
export const INBOX_REFRESH_TRIGGERS = [
  /** A new live message (`message:new`) moved a channel, DM or thread row. */
  "message_new",
  /** `message:new` for any message the store already had (e.g. my own send, landed from its HTTP answer first; a repeat delivery). */
  "message_echo",
  /** A thread reply (`thread:updated`) moved a followed-thread row. */
  "thread_reply",
  /** `thread:updated` applied after a thread-replies rebaseline snapshot. */
  "thread_reply_rebaseline",
  /** `activity:changed`: first-party objects changed for this person. */
  "activity_changed",
  /** `dm:new`: a new DM was opened with this person. */
  "dm_new",
  /** Not a socket event: this tab's read was persisted while Activity is loaded; the reload's `X-Raft-Fetch-Refused` says why it was not applied in place (#triage:#618). */
  "read_persisted",
  /** The list answered still behind the newest live message; re-read (task #86/#92). */
  "catch_up_retry",
  /** Not a socket event: `sync:resume` brought missed messages for a scope with a listed Activity row (#244). */
  "resume_gap",
  /**
   * Not a socket event: `sync:resume` answered `hasMore` (more missed than one
   * answer carries, or a bounded catch-up that carried none, #proj-o11y:#61):
   * the web re-reads its visible scopes and its Activity list.
   */
  "resume_has_more",
  /** `thread:updated` whose `replyCount` is more than one past the listed thread row's: replies it never saw (#244). */
  "reply_gap",
  /** Not a socket event: a row's set of live messages counted since its last served answer is full (#244). */
  "counted_cap",
  /**
   * The rows below re-read one row, never the list (`GET /api/channels/inbox?ids=`,
   * `X-Raft-Fetch-Reason: position_reread`): the per-row position rule
   * (shared activityRowPosition.ts, inbox redesign step 2; the web flag
   * `inbox_row_position_v1` is retired, always on). A batched read carries its first row's trigger.
   */
  /** A live message at or below its row's delivered position that this client had not applied: it may have committed after a higher seq. */
  "ambiguous_seq",
  /** An answer arrived after a commit-order inversion on the row (a live seq lower than one already applied). */
  "row_inversion",
  /** An event for a row without a position (the server could not pair its seq with its latest message). */
  "row_null_position",
  /** A live message the unread predicate cannot judge (a system message without its provenance, no seq). */
  "row_unjudged",
  /** A read below the row's shown position, or of a mention-only row: the read cannot be split here. */
  "row_partial_read",
  /** `thread:updated` said the listed thread row missed replies: that row only. */
  "row_reply_gap",
  /**
   * `thread:updated` for a thread not listed whose follow state this client
   * does not know (`not_followed_follow_unknown`): its row is asked for rather
   * than the list re-read; an empty answer means it is not the viewer's row.
   */
  "row_follow_unknown",
  /**
   * #triage:#632: `activity_done:updated` undone for a row the list does not
   * show (the person undid its Done on another device, or here): that row is
   * asked for (`?ids=`) and inserted from the answer; one that cannot be
   * inserted re-reads the list (`not_listed`, with its refusal).
   */
  "row_undone",
  /**
   * Not a row read: a row re-read's answer left out a row it asked for (the
   * route lists only rows that still qualify: access lost, archived, Done,
   * unfollowed elsewhere), so the list is re-read (`realtime_fallback`).
   */
  "row_missing",
  /**
   * Not a row read: a `row_follow_unknown` answer had the thread's row, which
   * the loaded list does not show, so the list is re-read (`realtime_fallback`).
   * Not sent since #triage:#618 (the row is inserted, or the list re-read as
   * `row_follow_unknown` with its refusal); kept for older webs.
   */
  "row_follow_listed",
  /**
   * One live message in 20 applied in place with no re-read: its row is read
   * once after the usual delay (`X-Raft-Fetch-Reason: position_audit`) and the
   * answer judges it (the drift check, scope=row). Tenny's acceptance number.
   */
  "position_audit",
  /**
   * Not an Activity read: a reply came into a followed thread the sidebar's
   * followed-threads list does not hold (`/channels/threads/followed`,
   * `realtime_fallback`). That list holds only threads with unread replies,
   * so a thread read here and dropped from it reloads it (#triage:#389).
   */
  "followed_not_listed",
  /**
   * Not an Activity read: before that reload, the summaries of the threads a
   * reply came into (`GET /channels/:id/threads?parentMessageIds=`) are read
   * to see whether this person follows them (#proj-deploy:#102).
   */
  "followed_not_listed_ask",
  /**
   * `task:updated`: a task with a listed Activity row now waits on the reader
   * and the row doesn't say so, or says an older hand-over (it went to
   * someone else and back). Its `waiting` (shared taskWaitingOnYou.ts) is read
   * only with the row: that one row is re-read (`?ids=`;
   * older webs with `inbox_row_position_v1` off re-read the list). Only where
   * `task_waiting_on_you_v0` is on.
   */
  "task_waiting",
  /**
   * The app's list re-reads (#raft-architecture:#67, mobile#6626, 1.38.0),
   * split out of its `other`: an off-page `inbox_row` upsert or delete left
   * the total unread count unknown (`hasMore`).
   */
  "offpage_unread_uncertain",
  /** App: a remote Done for a row not on the loaded page. */
  "remote_done_offpage",
  /** App: a remote read for a row not on the loaded page. */
  "remote_read_offpage",
  /** App: a conversation's notification level changed. */
  "notification_level",
  /** App: a thread's followers changed (`thread:followers_updated`). */
  "thread_followers",
  /** App: a task with an Activity row was deleted. */
  "task_deleted",
  /** App: reminders changed. */
  "reminders",
] as const;

export type InboxRefreshTrigger = (typeof INBOX_REFRESH_TRIGGERS)[number];

export const INBOX_REFRESH_TRIGGER_HEADER = "X-Raft-Fetch-Trigger";
export const INBOX_REFRESH_COALESCED_HEADER = "X-Raft-Fetch-Coalesced";

/**
 * #244: why a live message (`message_new`) or thread reply (`thread_reply`)
 * could not patch its Activity row in place, so the web re-read the list. The
 * web sends one of these as `X-Raft-Fetch-Refused` with those two triggers
 * and `dm_new` / `read_persisted` / `row_undone` (#triage:#618, #632: why the row was not inserted, or the read not applied in place)
 * only, decided by the request the trigger is from (the read's first); the
 * server records exactly these values, anything else as `other`, and nothing
 * when the header is absent (an older web, any other read). Enum values only.
 */
export const INBOX_REFRESH_REFUSALS = [
  /** The loaded list has no row for the conversation. */
  "not_listed",
  /** The list is not settled (not the plain All list, loading, a read in flight), or the row's facet group is not loaded. */
  "not_settled",
  /** A listed row the per-row position rule does not take (a joint conversation), no live unread came with it, or the row has no seq yet. */
  "patch_incomplete",
  /** The incoming message has no safe seq (fail-closed). */
  "no_seq",
  /** The message is not newer than the row (late or out of order); a joint row: by createdAt, not after the row's latest message's or a time missing (#67). */
  "not_newer",
  /** The row already shows this message, and its first patch did not skip the re-read; it reads nothing (#triage:#618). */
  "repeat",
  /** The row already shows this message and this delivery counted it again (a late count): the re-read confirms the count (#triage:#618). */
  "repeat_counted",
  /** Older webs only: the patch was complete, but `inbox_message_inplace_v1` was off for this server (`eligible_sent`); the flag is retired. */
  "flag_off",
  /** The row's set of live messages counted since its last served answer is full. */
  "counted_cap",
  /** A channel message past a mute: only the per-row position rule may patch it, and it did not. */
  "muted",
  /** `thread:updated` carried no `latestReply` to patch with. */
  "no_reply",
] as const;

export type InboxRefreshRefusal = (typeof INBOX_REFRESH_REFUSALS)[number];

export const INBOX_REFRESH_REFUSED_HEADER = "X-Raft-Fetch-Refused";

/**
 * #244: why a `thread:updated` for a thread with no row in the loaded list
 * (`not_listed`) did not insert the row (web inboxThreadInsert.ts), so the list
 * was re-read; #triage:#618: also why a row re-read's row was not inserted
 * (web inboxRowInsert.ts insertAnsweredRows: `dm_new`, `message_new`, `thread_reply`, `row_follow_unknown`). Sent as
 * `X-Raft-Fetch-Refused-Detail` beside `X-Raft-Fetch-Refused: not_listed`; the server
 * records exactly these values, anything else as `other`. Enum values only.
 */
export const INBOX_INSERT_REFUSALS = [
  /** No live unread came with the reply. */
  "no_live",
  /** Replies may have been missed (the frame's count is not one past the entry's). */
  "reply_gap",
  /** The frame is another server's than the one on screen. */
  "other_server",
  /** `inbox_row_position_v1` was off for the server (older webs only: the flag check is retired). */
  "flag_off",
  /** The list is not settled for an in-place change (a filter, facet, scope or search; loading; the saved page). */
  "not_settled",
  /** A list re-read is already asked for (its answer stands for the row). */
  "read_pending",
  /** A local Done or read holds the row, or it is marked unread. */
  "row_held",
  /** The thread is not followed here (an older web; a current one says why it may still be listed, below). */
  "not_followed",
  /**
   * Not followed here, but the reply may still list the thread for this person,
   * so the unfollowed-thread skip kept the re-read; the suffix is the reason
   * (web inboxUnfollowedThreadReply.ts UnfollowedListingCause).
   */
  "not_followed_follow_unknown", "not_followed_followed", "not_followed_joint", "not_followed_system",
  "not_followed_own_reply", "not_followed_mentioned", "not_followed_dm_participant", "not_followed_parent_unknown",
  "not_followed_authored", "not_followed_overlay",
  /** The row sorts below the loaded window and more rows follow. */
  "below_window",
  /** The row can't be built from the frame (web inboxInsertedThreadRow.ts ThreadInsertRefusal). */
  "row_no_reply", "row_no_seq", "row_not_thread", "row_joint", "row_not_followed", "row_followed_mismatch",
  "row_parent_history", "row_parent_unknown", "row_own_mentions", "row_system", "row_loaded", "row_unjudged",
  "row_no_position", "row_not_newer", "row_unread_unknown", "row_mention_unknown", "row_reply_gap",
] as const;

export type InboxInsertRefusal = (typeof INBOX_INSERT_REFUSALS)[number];

export const INBOX_REFRESH_REFUSED_DETAIL_HEADER = "X-Raft-Fetch-Refused-Detail";

/**
 * Which read source answered `GET /api/channels/inbox`: `risingwave` (the
 * serving views) or `postgres` (the canonical read: search, guest access,
 * forced). A stale answer from the overload cache says the source of the read
 * it kept. Absent for an answer no conversation read made (an app's object
 * scope, an empty Pinned or Saved). The web copies it unchanged into its drift
 * check (`inbox.inplace.backend`).
 */
export const INBOX_BACKEND_HEADER = "X-Raft-Inbox-Backend";
export const INBOX_BACKENDS = ["risingwave", "postgres"] as const;
export type InboxBackend = (typeof INBOX_BACKENDS)[number];
