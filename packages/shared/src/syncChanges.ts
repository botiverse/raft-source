// GET /api/sync/changes: what changed for one viewer (a human in one server)
// since their cursor, read from the server's change_log (migration
// 0450_change_log.sql). The log records only which entity changed; each
// upsert carries the entity rebuilt now for this viewer, the same JSON the
// list endpoint of its snapshot returns (SYNC_SNAPSHOT_ENDPOINTS).
//
// Client loop:
//   1. No cursor yet: GET /api/sync/changes (no `since`) returns the current
//      cursor and no changes. Take the snapshots, then pull from that cursor.
//      Changes that the snapshots already contain may come again; apply every
//      change as an upsert/delete by (entity, id), so a duplicate is harmless.
//   2. GET /api/sync/changes?since=<cursor>: apply `changes` in order, store
//      `cursor`; while `hasMore`, call again at once with the new cursor.
//   3. `reset` set: drop the cursor's state, take `reset.snapshots`, continue
//      from the returned cursor (`changes` is empty).
//   4. inbox_row capability (`capabilities=inbox_row`, SyncInboxRowChange):
//      apply `inbox_row` changes to the held Activity rows; `inboxReset` set:
//      retake the inbox snapshot (`changes` still apply).
//
// Pull failures (web syncChangesClient.ts and the mobile app follow this, so a
// deploy rollout does not send every open client into a full reload at once):
//   - Transient: no response (network error, the client's own timeout), 5xx,
//     408, 429. The cursor may still be good: keep it, reload nothing.
//   - Anything else drops the cursor at once: 400 `invalid_cursor` (and other
//     400s), 401, 403, any other 4xx, a malformed response (no `cursor`).
//   - The second transient failure in a row on the same cursor drops it. The
//     count lives with the cursor and resets on a success or a new cursor.
//   - After a kept failure, pull once more 30–60 s later (random jitter),
//     unless another pull starts first. Never retry at once, never loop: that
//     pull either succeeds or is the second failure.
//   - A dropped cursor means: take a new cursor and every snapshot (step 1),
//     spread over time as for a reconnect.
//   - Store the cursor only once the whole pull (every `hasMore` page)
//     succeeded; a failure on a later page pulls again from the first cursor.
//
// Compatibility (clients must keep to it; the server relies on it to add
// entities and ops without a client release first):
//   - an unknown `entity`: skip the change;
//   - a known entity with an unknown `op`: re-read that entity (take its
//     SyncSnapshotName, or for `message` / `task` the list it belongs to);
//   - an unknown snapshot name in a list: take every snapshot you know.
// New entities, ops and fields are added, never renamed or removed.
//
// Cursor rollback (inbox_row capability): a capable cursor carries a message
// position (`c1.<seq>.<h>.m<mseq>.<mh>`). A server from before it answers such
// a cursor 400 `invalid_cursor`, so a client drops it and takes every snapshot
// (above): a rollback costs one full resync per client, never lost changes.

/** Opaque position in the change log. Echo it back unchanged; never parse or compare it. */
export type SyncChangesCursor = string & { readonly __brand: "SyncChangesCursor" };

/**
 * A snapshot the client (re)takes, and the existing endpoint that serves it.
 * `channels` is both lists: a channel change can be a DM (type "dm"). A
 * snapshot whose endpoint refuses this viewer (machines without the
 * `viewMachines` capability, server_members for a guest) is left out of their
 * reset and scope snapshot lists, and that entity's changes (upserts and
 * deletes) are never delivered to them.
 */
export const SYNC_SNAPSHOT_ENDPOINTS = {
  channels: ["GET /api/channels", "GET /api/channels/dm"],
  channel_members: ["GET /api/channels/:id/members"],
  server_members: ["GET /api/servers/:id/members"],
  agents: ["GET /api/agents"],
  inbox: ["GET /api/channels/inbox"],
  unread: ["GET /api/channels/unread"],
  followed_threads: ["GET /api/channels/threads/followed"],
  machines: ["GET /api/servers/:id/machines"],
  sidebar_order: ["GET /api/servers/:id/sidebar-order"],
  server_order: ["GET /api/servers/order"],
  /** Per channel: each channel's task list (see the `task` entity). */
  tasks: ["GET /api/tasks/channel/:id"],
} as const satisfies Record<string, readonly string[]>;

export type SyncSnapshotName = keyof typeof SYNC_SNAPSHOT_ENDPOINTS;

export const SYNC_SNAPSHOT_NAMES = Object.keys(SYNC_SNAPSHOT_ENDPOINTS) as SyncSnapshotName[];

/**
 * What a channel scope added or removed invalidates (that channel's rows).
 * `tasks` is left out on purpose: web clients released before it treat an
 * unknown name here as "take every snapshot", on every channel join. A client
 * that keeps task lists also (re)reads that channel's tasks on `added`, and
 * drops them on `removed`.
 */
export const SYNC_CHANNEL_SCOPE_SNAPSHOTS = ["channels", "channel_members", "inbox", "unread"] as const satisfies readonly SyncSnapshotName[];

/**
 * Entities whose upsert carries a row:
 * - channel: a GET /api/channels item, or a GET /api/channels/dm item for a
 *   DM. `delete` = the channel is no longer in either list for this viewer
 *   (deleted, archived, or no longer visible).
 * - channel_member: id `<channelId>:user:<userId>` or `<channelId>:agent:<agentId>`;
 *   the row is that member's item in `humans` / `agents` of
 *   GET /api/channels/:channelId/members. `delete` = not in that roster for
 *   this viewer.
 * - server_member: id = user id; a GET /api/servers/:id/members item.
 * - agent: id = agent id; a GET /api/agents item.
 * - machine: id = machine id; an item of `machines` in
 *   GET /api/servers/:id/machines. Only for viewers holding `viewMachines`.
 *   Also sent for each online/offline transition `machine:status` pushes; the
 *   row carries the status the machine has at the pull. A machine whose
 *   server replica dies with its socket open turns offline without one: only
 *   a reload of `machines` shows that.
 * - sidebar_order: id = server id; the GET /api/servers/:id/sidebar-order body.
 * - server_order: id = the viewer's user id; the GET /api/servers/order body.
 * - message (RFC 082 §4.4): id = message id; the message as the viewer's
 *   message list of its conversation (GET /api/messages/channel/:channelId)
 *   holds it, its `channelId` the viewer's own conversation. Sent when a
 *   message the client may already hold changed in place (an edit or
 *   delete, a card update, a reaction, a new attachment preview, a
 *   Slack-bridged edit or reaction): replace that message in the store by id;
 *   a message the store does not hold needs nothing. Upserts only, and only
 *   to viewers who can read the message; it has no snapshot (a known op this
 *   client doesn't handle: refresh the open conversation's messages).
 * - task (#wg-task-v2:7b87bf4a): id = task id; the task as
 *   GET /api/tasks/channel/:channelId lists it for this viewer, `channelId`
 *   the viewer's own channel (a joint's local projection). Logged by a
 *   trigger on every create, delete and change the list shows. A task moved to
 *   another channel is a delete in the old channel's scope and an upsert in
 *   the new one. Its `delete` carries `channelId` too (SyncTaskDelete), so a
 *   client keeping task lists per channel need not search them all. It also
 *   has op `resnapshot` (SyncTaskResnapshot): id = a channel id, re-read that
 *   channel's task list (a bulk change logged once per channel, not per task).
 *   The task conversation's unread state and messages still come as
 *   `conversation` and `message` changes.
 *
 * server_member, agent and machine are server-wide: a change to a row this
 * viewer's list does not show them is not sent at all (no delete either), and
 * a `delete` only names an entity they could be shown.
 */
export type SyncRowEntity = "channel" | "channel_member" | "server_member" | "agent" | "machine" | "sidebar_order" | "server_order" | "message" | "task";

export type SyncEntity = SyncRowEntity | "conversation" | "scope" | "inbox_row";

/**
 * The row type per entity. The rows are the list endpoints' items, which
 * have no shared type yet: a client passes its own item types,
 * e.g. `SyncChange<{ channel: Channel | DMChannel; ... }>`.
 */
export type SyncRowTypes = Record<SyncRowEntity, object>;

export type SyncRowChange<Rows extends SyncRowTypes = SyncRowTypes> = {
  [E in Exclude<SyncRowEntity, "task">]:
    | { seq: number; entity: E; id: string; op: "upsert"; row: Rows[E] }
    | { seq: number; entity: E; id: string; op: "delete" };
}[Exclude<SyncRowEntity, "task">]
  | { seq: number; entity: "task"; id: string; op: "upsert"; row: Rows["task"] }
  | SyncTaskDelete
  | SyncTaskResnapshot;

/** A task left this viewer's list of `channelId` (deleted, moved away, no longer visible). */
export type SyncTaskDelete = { seq: number; entity: "task"; id: string; op: "delete"; channelId: string };

/** Re-read the task list of channel `id` (GET /api/tasks/channel/:id): many of its tasks changed at once. */
export type SyncTaskResnapshot = { seq: number; entity: "task"; id: string; op: "resnapshot" };

/**
 * The viewer's own state of a conversation (read position, inbox done,
 * thread follow / done) changed: refresh it from the inbox, unread and
 * followed-thread snapshots. `refSeq` = the read position it moved to, when
 * the change was one (a larger refSeq is the newer read state); null otherwise.
 *
 * Per-kind current state (additive): one sub-object for each kind of change
 * this page saw for the conversation (several kinds in one page: all of them),
 * holding that state as it is when the page is built, not as of the change.
 * A kind whose state row no longer exists is left out: refresh the row (e.g.
 * GET /api/channels/inbox?ids=<id>) instead.
 * - read: the read cursor; readSeq / readStateVersion as an inbox row's
 *   maxReadSeq / readStateVersion, markedUnread as its readState's.
 * - done: the channel / DM inbox state; doneFrontierSeq as the inbox row's
 *   (see SyncConversationDoneState for how to apply it to a list row).
 * - follow: the viewer's follow of a thread or task conversation; `threadDone`
 *   = that thread marked done.
 *
 * inbox_row capability only: also when the conversation's Activity row
 * changed for a reason none of the kinds covers (a mention Done, a mute or
 * unmute, a retracted message), with no sub-object for it and refSeq null (or
 * the group's read position). Usually with an `inbox_row` for the same id;
 * without one, re-read the row via ?ids= (SyncInboxRowChange).
 */
export type SyncConversationChange = {
  seq: number;
  entity: "conversation";
  id: string;
  op: "stale";
  refSeq: number | null;
  read?: SyncConversationReadState;
  done?: SyncConversationDoneState;
  follow?: SyncConversationFollowState;
};

export type SyncConversationReadState = {
  readSeq: number;
  readStateVersion: number;
  /** Manually marked unread with nothing countable (see InboxScopeReadFrontier); present only when true. */
  markedUnread?: true;
};
/**
 * The viewer's channel / DM inbox Done state. `doneFrontierSeq` (a decimal
 * string, or null) is the conversation's latest message seq in its storage
 * channel, read when the page is built.
 *
 * Do not compare against a list row's doneFrontierSeq: the serving paths
 * fill it differently (PG from the read-state authority query, RisingWave by
 * copying the row's latestActivitySeq). To decide whether a done applies to a
 * row, compare
 * done.doneFrontierSeq with the row's latestActivitySeq (as numbers):
 * row.latestActivitySeq <= doneFrontierSeq → done covers the row; greater →
 * newer activity, keep it; either missing → refresh the row with ?ids=.
 */
export type SyncConversationDoneState = { done: boolean; doneFrontierSeq: string | null };
export type SyncConversationFollowState = { followed: boolean; threadDone: boolean };

/**
 * The viewer gained (`added`) or lost (`removed`) a channel or a server: take
 * `snapshots` for it (added), or drop everything held under it (removed).
 * `id` = the channel id (scopeKind channel) or the server id (scopeKind server).
 */
export type SyncScopeChange = {
  seq: number;
  entity: "scope";
  id: string;
  op: "added" | "removed";
  scopeKind: "channel" | "server";
  snapshots: SyncSnapshotName[];
};

/**
 * The capability a client names in GET /api/sync/changes?capabilities=<list>
 * (comma-separated; unknown names are ignored) to receive `inbox_row` changes
 * and `inboxReset`. Without the capability the response is exactly as before.
 * Guests get nothing new (their inbox is not read from RisingWave).
 */
export const SYNC_CAPABILITY_INBOX_ROW = "inbox_row";

/**
 * inbox_row.v2 (#raft-architecture:#67, contract cases rule `sync_inbox_pull`):
 * GET /api/sync/changes?capabilities=inbox_row.v2. Everything v1 does, plus
 * every answer states what it served (`inboxRows`), the `not_listed` delete,
 * `historyCutoff`, the `rows_unavailable` reset, and the inbox first window's
 * `syncCursor` (SyncInboxSnapshotCursor). A server that does not know `.v2`
 * answers as v1 (no `inboxRows`). Client rule: shared reduceInboxRowsPull.
 */
export const SYNC_CAPABILITY_INBOX_ROW_V2 = "inbox_row.v2";

/** Rows a v2 pull says nothing about: the client keeps them from list reads (joint conversations; object rows on activity:changed). */
export type SyncInboxRowsExcluded = "joint" | "object";

/**
 * inbox_row.v2: what this answer served, on every v2 answer.
 * - ok: the answer speaks for every row but `excludes`.
 * - held: the rows could not be read (the read model is down or overloaded):
 *   `cursor` is `since` unchanged, `changes` is empty, `retryAfterMs` is set.
 *   Keep the cursor, pull again after `retryAfterMs`, read no list. Past the
 *   30 s hold bound the server sends inboxReset `rows_unavailable` instead.
 * - off: the rows are not served for this viewer (a guest, or a deployment
 *   without RisingWave; stated on every answer, it can turn on later). Keep the rows in list mode; ask the capability
 *   again only on a bootstrap (cold start, manual refresh, reconnect) and
 *   otherwise no more often than every 10 minutes. An `ok` answer in list
 *   mode switches back to sync and takes a snapshot (the rows came from list
 *   reads).
 *
 * `streamOnly` (#raft-architecture:#67 §6.0, additive): the server's
 * `activity_stream_only_v0` flag for this viewer's server, stated on every v2
 * answer (off and held included). Absent (an older server) = false. A client
 * follows the stream-only rule (the list read is a bootstrap only; contract
 * cases rule `sync_inbox_stream_only`) only while the latest answer says true
 * and its state is `ok` or `held`. true → false (or the state going `off`):
 * back to today's list triggers with one first-window read at once; false →
 * true: take a snapshot, then follow the stream.
 */
export type SyncInboxRowsServed = { version: 2; state: "ok" | "held" | "off"; excludes?: SyncInboxRowsExcluded[]; streamOnly?: boolean };

/**
 * inbox_row.v2: fields GET /api/channels/inbox adds to a first-window answer
 * (offset 0; later pages never carry them). `syncCursor` (in the cursor format
 * of GET /api/sync/changes) is a position the content has reached: it may be
 * older than the rows, never newer, so a pull from it may re-send a row the
 * snapshot holds (a whole-row upsert, harmless). On a bootstrap (cold start,
 * manual refresh, inboxReset) pull from it at once. null: re-read the first
 * window after `retryAfterMs`; never take a cursor first and read the list
 * second. Absent (a server before v2): the v1 loop.
 *
 * `since`: the first-window read takes an optional `since=<the cursor the
 * client holds>` (a bootstrap after an inboxReset, a manual refresh or a
 * reconnect; none on a cold start). The server answers `syncCursor` = the
 * older of `since` and its own position, compared part by part, so a pull
 * from it misses neither the other entities' changes after `since` nor the
 * inbox changes the snapshot does not hold (a replay is harmless). With no
 * `since` it answers its own position. A `since` it cannot parse, or one from
 * another epoch, gets `syncCursor: null` with `retryAfterMs`, never its own
 * position alone. The client sends it as it holds it (cursors stay opaque)
 * and takes the answered `syncCursor` as it is.
 */
export type SyncInboxSnapshotCursor = { syncCursor: SyncChangesCursor | null; retryAfterMs?: number };

/**
 * inbox_row.v2 (#raft-architecture:#67 §4, Tenny 547281f9 option (i)): the
 * viewer's Activity totals for "All", computed at the answer's cursor or
 * later, never earlier. A pull that carries at least one `inbox_row` change,
 * and the bootstrap pull after a first-window read, carry it; a held answer
 * never does. The client replaces its totals with it whenever present: no
 * local arithmetic on totals, and no list read to correct them. Between
 * pulls a live message may move the shown count by one; the next totals
 * overwrite it. Filtered views keep the counts of their own list read.
 */
export type SyncInboxTotals = {
  totalCount: number;
  totalUnreadCount: number;
  activeUnreadCount: number;
  groups: { key: string; count: number; unreadCount: number }[];
  objectCount: number;
  objectUnreadCount: number;
};

/**
 * One Activity row (inbox_row capability): `id` = the row's own id, as
 * GET /api/channels/inbox?ids= takes it (a channel / DM row's channelId, a
 * thread / task row's threadChannelId). At most one change per id per response.
 *
 * - upsert: `row` is that row as GET /api/channels/inbox?ids=<id> answers it
 *   now (byte for byte). Apply it as that answer: the same merge
 *   (reduceActivityRow's `answer`, readSeq kept as the higher of the two). An
 *   upsert whose `row.latestActivitySeq` is below the held row's is ignored;
 *   equal replaces. `source`: `log` = rebuilt for a change_log change (a read,
 *   Done, a mention Done, follow, leave, mute / unmute, a retracted message,
 *   the channel renamed, the task's status); `message` = rebuilt because a
 *   new message reached it.
 * - delete: the row left the inbox. `reason`: `done` (marked Done, or a
 *   mention Done; `position` = the Done's frontier: the conversation's latest
 *   seq when it was done) or `left` (the viewer lost the conversation, or it
 *   was archived or deleted; `position` null). Apply it when `position` is null
 *   or position >= the held row's latestActivitySeq (as BigInt); otherwise a
 *   newer message brought the row back: keep it.
 *   inbox_row.v2 only: `not_listed` (`position` null), the row is not listed
 *   for the viewer any more for a reason with no change of its own (unfollow,
 *   an undone Done, a task deleted or moved, a thread or task row under a
 *   channel the viewer lost): remove it as `left`. A v1 client only gets
 *   `done` and `left`.
 *
 * Changes of `conversation` keep coming as before, usually with an
 * `inbox_row` for the same id. A `conversation` change with no `inbox_row`
 * for its id in the same response: re-read it via ?ids= as before.
 * Shared apply: applySyncInboxRowChange (activityRowPosition.ts).
 */
export type SyncInboxRowChange<Row extends object = object> =
  | { seq: number; entity: "inbox_row"; id: string; op: "upsert"; row: Row; source: "log" | "message" }
  | SyncInboxRowDelete;

export type SyncInboxRowDelete = { seq: number; entity: "inbox_row"; id: string; op: "delete"; position: string | null; reason: "done" | "left" | "not_listed" };

export type SyncChange<Rows extends SyncRowTypes = SyncRowTypes> = SyncRowChange<Rows> | SyncConversationChange | SyncScopeChange | SyncInboxRowChange;

/**
 * - too_old: the cursor is older than the change log keeps (7 days).
 * - too_many: more changes than one catch-up should page through.
 * - forced: the server asked every client to resnapshot.
 */
export type SyncResetReason = "too_old" | "too_many" | "forced";

export type SyncChangesResponse<Rows extends SyncRowTypes = SyncRowTypes> = {
  cursor: SyncChangesCursor;
  /** true: call again immediately with `cursor`. */
  hasMore: boolean;
  changes: SyncChange<Rows>[];
  reset: null | { reason: SyncResetReason; snapshots: SyncSnapshotName[] };
  /** inbox_row.v2 only (absent otherwise): what this answer served (SyncInboxRowsServed). */
  inboxRows?: SyncInboxRowsServed;
  /**
   * inbox_row.v2 only: the viewer's history window. Drop the rows the answer
   * speaks for (not `inboxRows.excludes`) whose latest activity time is before
   * it (ISO 8601); a row ageing out of the window gets no change of its own.
   * null: no window.
   */
  historyCutoff?: string | null;
  /** inbox_row.v2 only: the totals at this answer (SyncInboxTotals); absent on an answer with no inbox_row change and on a held one. */
  inboxTotals?: SyncInboxTotals;
  /**
   * inbox_row capability only (absent otherwise): retake the inbox snapshot.
   * `changes` still apply (it does not empty them); the cursor continues.
   * - init: the cursor came without a message position (a cursor from before
   *   the capability); the response's cursor has one now.
   * - too_many: more inbox rows changed by messages than one pull pages through.
   * - held_too_long: a row's newest message, or the viewer's own change of it
   *   (a Done, a mute), has not reached the inbox read model within 30 s. Comes with `retryAfterMs`: take the snapshot after
   *   that delay (the snapshot is read from the same lagging read model).
   * - rows_unavailable: the inbox read model could not be read for 30 s (the
   *   server holds the cursor meanwhile, with `retryAfterMs` and no changes);
   *   the response's `changes` go on without their rows. Comes with
   *   `retryAfterMs`, as held_too_long.
   * A reason a client does not know is a reset all the same: retake the inbox snapshot.
   */
  inboxReset?: SyncInboxReset | null;
  /**
   * inbox_row capability only, present only while the server holds back a row
   * whose read model has not caught up with its newest message or with the
   * viewer's own change of it (a Done, a mute; the changes after that one wait
   * with it, so the cursor stays before it): pull again
   * (from `cursor`) after about this many milliseconds, even without a new
   * event. Not `hasMore`: the row is not ready yet, so pulling at once would loop.
   * Also while the inbox read model cannot be read (no changes then, the cursor unmoved).
   * With inboxReset held_too_long or rows_unavailable: take the inbox snapshot after this delay.
   */
  retryAfterMs?: number;
};

export type SyncInboxResetReason = "init" | "too_many" | "held_too_long" | "rows_unavailable";
export type SyncInboxReset = { reason: SyncInboxResetReason; snapshots: ["inbox"] };
