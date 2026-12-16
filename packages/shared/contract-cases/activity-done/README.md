# Activity Done contract cases

The rules an Activity Done follows on a client, written once as cases that
web and the app (Kotlin Multiplatform) run. Sync Core 1A
(#raft-architecture:#60): each rule here was fixed twice, once per client
(the pairs are in each case's `sources`). Same format family as
[`../activity-row/`](../activity-row/README.md); this directory has its own
schema.

- **`done_request`**: the write a Done sends for a row. A row with a storage
  frontier (`doneFrontierSeq`) sends it as `throughActivitySeq` with
  `frontierSpace: "storage"`; a row from an older server (no
  `doneFrontierSeq`) sends no seq at all; a frontier present but unusable
  (null, or not a positive decimal) sends nothing.
  slock `markDone` / `markDoneOnServer` ↔ mobile#3247.
- **`remote_done`**: a sync change (GET /api/sync/changes) says the
  conversation was Done on another device. No row held, no frontier, a thread
  row, or a row without `latestActivitySeq`: **cannotTell**, read the lists.
  A row past the frontier (exact 64-bit compare): **keptNewerActivity**, as
  shown, no list read. Otherwise (equal covers): **removed**, with the same
  Done hold as a local Done. An undone or a follow change: cannotTell.
  slock `applyRemoteDone` (#11685/#11696) ↔ mobile#4187.
- **`done_frontier_hold`**: a Done on a row with no read-state marker (a
  never-read conversation, a thread with no replies) holds on the row's
  `doneFrontierSeq` and latest message id: a list answer with **exactly**
  both is kept out until `capMs` after the write succeeded. Equality, never
  order (a thread's first reply has a seq in the thread's own domain). Any
  other value, a live message that would bring the row back (not a line quiet
  for people), or a failed write shows it. A row with a marker takes the
  marker hold; a row with neither (older server) takes no hold.
  slock#17912 ↔ mobile#6351.

**`capMs` = 90000**, from the successful write (not the press). It is a
constant of the rule, not a case field. The bound is inclusive: an answer is
kept out while `now <= writeAt + capMs` (web `inboxDoneFrontierHoldKeepsOut`,
the app's `ActivityDoneFrontierHold`), so at `writeAt + capMs + 1` it shows.
It is the marker hold's bound (the 60 s stale-cache copy + RisingWave lag).
It was 10000 (relists measured up to ~9 s) until #triage:#767: under a burst
of Dones (one tab, 189 in 2.5 min) RisingWave lagged 21-30 s behind the write
and 30 rows were listed again. The hold only covers an answer with exactly the
frontier and latest message Done covered, so the longer cap only keeps out a
server still serving what Done covered. While the write is in flight
(between `markDone` and `writeCommits`) the hold stands too, bounded by the
same 90000 from the press so a write that never settles does not hide the row
for good (web since #triage:#767, slock#18637). A client that queues Done
writes runs that bound from the write's send, and holds a row whose write is
still queued with no deadline (web since #triage:#823: at most 3 Done writes
in flight per server). With no queue the send is the press.
The 90 s cap only masks read-model lag (Tenny, #triage:#767; the lag itself
is tracked separately): the hold still ends early when the served row changes
(another frontier or latest message) or a live message would bring the row
back, and a reconnect reads the list again, so a message missed while
disconnected shows through that read. Cases
`frontier_hold_long_cap_new_message_shows` and
`frontier_hold_long_cap_live_message_releases` pin the early end past the
old 10 s.

Plain JSON: `case.schema.json` (JSON Schema 2020-12) and one case per file in
`cases/`.

## A case

```json
{
  "formatVersion": 1,
  "id": "remote_done_newer_activity_keeps",
  "rule": "remote_done",
  "title": "A row past the frontier stays as shown, and no list is read",
  "status": "agreed",
  "given": { "rows": [{ "kind": "channel", "latestActivitySeq": "100" }] },
  "steps": [{ "act": "syncConversation", "done": { "done": true, "doneFrontierSeq": "99" } }],
  "expect": { "outcome": "keptNewerActivity" }
}
```

| Field | Meaning |
| --- | --- |
| `formatVersion` | `1`. As [`../activity-row/`](../activity-row/README.md#versioning). |
| `id` | The file name without `.json`, `snake_case`. |
| `rule` | `done_request`, `remote_done` or `done_frontier_hold`. |
| `title`, `why` | What the case says, and why the rule is so. |
| `status` | `agreed`, or `pending-product-decision` (not agreed between the sides yet, see [`../activity-row/`](../activity-row/README.md#not-agreed-yet)). |
| `sources` | Where web / app implement it today. Documentation only. |
| `knownGaps` | An agreed rule a side does not follow yet: `{client, reason, followUp}`. That side skips the case and reports the reason. |
| `given` | `done_request`: `row {kind, id, doneFrontierSeq?}`. `remote_done`: `rows [{kind, latestActivitySeq?}]`, the rows held for the conversation. `done_frontier_hold`: `row {kind, marker, doneFrontierSeq?, latestMessageId}`, the listed row Done is pressed on. |
| `steps` | `done_request`: `[]`. `remote_done`: one `syncConversation`. `done_frontier_hold`: acts in order, each with `atMs`. |
| `checkpoints` | `done_frontier_hold`: `{afterStep (1-based), shown?, hold?}`. |
| `expect` | `done_request`: `{request}`. `remote_done`: `{outcome}`. `done_frontier_hold`: `{shown?, hold?}`. |
| `decision` | Not agreed cases only: `{question, owner, candidates[]}`. |

`kind` is `channel`, `dm` or `thread`. A thread row's `id` is its
`threadChannelId`. `doneFrontierSeq` absent means an older server that does
not send it; on `done_request`, `null` means present but unusable. `marker` is
the row's read-state marker (its `readState.latestActivity` seq), `null` for
none.

### Seqs are decimal strings

As in [`../activity-row/`](../activity-row/README.md#seqs-are-decimal-strings):
every seq is a canonical decimal string compared exactly (BigInt / Long),
never as a floating-point number. `done_request_thread_storage_frontier`
(9007199254740993) and `remote_done_lexicographic_trap_removes` (99 vs 100)
catch a float or a string compare.

### Time is virtual

`atMs` is milliseconds since the case started, non-decreasing. A loader moves
its clock to each step's `atMs` (web moves `Date.now`; the app drives its hold
with a virtual clock). No case depends on the real time between steps.

### Acts

| Act | Rule | Fields | Meaning |
| --- | --- | --- | --- |
| `syncConversation` | `remote_done` | `done? {done, doneFrontierSeq}`, `follow? {followed, threadDone}` | A sync conversation change for the rows' conversation. |
| `markDone` | `done_frontier_hold` | `atMs` | Done is pressed; the row leaves the list. Always followed by its write. |
| `writeCommits` | `done_frontier_hold` | `atMs` | The Done write succeeds; the cap runs from here. |
| `writeFails` | `done_frontier_hold` | `atMs` | The Done write fails; the hold goes. |
| `answer` | `done_frontier_hold` | `atMs`, `row {marker, doneFrontierSeq?, latestMessageId}` | A list answer listing the row with these values. |
| `liveMessage` | `done_frontier_hold` | `atMs`, `quiet` | A live message of the conversation. `quiet`: a line quiet for people that does not mention the viewer. |

### Expectations

- `request`: the one Done write sent, `{method, path, body}`, or `null`:
  nothing sent. `path` is the full route (`/api/channels/inbox/done` for
  channel and DM rows, `/api/channels/threads/done` for thread rows); `body`
  is compared whole.
- `outcome` (`remote_done`): `removed`, `keptNewerActivity` or `cannotTell`
  (see above). `cannotTell` and `keptNewerActivity` leave the rows as they
  were.
- `shown` (after an `answer`): the answer's row is listed (`true`) or kept
  out (`false`).
- `hold`: which hold Done armed as of that step: `marker`, `frontier` or
  `none`.

## Adding a case

1. Copy the closest case in `cases/`, name the file `<id>.json`.
2. Fill `sources`; set `status`, and `knownGaps` for a side that does not
   follow an agreed rule yet.
3. Run the shared check (schema, ids, step order):
   `pnpm --filter @botiverse/raft-shared exec vitest run src/activityDoneContractCases.test.ts`.
4. Run the web loader:
   `pnpm --filter @botiverse/raft-web exec vitest run tests/contractCases.activityDone.test.ts`.
5. The app picks the case up when its vendored copy is next synced.

A new act, `given` key or expectation key: add it to the schema and this
README in the same PR, keeping `formatVersion`.

## Loaders

A loader validates every file, runs the agreed cases it can drive, and
reports every other case as skipped with its reason. A case is never counted
as passed without its expectations being checked.

- **Shared**: [`packages/shared/src/activityDoneContractCases.test.ts`](../../src/activityDoneContractCases.test.ts):
  the schema (Ajv strict), every file, `id` = file name, checkpoints in range,
  time order, the named cases present. These rules are not shared functions
  (yet), so nothing runs here.
- **Web**: [`packages/web/tests/contractCases.activityDone.test.ts`](../../../web/tests/contractCases.activityDone.test.ts):
  every agreed case through web's own code, the store included:
  `markDone` and `markDoneOnServer` (`done_request`), `applySyncConversation`
  over the store's rows (`remote_done`), and `markDone`, `refreshInbox` and the
  live message handlers with `Date.now` at each `atMs` (`done_frontier_hold`).
  A case not agreed yet runs against web's candidate. A press and its write
  are one store call on web, so no checkpoint sits between `markDone` and its
  write (the shared check rejects one).
- **App** (botiverse/mobile): a pinned copy under
  `compose/shared/src/commonTest/resources/contract-cases/activity-done/`
  with a `SOURCE_SHA` file, as for `activity-row/`.
