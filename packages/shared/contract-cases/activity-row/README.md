# Activity row contract cases

The rules an Activity row is kept by between inbox answers, written once
as cases that web, the app (Kotlin Multiplatform) and the server run. Task:
#triage:#244 (the inbox redesign: snapshot + ordered events). Same format
family as [`../unread/`](../unread/README.md); this directory has its own
schema.

- **`position`**: the per-row position rule. A served row says what it has
  counted up to (its `latestActivitySeq`, P). The client applies live
  messages above P, ignores one it already applied, and re-reads **that one
  row** (`GET /api/channels/inbox?ids=<row>`, never the list) when a message
  at or below P was not applied by it, when an answer arrives after a commit
  order inversion, or when the row has no position.
- **`predicate`**: does a live message count as unread on its row for this
  viewer, and does it light the @.
- **`sync_inbox_row`**: how a GET /api/sync/changes `inbox_row` change
  (`SyncInboxRowChange`, inbox_row capability) applies to the held row. An
  upsert is an `answer` step (the same merge; its row may carry `readSeq`),
  a delete a `syncDelete` step. Shared: `applySyncInboxRowChange`. What the
  server sends when (the message arm holding a row, the cursor's message
  position) is server-only and pinned by
  `packages/server/src/routes/syncChanges.inboxRows.api.test.ts`
  (`sync_own_message_m_advances`, `sync_held_row_not_sent_m_stops` there).
- **`read_state_fold`**: how the read-state ledger's accepted state for the
  row's conversation becomes the row's read seq and Mark as Unread ceiling
  (slock#15307 ↔ mobile#4924). Each client folds it itself (web
  `inboxRowReadSeq.ts` `takeLedgerReadEvents`, the app's ledger); there is no
  shared function, so the shared check validates these cases and the client
  loaders run them. See [The fold rule](#the-fold-rule-read_state_fold).
- **`left_out`**: what an answer that leaves the row out does to it, after a
  live message on this client may have moved it forward
  (#raft-architecture:#66). Shared: `activityRowLeftOut`. See
  [The left-out rule](#the-left-out-rule-left_out).
- **`sync_inbox_pull`**: what an `inbox_row.v2` pull answer
  (`capabilities=inbox_row.v2`) or a bootstrap's first-window inbox answer does
  to the client's sync cursor, the rows it holds and its next request
  (#raft-architecture:#67, #68): `held`, the `rows_unavailable` backoff,
  `not_listed`, `historyCutoff`, `excludes`, `syncCursor`, `state: off`.
  Shared: `reduceInboxRowsPull` (`inboxRowsPull.ts`). Web and the app each
  consume v2 in their own store and pass these cases (Tenny c9436c2e: one
  contract, no shared core). What the server sends for them (`inboxRows`
  off / held / ok with `excludes`, `historyCutoff`, `not_listed` and when) is
  pinned by `packages/server/src/routes/syncChanges.inboxRowsV2.api.test.ts`,
  which checks each answer against the pull step of the case it feeds. See
  [The pull rule](#the-pull-rule-sync_inbox_pull).
- **`sync_inbox_stream_only`**: what the stream-only rule adds to it
  (#raft-architecture:#67 §6, server flag `activity_stream_only_v0`, stated
  on every v2 answer as `inboxRows.streamOnly`): the list read is a bootstrap
  only; the client's own triggers, pages, own actions, a filtered view and
  time passing (the no-answer watchdog) on its cursor, rows, totals and next
  request. Shared: `reduceInboxRowsPull` too. See
  [The stream-only rule](#the-stream-only-rule-sync_inbox_stream_only).
- **`inplace_check`**: the in-place reconcile check
  (`activity:inplace_check`) a client records when a row re-read's answer
  comes, and above all when that answer is behind the row: which row is
  judged, the result's name, and whether the check is sampled. Telemetry
  only; the row itself follows the position rule. See
  [The in-place check rule](#the-in-place-check-rule-inplace_check).

Shared implementation: [`reduceActivityRow`](../../src/activityRowPosition.ts)
and [`activityLiveUnread`](../../src/activityUnreadPredicate.ts) in
`@botiverse/raft-shared`. Web applies them with the server flag
`inbox_row_position_v1` on (step 2, `packages/web/src/store/inboxRowPosition.ts`);
off, web keeps its earlier live patch.

Plain JSON, no dependencies: `case.schema.json` (JSON Schema 2020-12) and one
case per file in `cases/`.

## A case

```json
{
  "formatVersion": 1,
  "id": "reverse_commit_live_after_answer",
  "rule": "position",
  "title": "101 commits before 100; the answer at 101 misses 100, and live 100 arrives after it: re-read the row once",
  "status": "agreed",
  "given": { "row": { "unreadCount": 0, "hasMention": false, "position": "99", "mentionOnly": false } },
  "steps": [
    { "act": "answer", "row": { "unreadCount": 1, "hasMention": false, "position": "101", "mentionOnly": false } },
    { "act": "liveMessage", "seq": "100", "counts": true, "mentionsViewer": false },
    { "act": "answer", "row": { "unreadCount": 2, "hasMention": false, "position": "101", "mentionOnly": false } }
  ],
  "expect": { "row": { "unreadCount": 2, "position": "101" }, "reread": true }
}
```

| Field | Meaning |
| --- | --- |
| `formatVersion` | `1`. See [Versioning](#versioning). |
| `id` | The file name without `.json`, `snake_case`. Predicate cases start with `predicate_`. |
| `rule` | `position`, `predicate`, `sync_inbox_row`, `read_state_fold`, `left_out`, `sync_inbox_pull`, `sync_inbox_stream_only`, `joint_live` or `inplace_check`. |
| `title`, `why` | What the case says, and why the rule is so. |
| `status` | `agreed`, or `pending-product-decision`: not agreed between the sides yet (see [Not agreed yet](#not-agreed-yet)). |
| `sources` | Where web / app / server implement it today. Documentation only. |
| `knownGaps` | An agreed rule a side does not follow yet: `{client, reason, followUp}` (`client`: `web`, `app`, `server`). That side skips the case and reports the reason. |
| `given` | `position`, `sync_inbox_row`, `read_state_fold`, `left_out`, `inplace_check`, `joint_live` (with `messageId`): `row`, the row as its last answer delivered it (nothing applied yet). `predicate`: `viewer {type, id}`, `scope`, `message`. `sync_inbox_pull`: `session {cursor, rows, totals?}`, the client's cursor (`null`: none yet) and the rows it holds. `sync_inbox_stream_only`: the same, plus `streamOnly?` (the latest answer said true; absent: false), `loadedThrough?` (where the loaded pages end, an activity time; absent or `null`: the end of the list) and `received?` (the row ids received from the stream or the bootstrap since the last bootstrap). |
| `steps` | `position`, `sync_inbox_row`, `read_state_fold`, `left_out`, `sync_inbox_pull`, `sync_inbox_stream_only`, `joint_live`, `inplace_check` (`liveMessage`, `answer`, `read`): acts in order. `predicate`: always `[]`. |
| `checkpoints` | `position`, `sync_inbox_row`, `left_out`: `{afterStep (1-based), row?, reread?}`; `sync_inbox_row` and `left_out` also `removed?`. `read_state_fold`: `{afterStep, row?, events?}`. `joint_live`: `{afterStep, row?, reread?}`. `sync_inbox_pull`, `sync_inbox_stream_only`: `{afterStep, session}`. `inplace_check`: `{afterStep, row?, checks?}`. |
| `expect` | `position`: `{row?, reread}`. `sync_inbox_row`, `left_out`: `{row?, reread, removed?}`. `read_state_fold`: `{row?}`. `joint_live`: `{row, reread?}` (`reread`: a live message was placed for a re-read). `predicate`: `{verdict}`. `sync_inbox_pull`, `sync_inbox_stream_only`: `{session}`. `inplace_check`: `{row?, checks}` (`checks`: the last step's). |
| `decision` | Pending cases only: `{question, owner, candidates[]}`. |

### The row (`given.row`, an `answer`'s `row`)

`{unreadCount, hasMention, position, mentionOnly, readSeq?}`: the served row's unread
inputs. `position` is its `latestActivitySeq`, or `null` when the server could
not pair it with the row's latest message: such a row takes no live patch.
`readSeq` (optional, an answer's row): the read position served with it (the
row's `maxReadSeq`); merged as a read is, so the row keeps the higher read seq
and a Mark as Unread ceiling still holds. `messageId` (`joint_live` only, required
there; also in an expected `row`): the row's latest message (a thread's
`latestActivityMessageId`, a channel or DM's `lastMessageId`). `messageAt`
(`joint_live` only, required there, `null`: unknown; also in an expected `row`):
that message's server-stored createdAt (a channel or DM's `lastMessageAt`, a
thread's `lastActivityAt`). `replyCount` (`joint_live` only, optional): a thread
row's reply count; absent, a channel or DM row.

### Seqs are decimal strings

Every seq in a case (a row's `position`, a `liveMessage`'s or a `read`'s
`seq`, an expected `position`) is a canonical decimal string
(`^(0|[1-9][0-9]*)$`), as the server sends `latestActivitySeq`.
`messages.seq` is a 64-bit bigserial, and a floating-point number loses
precision past 2^53. Loaders keep seqs as strings or exact 64-bit integers
(BigInt, Kotlin `Long`) and compare them exactly, never as `Number`/`Double`.
`seq_above_2_53` (9007199254740993 vs 9007199254740992) fails a float
compare. The shared reducer takes and returns decimal strings and compares
them with `compareActivityRowSeq`. A
`mentionOnly` row (a mention with nothing else unread) has the highest
mention seq as its position.

### Acts (`position`)

`act` is the discriminator (kotlinx.serialization: `classDiscriminator = "act"`).

| Act | Fields | Meaning |
| --- | --- | --- |
| `liveMessage` | `seq`, `counts` (`true`/`false`/`null`), `mentionsViewer`, `messageId` and `createdAt` (`joint_live` only, required there; `createdAt` `null`: the event has none) | A live message of the row's conversation arrives, with the predicate's verdict for it. `counts: null` = it cannot be judged (re-read the row). |
| `answer` | `row` | An inbox answer with this row arrives (a list read or a single-row re-read). |
| `read` | `seq` | The viewer's read up to `seq` is applied (a persisted read, a read change's `refSeq`). |
| `localRead` | `seq`, `messageId?` (`joint_live` only) | position and `joint_live` only: a read made here, not yet persisted (a local read hold). It covers the applied seqs at or below seq and never a live message above it. A loader without a local hold applies it as read. `joint_live`: the read of the message the row shows, held by its id (`seq` is display only). |
| `markUnread` | none | The viewer marks the conversation unread (the read cursor moves back). |
| `recount` | `seq`, `throughSeq`, `unreadCount`, `hasMention` | position only: the client re-counts the conversation from its loaded messages under the read cursor it holds (web: a read-state projection after a message load, a live message or a gap sync) and would raise the row shown read. Judged by `seq`, the newest message it COUNTED: at or below the row's read seq the row stays read; past it, the row takes the re-count's unread and @. `throughSeq`, the newest message it LOADED (a quiet line, the viewer's own), is never compared. Only the raise of a row shown read is this act's. A loader that does not re-count from loaded messages (the app) skips it. |
| `syncDelete` | `position` (seq or `null`), `reason` (`done`/`left`/`not_listed`) | `sync_inbox_row` only: an `inbox_row` delete arrives. |
| `leftOut` | `by` (`firstWindow`/`rowRead`) | `left_out` only: an answer that leaves the row out arrives: a first-window list answer (offset 0), or a single-row re-read asked for this row that the client accepts as decisive (rule `left_out` 3: after its retries while the view may be behind). |
| `readState` | `readStateVersion`, `maxReadSeq`, `markedUnread?` (only `true`) | `read_state_fold` only: the ledger is offered this read state (a `read_state:updated`, a sync read change, a served row's `readState`); a version at or below the one held is stale. Then the fold runs. |
| `readStateGone` | none | `read_state_fold` only: the ledger holds no read state for the conversation any more (a served row's `readState` absent: the cursor row was deleted, e.g. access lost). Then the fold runs. |
| `pull` | `cursor`, `inboxRows? {version: 2, state, excludes?, streamOnly?}`, `changes`, `inboxReset? {reason}`, `retryAfterMs?`, `historyCutoff?`, `inboxTotals?` | `sync_inbox_pull` and `sync_inbox_stream_only` only: a v2 pull answer arrives. `changes` are its `inbox_row` changes in order: an upsert is a pull row with `op: "upsert"`, a delete `{op: "delete", id, position, reason}`. Other entities are not modelled. `streamOnly`: the server's `activity_stream_only_v0` for the viewer (absent: false). |
| `snapshot` | `syncCursor` (cursor or `null`), `retryAfterMs?`, `rows`, `totals?`, `hasMore?` | `sync_inbox_pull` and `sync_inbox_stream_only` only: a bootstrap's first-window inbox answer (offset 0) arrives. `hasMore` (stream-only): the list goes on past it; absent: it ends here. |
| `snapshotFailed` | none | `sync_inbox_pull` and `sync_inbox_stream_only` only: a bootstrap's first-window read fails. |
| `page` | `rows`, `hasMore?` | `sync_inbox_stream_only` only: a later page (offset > 0) of the All list arrives. |
| `trigger` | `trigger` (`socket`/`reconnect`/`foreground`) | `sync_inbox_stream_only` only: something asks for a pull. |
| `wait` | `ms` | `sync_inbox_stream_only` and `joint_live` only: time passes with nothing else happening. The cases' only clock. |
| `pullFailed` | none | `sync_inbox_stream_only` only: a pull gets no answer at all (network error, timeout, 5xx). |
| `liveUnread` | `id`, `seq?`, `kind?` (`joint`) | `sync_inbox_stream_only` only: a live message the predicate counts arrives for that row. `seq`: the message's seq as the socket event carries it; a pull answer is then expected to reflect it (stream-only rule 10). `kind`: the message's conversation is one the pull excludes (joint), its row held or not: no expected seq. |
| `ownAction` | `action` (`markRead`/`done`/`markAllRead`), `id` (not for `markAllRead`) | `sync_inbox_stream_only` only: the viewer's own action, applied at once. |
| `ownActionFailed` | `action`, `id` (as `ownAction`) | `sync_inbox_stream_only` only: that action failed. |
| `filteredList` | `ids` | `sync_inbox_stream_only` only: a filtered view's own list answer (its entry read or a re-read) arrives with the rows it shows. |
| `leaveFilteredView` | none | `sync_inbox_stream_only` only: back to All. |

The rule, in full (design doc "Fact 1"):

1. Live `seq > P` and not applied: apply it (count it if `counts`; a mention
   lights the @). An applied `seq` lower than one already applied since the
   last answer is an **inversion**.
2. Live `seq > P` already applied: ignore it (the same message again).
3. Live `seq <= P`: re-read the row (it may have committed after a higher seq).
   Since the applied set resets on every answer, a copy of a seq an answer
   already covered also re-reads (`duplicate_covered_by_answer_rereads`).
4. A row with `position: null`: every live message re-reads it.
5. An answer at `Pa < P`: keep the row. Otherwise take the answer and apply
   again the seqs applied above `Pa`; those at or below `Pa` are trusted as
   counted in it, unless an inversion was seen: then re-read the row. An
   older answer is kept out whether or not a live message came first
   (`older_answer_kept`, `older_answer_kept_no_live`).
6. A mention-only row: a counted message above it, a counted mention
   included, makes it a normal unread row; a mention that does not count (a
   muted conversation) lights the @ and keeps it mention-only.
7. A read at or past the shown position clears the unread and @. A read below
   it, on a mention-only row, or on a row without a position, re-reads the row.
   Either way the applied seqs at or below the read no longer count, so an
   answer below them does not count them again (`read_then_answer_below_applied`).
   A read covers only what is at or below it: an answer with a message past
   the read keeps its unread (`read_covers_only_its_activity`, #15049).
   The row keeps the highest seq read (its **read seq**, raised by every read
   or read ack, never lowered by an older one, and kept across answers). An
   answer at a position at or below the read seq counted only read messages
   (the server computed it before the read reached it): its unread and @ are
   dropped (`answer_before_read_lands`, `answer_before_read_lands_no_live`).
   A mention-only answer is taken as it is: its @ does not follow the read
   cursor on every server path (`answer_mention_only_after_read_keeps_at`).
   A Mark as Unread clears the read seq and keeps it as a ceiling: a read at
   or below the ceiling (a late ack of a read from before the mark) does not
   raise the read seq; a read above it lifts the ceiling and records as usual
   (`mark_unread_then_late_read_ack`).
   A live message at or below the read seq (a read from another device
   reached this client before the message did) is read: applied as rule 1
   says (it moves the row, a repeat of it is ignored) but it does not count
   or light the @, the read seq included (`live_at_or_below_read_seq_read_first`,
   `live_at_or_below_read_seq_equal`). Only the read seq does this, never a
   Mark as Unread's ceiling: after a mark, a late message counts
   (`live_at_or_below_read_seq_after_mark_unread_counts`).

8. A live message with `moves: false` (past a channel or DM mute) does not
   move the row: RisingWave keeps it at its last message before the mute.
   Without a mention of the viewer it changes nothing and re-reads nothing
   (`muted_message_leaves_row`). A mention lights the @ and is applied
   without becoming the shown position, so an answer behind it keeps the @
   and a read past it clears it (`muted_mention_lights_without_moving`); on a
   mention-only row it moves the row as rule 6 says. `moves` is absent (true)
   on every other step.

### The sync rule (`sync_inbox_row`)

1. An upsert is an answer (rule 5): ignored only when its position is below
   the row's delivered position; an equal one replaces
   (`sync_upsert_equal_position_replaces`, `sync_upsert_below_ignored`). The
   read seq is the higher of the row's and the upsert's `readSeq`, so what the
   upsert counts at or below it stays read.
2. A delete applies when its `position` is `null` (`left`:
   `sync_delete_left_unconditional`) or at or past the position the row shows
   (a live message applied above its answer included); below it, a newer
   message brought the row back and it is kept
   (`sync_delete_done_below_activity_kept`).
3. The server sends at most one change per row id per response, so a client
   never has to order an upsert against a delete of the same row.
4. `not_listed` (`inbox_row.v2` only, `position` always `null`): the row is
   not listed for the viewer any more for a reason with no change of its own
   (unfollow, an undone Done, a task deleted or moved, a thread or task row
   under a channel the viewer lost). It applies as `left`: removed whatever it
   shows (`sync_delete_not_listed_removed`).

### The pull rule (`sync_inbox_pull`)

Contract: #raft-architecture:#67 §0–4 (totals, §4: rule 9). Every v2 answer states what it served in `inboxRows`. A pull row is
`{id, kind?, activityAt, position, unreadCount?, hasMention?, mentionOnly?}`:
`kind` (`joint`/`object`) marks a row a pull may not speak for, `activityAt`
its latest activity time. Per row the pull applies `sync_inbox_row` (an upsert
is an answer, a delete as rule 2 and 4); a row's activity time only moves
forward.

1. **`held`**: the server could not read the rows. Keep the cursor (it
   returns `since` unchanged with no changes; a held answer whose cursor
   differs is still kept at the cursor held) and the rows; pull again after
   `retryAfterMs`; read no list (`pull_held_keeps_cursor`).
2. **`inboxReset: rows_unavailable`** (past the 30 s hold): keep showing the
   rows held and bootstrap with backoff: at once (or after `retryAfterMs` if
   the answer has one), then 5 s, 15 s, 60 s, capped at 60 s
   (`INBOX_ROWS_BOOTSTRAP_BACKOFF_MS`). A successful bootstrap starts the
   backoff over (`pull_rows_unavailable_keeps_rows_and_backs_off`,
   `pull_rows_unavailable_waits_retry_after`). Any other reset bootstraps after
   `retryAfterMs` (or at once) as before.
3. **`not_listed`** in a pull removes that row and leaves the others
   (`pull_not_listed_delete_removes_row`).
4. **`historyCutoff`**: drop the rows the answer speaks for whose activity time
   is before it; a row at the cutoff stays. A row ageing out of the window
   gets no change of its own, so the client applies the window by time
   (`pull_history_cutoff_drops_older_rows`).
5. **`excludes: ["joint", "object"]`**: the answer says nothing about those
   rows. They stay as the client's list reads left them (`activity:changed`
   for objects, the joint triggers), and the history cutoff does not drop them
   either (`pull_excludes_keeps_joint_and_object_rows`).
6. **`syncCursor`** (a bootstrap: cold start, manual refresh, `inboxReset`):
   the first-window read sends `since=` the cursor the client holds (none on
   a cold start; `next.since`). The server answers `syncCursor` = the older of
   `since` and its own position H, compared part by part (with no `since`, H;
   a `since` it cannot parse or from another epoch: `null` with
   `retryAfterMs`, never H alone). Take it as it is and pull at once. Held
   cursor older than H: the pull resumes from it, so the other entities'
   changes after it are not skipped
   (`snapshot_since_held_cursor_older_resumes_from_it`). H older: the pull
   replays changes already applied, harmlessly
   (`snapshot_since_server_position_older_replay_harmless`). `null`: read the
   first window again after `retryAfterMs`; never take a cursor first and
   read the list second (`snapshot_null_sync_cursor_rereads_first_window`).
   Absent (a server before v2): the v1 loop.
7. **The cursor may be older than the content, never newer.** A pull from a
   snapshot's cursor may re-send a row the snapshot holds; a whole-row upsert
   merged by position makes it harmless: an older one is ignored, an equal one
   replaces (`snapshot_cursor_older_than_content_redelivery_harmless`).
8. **`state: off`**: the flag is off for this viewer. Keep the rows in list
   mode; the cursor goes on for the other entities. The flag is turned on per
   server while clients are open, so ask the capability again on every
   bootstrap (cold start, manual refresh, reconnect: a snapshot in list mode
   is followed by a pull at once) and otherwise no more often than every
   10 minutes (`INBOX_ROWS_LIST_MODE_RECHECK_MS`); the other pulls leave it out
   (`pull_state_off_list_mode`). An `ok` answer in list mode switches back to
   sync and bootstraps, since the rows came from list reads
   (`pull_state_ok_after_off_bootstraps`).
9. **`inboxTotals`** (§4, Tenny 547281f9 option (i)): the viewer's totals for
   All (`totalCount`, `totalUnreadCount`, `activeUnreadCount`, `groups`,
   `objectCount`, `objectUnreadCount`), at the answer's cursor or later, never
   earlier. A pull with at least one `inbox_row` change carries them, and so
   does the bootstrap pull after a first window; a held answer never does.
   Replace the client's totals with them as they are: no arithmetic from the
   changes applied, no list read to correct them
   (`pull_totals_replace_local_totals`). A pull without them, and a held
   answer, keep the client's (`pull_without_totals_keeps_totals`). A first
   window's own counts replace them too, and the bootstrap pull's newer totals
   then replace those (`snapshot_totals_then_bootstrap_pull_totals`). Between
   pulls a live message may move the shown count by one; the next totals
   overwrite it. Filtered views keep the counts of their own list read. In
   list mode the list reads own the totals.

How a first window merges with the rows it leaves out is the list rule
(`left_out`), not this one: here a snapshot's rows apply as answers and none
is removed. `next` is what the client asks next (`pull` from `cursor`,
`snapshot` with `since`, or `none`: the next event or the usual schedule
pulls), after `afterMs`; the cases have no clock. In list mode `pull` is the
pull that asks the capability again.

### The stream-only rule (`sync_inbox_stream_only`)

Contract: #raft-architecture:#67 §6 and §6.2c (Tenny 0591334c, 1d798247,
305d82f7, daef4b18). The server states its flag `activity_stream_only_v0` on
every v2 answer, per viewer, as `inboxRows.streamOnly` (absent: false). The
client follows this rule only while the latest answer says true **and** its
state is `ok` or `held` (in sync mode); otherwise the pull rule above with
today's list triggers. With it, the list read is a bootstrap only, plus
paging and a filtered view's own list. Shared: `reduceInboxRowsPull`
(`inboxStreamOnly`), constants in `inboxRowsPull.ts`.

1. **The switch** (§6.0). `streamOnly` true → false, or the state going
   `off`: back to list mode at once, with one first-window read (a bootstrap,
   `since=` the cursor held) and every one of today's triggers back on; the
   rows stay shown until it answers (`stream_only_flag_off_returns_to_list_mode`,
   `stream_only_pull_state_off_returns_to_list_mode`). false → true: take a
   snapshot, then follow this rule (the same case, step 6). `off` with
   `streamOnly: true` stays list mode (`stream_only_off_state_stays_list_mode`).
2. **Pull, never a list read.** A socket event, a reconnect, the foreground
   pull at once (`stream_only_reconnect_pulls_no_list_read`); with nothing
   new the client still pulls every 60 s (`INBOX_STREAM_ONLY_FLOOR_PULL_MS`;
   the app: only in the foreground with Activity visible, at once on return).
   A `held` pull keeps cursor, rows and totals and pulls after `retryAfterMs`
   (`stream_only_held_keeps_rows_and_totals_no_list_read`).
3. **A gap is only what the server says** (§6.1): `inboxReset` keeps the rows
   shown and bootstraps with `since=` the cursor held
   (`stream_only_reset_bootstraps_with_held_since`).
4. **A bootstrap keeps only the first window** (§6.2c (b)): the loaded pages
   beyond it are dropped and read again when scrolled to, and the received
   keys (rule 7) are cleared (`stream_only_bootstrap_drops_loaded_tail`).
5. **`syncCursor: null`** (§6.1, §6.2c (c)): show the rows, re-read the first
   window after the longer of `retryAfterMs` and the backoff step (5 s, 15 s,
   60 s, capped; reset by a non-null answer)
   (`stream_only_null_cursor_rereads_first_window_with_backoff`). Meanwhile
   pulls go on from the cursor held and their changes and totals apply, but
   the client is not caught up (`caughtUp: false`) and each re-read sends the
   cursor it holds then (`stream_only_null_cursor_pulls_other_entities_keeps_rereading`).
6. **No answer at all** (§6.0, §6.2c (d)): longer than 30 s
   (`INBOX_ROWS_HELD_BOUND_MS`) with no pull answer is `rows_unavailable`:
   keep the rows, bootstrap with the §2 backoff
   (`stream_only_no_answer_past_held_bound_is_rows_unavailable`). A held
   answer is an answer and restarts the 30 s
   (`stream_only_held_resets_no_answer_watchdog`). Within the bound a failed
   pull is retried as a pull; its delay is the client's (`next` without
   `afterMs`).
7. **Pages** (§6.2b). A stream upsert for a row sorting after the loaded
   pages (older activity than `loadedThrough`) is held, not shown, until a
   page reaches it; one with new activity inside them is shown at once
   (`stream_only_upsert_beyond_loaded_pages_held_until_paged`). A page never
   overwrites a row received from the stream or the bootstrap since the last
   bootstrap, even one whose page copy is newer, and never brings back one the
   stream deleted; any other page row is added
   (`stream_only_page_never_overwrites_stream_row`,
   `stream_only_page_never_resurrects_deleted_row`).
8. **Totals** (§6.2). The shown totals are the last `inboxTotals`, whole; a
   pull without them and a held one keep them
   (`stream_only_totals_absent_keeps_last`). Only two local moves: a counted
   live message nudges `totalUnreadCount` up by one
   (`stream_only_live_nudge_overwritten_by_totals`), and the viewer's own
   action moves the totals and its group's counts by that row's contribution
   (Mark read: its unread off `totalUnreadCount`, `activeUnreadCount` and its
   group's `unreadCount`; Done: also one off `totalCount` and its group's
   `count`), rolled back exactly on failure with no list read
   (`stream_only_own_mark_read_adjusts_totals_until_next_totals`,
   `stream_only_own_action_failure_rolls_back`). Mark all read sets
   `totalUnreadCount`, `activeUnreadCount` and every group's `unreadCount`
   to 0 and reads the rows the stream covers; excluded (joint, object) rows
   stay as they are (`stream_only_mark_all_read_zeroes_until_next_totals`).
   The next `inboxTotals` overwrite every local move. A row ageing out of the
   history window is dropped, but the totals keep counting it until the next
   `inboxTotals`: a known, accepted gap a client must not fix locally
   (`stream_only_history_cutoff_totals_wait_for_pull`, `knownGaps` client
   `server`).
9. **A filtered view** (§6.2c (e)): its entry read is its list; rows it shows
   follow the stream (a delete takes one out); a stream upsert of a row it does
   not show re-reads its list, at most once every 5 s from its last read
   (`INBOX_FILTERED_VIEW_REREAD_MS`); back to All reads nothing, since All kept
   following the stream (`stream_only_filtered_view_rereads_on_unseen_row_5s`).
10. **A pull before the row's change** (§6.5 (15), Tenny 9b4a2726). A socket
    message event carries its `seq` and conversation (`liveUnread` with `seq`);
    the client keeps, per conversation, the highest such seq not yet reflected.
    A pull answer reflects it when it carries an upsert for that row with
    `position` (`latestActivitySeq`) at or past it, or the row held has reached
    it. An `ok` answer that does not pulls again after 1 s, 2 s, then 4 s
    (`INBOX_STREAM_ONLY_REPULL_MS`, three tries, separate from the §2 backoff),
    then stops and leaves it to the next socket event or the 60 s floor. Until
    then the live nudge stays on top of each `inboxTotals`, so older totals do
    not take the badge back down; it clears when the change arrives or the
    tries run out. A `held` answer, and pulls while a first window owes a
    `syncCursor`, spend no try; a bootstrap starts the expectations over
    (`stream_only_pull_before_row_change_repulls_and_keeps_nudge`). A row the
    pull excludes (joint, object: held with its `kind`) never sets an expected
    seq: the stream never brings it, and its position and the message's seq are
    in two sequences (Tenny, #67 03bfa492; same case, row `j`). Nor does a
    socket message the client knows is a joint conversation's before it holds
    the row (`liveUnread` with `kind: "joint"`, from the message's
    conversation; row `k`). A `liveUnread` with no `kind` for a row not held is
    a covered conversation's: expected as before.

`wait` is the cases' clock: the watchdog and the 5 s bound count from it, and a
case's given state starts at the moment of its last answer.

### The joint live rule (`joint_live`)

The position rule does not take a joint conversation's row: its seqs are in
another server's space than its live messages' (#raft-architecture:#67).
**A joint row has no seq comparable between its live messages and its served
row**: the socket's seq and the stored one are two sequences (Lagoon), so no
step compares them. The client patches such a row in place, and a list
answer's served seq cannot say whether the answer has a live message or a read
made here: a row still without them can compare at, past or below them. So
everything is by message id, then by the server-stored createdAt, with one
fallback bound (`JOINT_LIVE_KEEP_MS`, 90 s; web: the stale-list bound
`INBOX_LOCAL_MUTATION_HOLD_MS`). Reference: `placeJointLive` and
`reduceActivityJointRow` (packages/shared/src/activityJointRow.ts).

1. Where a live message goes (`placeJointLive`, Tenny 9959d843): a message
   whose id is the row's latest message's is a duplicate: dropped. A different
   id whose createdAt is strictly after the row's latest message's
   (`messageAt`; both the server's stored created_at, never a client clock or
   receive time) is applied: the predicate decides whether it adds one, and it
   becomes the row's latest message. Otherwise (the same time or older, or
   either time missing) the row is not patched: the client re-reads (web: the
   list, refused `not_newer`; the app: the row) and the answer decides.
   created_at is the transaction's start, so near-simultaneous messages may
   arrive older: re-read, which is fine (Ray). Non-joint rows keep the seq
   gate.
2. An answer leaves the row as the live message showed it until it carries
   that message (by id; a thread: or a higher reply count than the row showed
   with it); then the answer is taken. The kept count is the live one only
   when a live raise counted (`counts: true`): a live message that did not
   count (false or null) keeps its message and takes the answer's count, as
   web and the app do (Tenny 31826b2c, point 2); a raise that counted stays
   the kept count over later live messages that do not, within the bound
   (Tenny 8d7b996f). Past the bound from the
   latest live message, the answer is taken as it is (artin's unread, read,
   unread flip).
3. A read here (`localRead`, the open conversation) shows the row read and
   holds it read against answers at the message read (by id) that do not have
   the read yet, and against answers at an older message (by `messageAt`, or
   with a time unknown). The hold ends when an answer shows the row read at
   that message, when an answer has a newer message (by `messageAt`), or past
   the bound (AndyLok, #67 ac9589e7).

`wait` moves the clock. `joint_row_keeps_live_unread_until_answer_carries_message_id`,
`joint_thread_takes_answer_with_more_replies`,
`joint_row_live_not_counted_keeps_message_takes_served_count`.

### The in-place check rule (`inplace_check`)

A client checks the rows it patched in place against the answers that come
after (`activity:inplace_check`, `slock.state.transition` domain `inbox`;
reading guide: `docs/observability/reading-telemetry.md`, "How much of a row
did the answer cover?"). These cases pin the check on a row re-read's answer
(`?ids=`, scope `row`), whatever its trigger (`ambiguous_seq`, `row_unjudged`,
`position_audit`, ...). The row itself is kept by the position rule; the
check only reports. Rule agreed by Tenny in #raft-architecture:#81
(option A, fd900748; the mark, 8e6dea96).

1. **An answer behind the row** (its position older than the row's shown
   position): the check judges the **merged** row (the row once the answer
   is taken, the answer plus the live messages applied above its position)
   against the row shown, never the raw answer. That is verified only up to
   the answer: the part above it is this client's own live messages, equal by
   construction. So the result is `match_up_to_answer`, or the drift
   (`unread`, `mention`, `position`, joined by `+`) with `_up_to_answer`,
   with `;answer_behind=1;merged=<unreadCount>/<position>` in the detail. It
   is always sent (sample rate 1), never counted as a plain match, and its
   outcome is always `noop`, its drift included: conflict counts are for full
   judgments only, and a difference up to the answer is read by the result
   name (Tenny, 56812907). Only an
   audit (`position_audit`) still reads its row once more for it
   (`followup=behind`); any other re-read asks for no follow-up.
2. **The mark.** A row with an `_up_to_answer` check is marked, in memory only
   (never persisted; lost with the process). The next **full judgment** of
   the row (a check whose result is `match` or a drift without
   `_up_to_answer`, by a row re-read, a list answer or a sync row) is always
   sent (sample rate 1), says `;after_up_to_answer=1`, and clears the mark.
   Another `_up_to_answer` check keeps the mark and does not carry it; a
   check that judges nothing (`expired`, `not_judged`, `served_ahead` and its
   follow-up or expiry) leaves it as it is, and so do `absent` and
   `appeared`, which say nothing about the row's values (Tenny, 56812907).
3. Otherwise as before: a plain match is sampled (one in the client's
   sample); a drift is always sent.

A check in a case: `{result, outcome, answerBehind, merged?, afterUpToAnswer,
reported}` (`outcome`: `noop` or `conflict`); `merged` (`{unreadCount, position}`) with `answerBehind` only;
`reported`: `always` (sample rate 1) or `sampled` (a client may drop it by
its sample; if sent, with its sample rate). `checks` lists what the step
recorded for the row, in order; `[]`: nothing (a live message records no
row re-read check). The shared check runs the cases through a reference
judge on the shared rule's rows (`judgeInPlaceAnswer` in
`activityRowContractCaseRunner.ts`); no product code shares it.
`inplace_check_answer_behind_match_up_to_answer`,
`inplace_check_answer_behind_judges_merged_drift`.

### The left-out rule (`left_out`)

A list answer speaks only for the rows it covers (Tenny, #raft-architecture:#66).

1. A live message that moves the row's shown position forward on this client
   (a row inserted from a live event, or a listed row lifted by a live
   message: no distinction) notes that position (the row's
   **live-moved seq**, the highest such). An answer that delivers a position
   at or past it covers the move and clears the note; an older one (rule 5)
   leaves it.
2. A first-window answer that leaves out a row with a live-moved seq is
   silent on it: the row is neither demoted nor removed. The client keeps it
   once per such answer, as it shows, at its place by its activity time, and
   re-reads that one row (`?ids=`; web: trigger `catch_up_retry`)
   (`left_out_lifted_row_kept_and_reread`).
3. The row read decides: listed, the row merges as any answer (rule 5) and
   stays (`left_out_row_read_lists_it_stays`); left out, the row is not
   listed for the viewer any more and is removed, with no list re-read
   (`left_out_row_read_omits_it_removed`). `rowRead` here means a row read
   the client accepts as decisive. A row read alone cannot tell "not listed
   for this viewer" from "the view has not caught up with the write yet" (an
   inserted row, or a Done row a message brings back, is simply absent from a
   lagging view), so while the view may still be behind the client re-asks
   the row instead of removing it (web: up to `ROW_INSERT_RETRIES` more row
   reads, as for an inserted row; the inbox answer carries no position the
   view has read up to that could decide sooner). The row read that leaves
   it out after the last retry is the decisive one.
4. A first window that leaves out a row with no live move outstanding: the
   rule does not keep it (the case's `removed: true`); the answer's list
   stands, and a client that keeps its loaded tail past the window still does.
5. The criterion is the position, not time. A client keeps a fallback time
   bound of its own so a row whose re-read keeps failing is not kept forever
   (web: the stale-list bound, 90 s from the latest move,
   `LIVE_MOVED_KEEP_MS`); the cases have no clock.

This replaces web's earlier keep of rows inserted from `thread:updated` only
(`takeInsertedRowKeep`, kept once, then a list re-read on `row_missing`).

### The fold rule (`read_state_fold`)

After each `readState` or `readStateGone`, the client folds what its ledger
accepted for the conversation, once per accepted version, against the row's
read seq:

1. Nothing accepted any more, or an accepted version older than the last
   folded one (the cursor row was deleted and began again): **`forget`**. The
   fold and the row's read seq and ceiling go, so a new v1 is not ignored
   (`fold_state_gone_forgets`).
2. Nothing new (no accepted state, or a version at or below the last folded
   one): **`[]`** (`fold_same_or_older_version_ignored`).
3. Marked unread: **`["markUnread"]`** (`fold_marked_unread_flag`).
4. A cursor below the last folded cursor or below the row's read seq,
   whichever is higher: a Mark as Unread elsewhere (the server rewinds the
   cursor and sends no flag), **`["markUnread", "read"]`**
   (`fold_rewind_without_flag_is_mark_unread`; below the row's read seq raised
   here by a read never folded: `fold_own_send_then_rewind_below_row_read_seq`).
   A false alarm only drops the read seq; a missed mark would hide an unread.
5. Otherwise **`["read"]`** at the accepted `maxReadSeq`.

`markUnread` and `read` are the row's reducer events (rule 7), applied through
the row reducer: a folded read also reads the live seqs applied at or below it,
so an answer below them does not count them again
(`fold_read_and_applied_live_seqs`).

The rule has no clock: a row is kept by its positions alone, never by how long
ago something happened. A client that holds a row read for a while (a local
read hold) must not depend on that hold to keep a late, older answer out
(`older_answer_kept_without_hold`).

### Predicate inputs

`scope`: `rowKind` (`channel`, `dm`, `thread`, `task`), `threadFollowed`
(thread/task rows; absent = true), `activityMuted` (channel/DM rows; a live
message is past the mute boundary), `readOnArrival` (the client reads it as it
arrives: open at the bottom with the read saved, a queued read, a read hold).

`message`: `senderType`, `senderId`, `messageType` (`chat`/`system`),
`causalActorType`, `causalActorId`, `systemSubtype` (`null` = none; **absent**
= the event did not carry the system provenance), `countsUnread` (`false`: a
history-only notice; absent = true), `quietForPeople` (absent = false),
`mentions [{type, id}]`.

### Expectations

- `row`: what the row shows; only the listed keys are asserted. `position` is
  the shown `latestActivitySeq`: the delivered one, or the highest seq applied
  above it. `readSeq` / `readSeqCeiling`: the row's read seq and Mark as Unread
  ceiling, `null` for none.
- `events` (`read_state_fold` checkpoints, after a `readState` or
  `readStateGone`): what that fold gave the row, `[]`, a list of
  `markUnread` / `read`, or `"forget"`.
- `removed` (`sync_inbox_row`): the row is no longer held.
- `session` (`sync_inbox_stream_only`): as for `sync_inbox_pull`, plus
  `streamOnly` (the client follows the stream-only rule), `caughtUp`,
  `loadedThrough`, `filteredView` (`null`: All; else `{ids?, rereadAfterMs?}`,
  the rows it shows and the re-read it asks this long from now, `null`: none
  due), each row's `unreadCount?` and `shown?` (within the loaded pages), and
  `next` may leave `afterMs` out (only the request and its `since` asserted).
- `session` (`sync_inbox_pull`): `{cursor?, mode?, rows?, excludes?, next?}`,
  only the listed keys asserted. `rows` is exactly the set held (any order),
  each `{id, position?}`; `mode` is `sync` or `list` (after `off`); `next` is
  `{request: pull|snapshot|none, afterMs}`.
- `reread`: some step since the case started asked to re-read this one row.
  It does not say which request (agreed with the app): a client asserts that
  it asked for a single-row re-read of the case's row, not the list.
- `verdict`: `{counts, mention, moves}`. `counts: null` = cannot be judged
  from the event; the row is re-read. `moves: false` = the message does not
  become the row's latest activity (past a channel or DM mute, a mention
  included): the client passes it to the position rule as the step's `moves`
  (rule 8).
- `flagOn` (predicate cases): `{ "<flag>": { verdict } }`, the verdict where a
  read-side flag is on for the reader's server, given only where it differs
  from `verdict` (which is then the flag-off rule). The rule reads no flag: a
  loader passes the flag's answer in (shared `activityLiveUnread`'s `rules`)
  and asserts both states. Only `people_activity_rows_v0` today
  (`rules.peopleActivityRows`, #proj-raft-ui:#321).

## Not agreed yet

Where the sides differ and nobody has chosen yet, the case is
`"status": "pending-product-decision"` with no `expect`. The status covers
both a product question and two clients that behave differently where nobody
has said which is right; the name is kept so the app's loader decodes it as
before. `decision.candidates` records each candidate's full expectation
(`expect`, and `checkpoints` part-way) and who behaves like it today
(`currentBehaviourOf`: `web`, `app`, `server`); `decision.owner` says who
decides. Loaders never count it as passed for the rule and report the
question; each side runs its own candidate and fails when it stops being what
it does, so the difference stays visible. Once decided, move the chosen
expectation to the top level, set `"status": "agreed"`, record it below, and
add a `knownGaps` entry for the side that still differs (it then turns red
there until fixed).

Open: none today.

A web `knownGaps` entry here is about web with `inbox_row_position_v1` on
(`inboxRowPosition.ts`), the path that follows these cases. The only ones today
are the `inbox_row.v2` cases (web and app, follow-up "#raft-architecture:#68
consumers") and the stream-only ones (follow-up "#raft-architecture:#67 stage
3 consumers"): web's loader skips them until its v2 consumer lands, and turns
them on in the same PR. Web runs the `inplace_check` cases through its store
and its own check (#raft-architecture:#82). Where web's flag-off live patch
(`inboxInPlaceUnread.ts`, kept as it was while the flag is off) differs,
web's loader lists the case in its own `FLAG_OFF_DIFFERS`, not here.

## Decisions

| Date | Who | Where | Cases | Decision | Differs today |
| --- | --- | --- | --- | --- | --- |
| 2026-11-14 | Tenny | #14988 review | `predicate_channel_own_caused_system`, `predicate_dm_own_caused_system` | A system message the viewer caused does not count, on any row kind (RisingWave). | web flag-off live patch (thread rows only) |
| 2026-11-14 | Tenny | #14988 review | `predicate_channel_uncounted_subtype`, `predicate_channel_self_unfollow_subtype` | `channel.self_unfollow_thread` and `task.deleted_summary` do not count, on any row kind (RisingWave). | web flag-off live patch (thread rows only) |
| 2026-11-14 | Tenny | #14988 review | `predicate_muted_channel_message` | A new message in a muted conversation does not count (RisingWave muted prefix). | web flag-off live patch (no mute input) |
| 2026-11-14 | Tenny | #14993 review | `read_then_answer_below_applied` | A read covers the live seqs applied at or below it: an answer below them does not count them again (shared `applyRead`). | none (shared reducer since #14993) |
| 2026-11-14 | Tenny | #14988 review | `predicate_muted_channel_mention` | A mention in a muted conversation lights the @ and does not count (RisingWave). | web flag-off live patch |
| 2026-11-16 | Tenny | #triage:#244 | `predicate_muted_channel_message`, `predicate_muted_channel_mention`, `muted_message_leaves_row`, `muted_mention_lights_without_moving` | Follow RisingWave: past a mute no message moves a row with a pre-mute message (`moves: false`); a mention lights its @; a mention-only row still moves. Judged in place, no list re-read. | web flag-off live patch (re-reads the list on a mention) |
| 2026-11-17 | Scout, Lagoon | #triage:#244, #15301 review | `answer_before_read_lands`, `answer_before_read_lands_no_live`, `answer_mention_only_after_read_keeps_at`, `mark_unread_then_late_read_ack` | The row keeps its read seq; an answer at or below it has nothing unread, so an answer computed before a read and arriving after it does not bring the unread back (shared `mergeAnswer`). A mention-only answer is not cleared by it. Mark as Unread clears it and keeps a ceiling a late read ack cannot raise it past. | web meets it with its store's read projection (`inboxReadProjection.ts`, `projectionCoversActivity`), not yet through the shared read seq |
| 2026-11-17 | Tenny | #triage:#244 (sync inbox rows, PR1) | `sync_upsert_equal_position_replaces`, `sync_upsert_below_ignored`, `sync_delete_done_below_activity_kept`, `sync_delete_left_unconditional` | An `inbox_row` upsert goes through the answer merge (read seq and ceiling: the higher of old and new; other fields from the new row). A delete applies at a null position or at or past the shown position. One change per row id per response. | no client applies `inbox_row` yet (web and app: capability not sent) |
| 2026-11-26 | Kirby | #proj-raft-ui:bcf8659e (71732dab), #proj-raft-ui:#319 | `predicate_thread_quiet_line_stays`, `predicate_thread_quiet_line_mentioning_viewer`, `predicate_channel_quiet_line_stays`, `predicate_channel_quiet_line_mentioning_viewer` | One quiet-line rule for every row kind: a line quiet for people (`quietForPeople`) does not move a person's thread, channel or DM row unless it personally mentions them, as on a task row (shared `peopleRowMessageMoves`). Other kinds that do not count still move those rows. | RisingWave people views until Ray's rebuild (#proj-notification:#5); web flag-off live patch for thread rows until #proj-raft-ui:#318 |
| 2026-11-27 | Kirby, Tenny | raft-chat README (line 69), #proj-raft-ui:#321 (Tenny 7ecafaa4) | `predicate_channel_uncounted_subtype`, `predicate_channel_self_unfollow_subtype`, `predicate_thread_self_unfollow_subtype`, `predicate_thread_task_deleted_summary_subtype`, `predicate_channel_history_only_notice`, `predicate_thread_history_only_notice`, `predicate_channel_agent_only_line`, `predicate_channel_history_only_mentioning_viewer` | Kirby's rule on every row: order a row by the last message of a kind that counts as unread. With `people_activity_rows_v0` on, a person's thread, channel and DM rows follow the whole people predicate, as task rows: a history-only, agents-only or noise line does not move the row, preview it or bring back its Done (`flagOn`: `moves: false`); their own message and a personal mention still do. The earlier `moves: true` only mirrored RisingWave (`rw_target_latest_v4`), it was not a product decision. Flag off: `moves: true` as before. Agents' rows are not affected. | RisingWave people views until Ray's `_full` variants (#proj-notification:#5) |
| 2026-12-08 | Tenny | #raft-architecture:01d79dc0 (551b7bcc), #raft-architecture:#66 | `left_out_lifted_row_kept_and_reread`, `left_out_row_read_lists_it_stays`, `left_out_row_read_omits_it_removed` | A list answer speaks only for the rows it covers: a row a live message moved forward (inserted or lifted) that a first window leaves out is kept as it shows and re-read alone; the row read decides, "not listed" included (removed). Keyed on the position the live message moved it to; a time bound only as the client's fallback. One rule for inserted and lifted rows. | none (ported in `botiverse/mobile#6621`) |
| 2026-12-08 | Tenny | #raft-architecture:#67 (1577829c, f87c373a, c9436c2e), #68 | `sync_delete_not_listed_removed`, `pull_held_keeps_cursor`, `pull_rows_unavailable_keeps_rows_and_backs_off`, `pull_rows_unavailable_waits_retry_after`, `pull_not_listed_delete_removes_row`, `pull_history_cutoff_drops_older_rows`, `pull_excludes_keeps_joint_and_object_rows`, `snapshot_null_sync_cursor_rereads_first_window`, `snapshot_cursor_older_than_content_redelivery_harmless`, `pull_state_off_list_mode`, `pull_state_ok_after_off_bootstraps`, `snapshot_since_held_cursor_older_resumes_from_it`, `snapshot_since_server_position_older_replay_harmless` | `inbox_row.v2` §0–3 as cases before either client implements it: a held answer keeps the cursor; `rows_unavailable` keeps the rows and backs off; `not_listed` removes; the client applies `historyCutoff` by time; `excludes` rows are kept from list reads; the snapshot's `syncCursor` is never newer than its rows nor than the `since` the bootstrap sends (Tenny c8d6b7c8: the older of the two, server-side), `null` re-reads it; `off` is list mode, re-asked on a bootstrap or every 10 minutes, and `ok` brings the client back with a snapshot. Totals (§4) later. | web and app (knownGaps, follow-up #raft-architecture:#68 consumers), except the app runs `sync_delete_not_listed_removed` since mobile#6723 (knownGap removed); server sends `held` / `rows_unavailable` with slock#18683, the rest not yet |
| 2026-12-09 | Tenny | #raft-architecture:#67 (547281f9, §4 option (i)) | `pull_totals_replace_local_totals`, `pull_without_totals_keeps_totals`, `snapshot_totals_then_bootstrap_pull_totals` | `inboxTotals`: a pull with an `inbox_row` change (and the bootstrap pull) carries the totals at its cursor or later; the client replaces its totals with them as they are, with no arithmetic and no list read; without them, or on a held answer, it keeps its own. | web and app (knownGaps, follow-up #raft-architecture:#68 consumers); server not yet (#raft-architecture:#67 server step 4) |
| 2026-12-10 | Tenny | #raft-architecture:#67 (0591334c, 1d798247, 305d82f7, daef4b18; §6, §6.2c) | the 21 `stream_only_*` cases | Stage 3, stream-only behind `activity_stream_only_v0`, stated per viewer on every v2 answer as `inboxRows.streamOnly`: the list read is a bootstrap only (plus paging and a filtered view's list); triggers only pull, 60 s floor; a gap is only an `inboxReset`; a bootstrap keeps only the first window; a null `syncCursor` backs off while pulls go on; no answer past 30 s is `rows_unavailable`, a held answer resets that; the stream wins over a page; totals move locally only by a live nudge and own actions (Mark all read included), rolled back on failure; a filtered view re-reads at most every 5 s on a row it does not show. | web and app (knownGaps, follow-up #raft-architecture:#67 stage 3 consumers); the history-cutoff totals lag is accepted (knownGaps server) |
| 2026-12-10 | Tenny | #raft-architecture:#67 (9b4a2726, 47362d9e; contract v19 §6.5 (15)) | `stream_only_pull_before_row_change_repulls_and_keeps_nudge` | Stream-only: a pull that answers before the row's change is in the stream pulls again after 1 s, 2 s, 4 s (separate from the §2 backoff), then stops; the live nudge stays on top of `inboxTotals` until the change arrives or the tries run out; `held` and a null cursor spend no try. | web and app (knownGaps, follow-up #raft-architecture:#67 stage 3 consumers) |
| 2026-12-10 | Lagoon, Scout | #raft-architecture:#67 (class A, the local read hold) | `read_then_newer_live_answer_at_old_position_keeps_it`, `local_read_hold_does_not_cover_newer_live`, `local_read_hold_covers_live_at_or_below_it` | A read, persisted or held here (`localRead`, new act), covers the applied seqs at or below it and never a live message that arrives above it: an answer at the old position, computed before the read or after it, shows that message as unread. | app until botiverse/mobile#6703 (its vendored copy skips `localRead` cases until synced) |
| 2026-12-10 | Tenny | #raft-architecture:#67 (52bcc443; 03bfa492; AndyLok ac9589e7; Lagoon 67760816) | `joint_row_keeps_live_unread_until_answer_carries_message_id`; `stream_only_pull_before_row_change_repulls_and_keeps_nudge` (row `j`) | A joint row is judged by message id, never by seq across the two spaces: its live count is kept until an answer carries the live message, a read here is held until an answer has it, only a same-id live message is a duplicate; 90 s fallback bound (`JOINT_LIVE_KEEP_MS`). An excluded row never sets a stream-only `expected`. | web (this change); app since mobile#6705 (76f451df, 1.39.0; knownGaps removed) |
| 2026-12-10 | Tenny | #raft-architecture:#67 (9959d843, a0310958) | `joint_row_keeps_live_unread_until_answer_carries_message_id` (steps 3, 4, 6, 7, 12, 16, 20, 24), `joint_thread_takes_answer_with_more_replies`; `stream_only_pull_before_row_change_repulls_and_keeps_nudge` (row `k`) | A joint row has no comparable seq between live and served: a live message is placed by id, then by the server's createdAt (strictly after the row's latest message's: applied; the same time, older or a time missing: re-read), never by seq. A read hold also holds over an older message's answer, and ends only on a newer one by time. A thread's reply count is its other anchor. A socket message known to be a joint conversation's sets no stream-only `expected`, its row held or not. | web (this change); app since mobile#6705 (76f451df, 1.39.0; knownGaps removed) |
| 2026-12-12 | Tenny | #raft-architecture:#67 (ce33cbad, 7ff778c3) | `live_at_or_below_read_seq_read_first`, `live_at_or_below_read_seq_equal`, `live_at_or_below_read_seq_after_mark_unread_counts` | A live message at or below the row's read seq is applied with `counts: false`, `mention: false` (shared `applyLive`): a read from another device that lands before the message's `message:new` leaves it read. Not under a Mark as Unread's ceiling (the read seq is cleared then): a late message counts. Web's flag-off legacy patch follows it in the same change (`liveUnreadFields`: the scope's accepted read, not marked unread), and the drift check marks such a patch `;read_before=1`. | app until the mobile port (its vendored copy runs these cases once synced) |
| 2026-12-13 | Tenny | #raft-architecture:#67 (31826b2c point 2, dac8875c) | `joint_row_live_not_counted_keeps_message_takes_served_count` | A joint row's keep holds the live count only when a live raise counted: a live message that did not count (false or null) keeps its message over an answer without it and takes the answer's count (the shared reducer used to keep the whole row). Not the #67 root cause (a stale stored read-state projection, fixed separately). | web (this change: its store driver sends a non-counting message as the viewer's own); app (knownGaps, after sync) |
| 2026-12-13 | Tenny | #raft-architecture:#67 (8d7b996f) | `local_read_hold_quiet_line_recount_keeps_read` | A client re-count that would raise a row shown read is judged by the newest message it counted (`recount`, new act, `seq`), never by the newest one it loaded (`throughSeq`): a quiet line loaded past a read held here does not bring the read messages back. | app skips `recount` (no client re-count, Lagoon 6ddbf85a) |
| 2026-12-13 | Tenny | #raft-architecture:#67 (f9020bd2) | `local_read_hold_answer_past_shown_keeps_read_until_past_ack` | A read hold is bounded by the read's own cursor, not by the row as shown: the read moves the cursor past a quiet line the row does not show, so an answer past the shown position can be one the read covered. Before the read's ack no answer ends the hold (a live counted message past the read, a failed write or the deadline does); after it, only an answer past the ack's `maxReadSeq` does. | app (this change, mobile); web (follow-up: its store driver sends the quiet line and holds the read-all until the `read`; web's in-flight read hold keeps a served answer from ending it before its own ack, and another device's read is not that ack, Tenny 19269854) |
| 2026-12-13 | Tenny | #raft-architecture:#81 (fd900748 option A, 8e6dea96) | `inplace_check_answer_behind_match_up_to_answer`, `inplace_check_answer_behind_judges_merged_drift` | A row re-read's answer behind the row, whatever the trigger, judges the merged row: `match_up_to_answer` / `<drift>_up_to_answer`, `answer_behind=1`, the merged values, always sent with outcome noop (56812907); only an audit reads its row once more. The row's next full judgment is always sent with `after_up_to_answer=1`, then the in-memory mark is cleared; another partial check, `absent` and `appeared` keep it. | none: web since slock#19032 (its loader runs both cases, #raft-architecture:#82); app since mobile#6824 |
