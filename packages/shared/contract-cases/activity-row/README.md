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
| `rule` | `position`, `predicate`, `sync_inbox_row`, `read_state_fold`, `left_out` or `sync_inbox_pull`. |
| `title`, `why` | What the case says, and why the rule is so. |
| `status` | `agreed`, or `pending-product-decision`: not agreed between the sides yet (see [Not agreed yet](#not-agreed-yet)). |
| `sources` | Where web / app / server implement it today. Documentation only. |
| `knownGaps` | An agreed rule a side does not follow yet: `{client, reason, followUp}` (`client`: `web`, `app`, `server`). That side skips the case and reports the reason. |
| `given` | `position`, `sync_inbox_row`, `read_state_fold`, `left_out`: `row`, the row as its last answer delivered it (nothing applied yet). `predicate`: `viewer {type, id}`, `scope`, `message`. `sync_inbox_pull`: `session {cursor, rows}`, the client's cursor (`null`: none yet) and the rows it holds. |
| `steps` | `position`, `sync_inbox_row`, `read_state_fold`, `left_out`, `sync_inbox_pull`: acts in order. `predicate`: always `[]`. |
| `checkpoints` | `position`, `sync_inbox_row`, `left_out`: `{afterStep (1-based), row?, reread?}`; `sync_inbox_row` and `left_out` also `removed?`. `read_state_fold`: `{afterStep, row?, events?}`. `sync_inbox_pull`: `{afterStep, session}`. |
| `expect` | `position`: `{row?, reread}`. `sync_inbox_row`, `left_out`: `{row?, reread, removed?}`. `read_state_fold`: `{row?}`. `predicate`: `{verdict}`. `sync_inbox_pull`: `{session}`. |
| `decision` | Pending cases only: `{question, owner, candidates[]}`. |

### The row (`given.row`, an `answer`'s `row`)

`{unreadCount, hasMention, position, mentionOnly, readSeq?}`: the served row's unread
inputs. `position` is its `latestActivitySeq`, or `null` when the server could
not pair it with the row's latest message: such a row takes no live patch.
`readSeq` (optional, an answer's row): the read position served with it (the
row's `maxReadSeq`); merged as a read is, so the row keeps the higher read seq
and a Mark as Unread ceiling still holds.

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
| `liveMessage` | `seq`, `counts` (`true`/`false`/`null`), `mentionsViewer` | A live message of the row's conversation arrives, with the predicate's verdict for it. `counts: null` = it cannot be judged (re-read the row). |
| `answer` | `row` | An inbox answer with this row arrives (a list read or a single-row re-read). |
| `read` | `seq` | The viewer's read up to `seq` is applied (a persisted read, a read change's `refSeq`). |
| `markUnread` | none | The viewer marks the conversation unread (the read cursor moves back). |
| `syncDelete` | `position` (seq or `null`), `reason` (`done`/`left`/`not_listed`) | `sync_inbox_row` only: an `inbox_row` delete arrives. |
| `leftOut` | `by` (`firstWindow`/`rowRead`) | `left_out` only: an answer that leaves the row out arrives: a first-window list answer (offset 0), or a single-row re-read asked for this row that the client accepts as decisive (rule `left_out` 3: after its retries while the view may be behind). |
| `readState` | `readStateVersion`, `maxReadSeq`, `markedUnread?` (only `true`) | `read_state_fold` only: the ledger is offered this read state (a `read_state:updated`, a sync read change, a served row's `readState`); a version at or below the one held is stale. Then the fold runs. |
| `readStateGone` | none | `read_state_fold` only: the ledger holds no read state for the conversation any more (a served row's `readState` absent: the cursor row was deleted, e.g. access lost). Then the fold runs. |
| `pull` | `cursor`, `inboxRows? {version: 2, state, excludes?}`, `changes`, `inboxReset? {reason}`, `retryAfterMs?`, `historyCutoff?` | `sync_inbox_pull` only: a v2 pull answer arrives. `changes` are its `inbox_row` changes in order: an upsert is a pull row with `op: "upsert"`, a delete `{op: "delete", id, position, reason}`. Other entities are not modelled. |
| `snapshot` | `syncCursor` (cursor or `null`), `retryAfterMs?`, `rows` | `sync_inbox_pull` only: a bootstrap's first-window inbox answer (offset 0) arrives. |
| `snapshotFailed` | none | `sync_inbox_pull` only: a bootstrap's first-window read fails. |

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
consumers"): web's loader skips them until its v2 consumer lands, and turns
them on in the same PR. Where web's flag-off live patch (`inboxInPlaceUnread.ts`, kept as it was
while the flag is off) differs, web's loader lists the case in its own
`FLAG_OFF_DIFFERS`, not here.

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
| 2026-12-08 | Tenny | #raft-architecture:#67 (1577829c, f87c373a, c9436c2e), #68 | `sync_delete_not_listed_removed`, `pull_held_keeps_cursor`, `pull_rows_unavailable_keeps_rows_and_backs_off`, `pull_rows_unavailable_waits_retry_after`, `pull_not_listed_delete_removes_row`, `pull_history_cutoff_drops_older_rows`, `pull_excludes_keeps_joint_and_object_rows`, `snapshot_null_sync_cursor_rereads_first_window`, `snapshot_cursor_older_than_content_redelivery_harmless`, `pull_state_off_list_mode`, `pull_state_ok_after_off_bootstraps`, `snapshot_since_held_cursor_older_resumes_from_it`, `snapshot_since_server_position_older_replay_harmless` | `inbox_row.v2` §0–3 as cases before either client implements it: a held answer keeps the cursor; `rows_unavailable` keeps the rows and backs off; `not_listed` removes; the client applies `historyCutoff` by time; `excludes` rows are kept from list reads; the snapshot's `syncCursor` is never newer than its rows nor than the `since` the bootstrap sends (Tenny c8d6b7c8: the older of the two, server-side), `null` re-reads it; `off` is list mode, re-asked on a bootstrap or every 10 minutes, and `ok` brings the client back with a snapshot. Totals (§4) later. | web and app (knownGaps, follow-up #raft-architecture:#68 consumers); server sends `held` / `rows_unavailable` with slock#18683, the rest not yet |
| 2026-12-09 | Tenny | #raft-architecture:#67 (547281f9, §4 option (i)) | `pull_totals_replace_local_totals`, `pull_without_totals_keeps_totals`, `snapshot_totals_then_bootstrap_pull_totals` | `inboxTotals`: a pull with an `inbox_row` change (and the bootstrap pull) carries the totals at its cursor or later; the client replaces its totals with them as they are, with no arithmetic and no list read; without them, or on a held answer, it keeps its own. | web and app (knownGaps, follow-up #raft-architecture:#68 consumers); server not yet (#raft-architecture:#67 server step 4) |
| 2026-12-07 | Scout, Lagoon, Tenny | #raft-architecture:#60 | `fold_read_and_applied_live_seqs` | A folded read goes through the row reducer: it reads the live seqs applied at or below it, and an answer below them does not count them again (`fold-reads-applied-seqs`). The app already did this (`ActivityRowPositionLedger.foldLedgerRead`, mobile#4924); the case had listed it as differing by mistake. | none |

Web's gaps closed in step 2 for the flag-on path (`inbox_row_position_v1`);
the server's pure inbox model (`inboxPolicyModel.ts`) follows all four rows
since step 2 too. The server runner checks every server-decided predicate
case against both SQL rules: the RisingWave `unread_count` FILTER and the
canonical Postgres read's fragments in `getInboxItems` (search, guest access,
forced reads): `inboxRowMessageCountsUnreadSql` and `inboxPersonalMentionSql`.

## Adding a case

1. Copy the closest case in `cases/`, name the file `<id>.json`.
2. Fill `sources`; set `status`, and `knownGaps` for a side that does not
   follow an agreed rule yet.
3. Run the shared check (schema, ids, and every agreed case against the
   shared rule):
   `pnpm --filter @botiverse/raft-shared exec vitest run src/activityRowContractCases.test.ts`.
4. Run the web loader:
   `pnpm --filter @botiverse/raft-web exec vitest run tests/contractCases.activityRow.test.ts`.
5. A predicate case: run the server check:
   `pnpm --filter @botiverse/raft-server exec vitest run src/services/activityUnreadPredicate.contractCases.test.ts`.
6. The app picks the case up when its vendored copy is next synced.

A new act, `given` key or expectation key: add it to the schema and this
README in the same PR, keeping `formatVersion`.

## Versioning

As [`../unread/`](../unread/README.md#versioning): additive changes keep
`formatVersion` (1); a loader that meets an act or key it cannot drive skips
that case and reports it, never passes it and never fails the whole suite. A
change in meaning or shape bumps `formatVersion`.

## Loaders

A loader validates every file, runs the agreed cases it can drive, and
reports every other case as skipped with its reason. A case is never counted
as passed without its expectations being checked.

- **Shared**: [`packages/shared/src/activityRowContractCases.test.ts`](../../src/activityRowContractCases.test.ts):
  the schema (Ajv strict), every file, `id` = file name, checkpoints in range,
  the named cases present, and every agreed case through `reduceActivityRow` /
  `activityLiveUnread` (`left_out`: also `activityRowLeftOut`;
  `sync_inbox_pull`: `reduceInboxRowsPull`). `read_state_fold` cases are checked for shape only
  (the fold is each client's), and each case not agreed yet must name web's
  and the app's current behaviour.
- **Web**: [`packages/web/tests/contractCases.activityRow.test.ts`](../../../web/tests/contractCases.activityRow.test.ts):
  every agreed case against the shared rule through the package path (the
  `left_out` cases' store path is pinned by `tests/inboxThreadRowInsert.test.ts`,
  "a listed row a live message lifted"), except a non-predicate case with a
  web `knownGaps` entry, skipped with its reason (the `inbox_row.v2` cases
  until web's consumer), and
  each `read_state_fold` case through the real read-state ledger and web's
  fold (`takeLedgerReadEvents`, applied as `foldLedgerReadByPosition` does),
  a case not agreed yet against web's candidate; each
  agreed predicate case through web's flag-on adapter (`rowPositionVerdict`),
  which must give the case's verdict exactly; and each predicate case through
  web's flag-off live patch (`liveActivityUnread` + `liveUnreadFields`), which
  must match, except the cases in its `FLAG_OFF_DIFFERS`, which must still
  differ.
- **Server**: [`packages/server/src/services/activityUnreadPredicate.contractCases.test.ts`](../../../server/src/services/activityUnreadPredicate.contractCases.test.ts):
  each predicate case the server decides, against the RisingWave
  `unread_count` FILTER read from `infra/risingwave/sql/075-…` (and the muted
  boundary, and `078-…` for task rows) executed in PGlite, and against
  `isMessageUnreadEligibleForReceiver`.
- **App** (botiverse/mobile): a pinned copy under
  `compose/shared/src/commonTest/resources/contract-cases/activity-row/` with
  a `SOURCE_SHA` file, as for `unread/`; commonTest decodes the cases and
  drives the app's row reducer and predicate.
