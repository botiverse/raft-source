# RisingWave SQL

These definitions and validation queries support the Inbox materialized views.
They are executable infrastructure inputs, not PostgreSQL/Drizzle migrations.
The numeric prefixes retain links to the design history in `rfcs/`.

`081-computed-joint-members/` builds a parallel generation for computed joint
human membership, including shared parent visibility checks. Numbered files
are single-object build steps; `parity.sql` and `membership-diagnostics.sql`
are read-only validation inputs. Server serving references remain on 078 until
a separately reviewed switch. Its unread arms also read the messages unread
kind columns (`counts_unread`, `agent_only`, `quiet_for_people`;
#raft-architecture:#76): step 01 adds them to the existing `rw_messages`
(`ALTER TABLE ... ADD COLUMN`, after the Postgres publication change in
`pg-source-prepare/`), 02 builds `rw_message_target_v5` on them, and 29–30
`rw_followed_threads_v6`. `pg-source-prepare/10r` reverses the publication
change from the column list saved in 10's receipt. The local bootstrap
declares the columns in the CDC table and does not apply 01. The build contract and rollout gates are in
[the 081 procedure](../../../docs/operations/rw-computed-joint-members-081.md).

`082-read-model-heartbeat/` mirrors `public.read_model_heartbeats` and exposes
its latest row as `rw_read_model_heartbeat_latest`, which the inbox snapshot
reads in the same statement as its rows and totals to hand out a sync cursor
that is never ahead of the content (Activity `inbox_row.v2`,
`#raft-architecture:#70`). That guarantee holds only because the heartbeat
comes through the same CDC source as every inbox-state table. Order: the
server migration, then `pg-source-prepare/` (grant, publication, with
`preflight.sql` receipts before and after), then `01` and `02` on each
cluster. Until that runs, the server answers `syncCursor: null`.

`084-activity-batch-narrow-views/` (`#raft-botiverse-deployment:#411` Option 2A)
eliminates the per-cursor `BatchLookupJoin` and wide serving-index scans on
`channels.activity_unread_totals_batch_by_user.derivation`:
`01` builds `rw_user_server_read_seq_v1` (PK and distribution key
`(user_id, server_id)`), `02` builds the narrow expression covering index
`idx_rw_inbox_serving_v9_activity` on `rw_inbox_serving_v9` (`DISTRIBUTED BY
(receiver_type, receiver_id)`, omitting all three preview columns) for
`trigger_row`, `03` builds `rw_activity_thread_parents_v1` (`ORDER BY
parent_channel_id, server_id, receiver_type, receiver_id`), and `04` builds
`idx_rw_activity_thread_parents_v1_receiver` (`DISTRIBUTED BY (receiver_type,
receiver_id)`) so multi-server `parent` lookups never fan out across 256 vnodes
on the 4-column `GROUP BY` distribution key. Apply `01` through `04` one object
per step and verify read-only `EXPLAIN` + `DESCRIBE` distribution-key coverage
and `parity.sql` before switching readers; an environment that has not yet
built `01` or `03` falls back for 60 s per missing view to the inline SQL arm.

**Initial load rule (Tenny, `#raft-architecture:#70`):** `01` first loads the
table's existing rows by reading Postgres directly, while the shared source
keeps streaming. Until the source passes the snapshot's point, the newest
heartbeat can be a few seconds ahead of the other inbox views (longer during a
Postgres stall), and the 15 s age bound does not catch that. A client that
starts from a cursor ahead of its content never pulls the changes in that gap:
those rows stay wrong until something else touches them. That is a
correctness loss, not a delay, so create or re-create
`rw_read_model_heartbeats` on a cluster only while no client requests
`inbox_row.v2` from it. If v2 is already live there, stop v2 for that cluster
first (the server has no per-cluster heartbeat switch today) and resume it only
after `rw_ddl_progress` is empty, the source's CDC lag is under 1 s, and
`rw_read_model_heartbeat_latest` shows a heartbeat created after the load
finished. The same applies to the self-hosted cutover (`#411`) and to any
rebuild of the source.

The local bootstrap in `packages/server/scripts/bootstrap-risingwave-local.ts`
(`./raftdev start`, which runs it by default, and the `risingwave-real` CI job) selects, statement by
statement, the relations the server reads, their dependencies, and the staged
081 generation from
024 (CDC-table indexes only), 061, 063-unified-inbox-chain, 063-chain-v5,
066 (`rw_inbox_muted_full_v1` only), 075, 078, 071 (indexes only), and 074, followed by the parallel 081 generation, in
that order (078's conversation unread reads 066's `rw_inbox_muted_full_v1`
instead of 075's `rw_inbox_muted_full_v2`, which is therefore not built; 066's
`rw_conversation_unread_v1` and 068's consumers are superseded by 068/076; 076's
serving and totals and
063-chain-v5's watermark by 077, which builds on 076's items; 067's mention
arm, 076's items, agent inbox and conversation unread and all of 077 by 078,
which treats task conversations as sub-conversations; 069's
`rw_followed_thread_stats_v2`, 070's `rw_followed_thread_stats_v3` and 072's
`rw_followed_threads_v4` are superseded by 074's `rw_followed_threads_v5`, which
also covers joint threads, and are not applied; 074 also reads the `rw_tasks`
CDC table). The selection lives in `RISINGWAVE_BOOTSTRAP_ARTIFACTS`
(`scripts/dev/raftdev-risingwave-bootstrap.ts`), which is also the list of
applied relations. When a new generation replaces a
view the server reads, add it there, or the `risingwave-real` job fails. That
script is the consumer to check when
changing file locations.

Do not run every file alphabetically: some are superseded generations kept
because tests still read them. For local setup use `./raftdev start`,
which applies exactly the `RISINGWAVE_BOOTSTRAP_ARTIFACTS` list above, in
order.

The views read Postgres through CDC source tables (`rw_messages`, `rw_channels`
and the others named in each file's prerequisites). The local bootstrap creates
them for a loopback Postgres and RisingWave. For any other cluster, create the
CDC source and its tables first, then apply the same files in the same order.
Then apply 024's CDC-table indexes, 061's mute-state index and
`079-prod-only-indexes.sql`: a cluster without those indexes answers the same
queries with full scans. Recreating the CDC tables does not bring them back. An
index added by hand on a running cluster is recorded in 079 in the same change.

**Rule (effective immediately):** The target contract for the Postgres CDC login
role (staging `slock_rw_cdc`, production `slock_dist_rw_cdc`) is a pure-SQL
least-privilege role (`LOGIN REPLICATION NOSUPERUSER NOBYPASSRLS`) with neither
`neon_superuser` membership nor `ALTER DEFAULT PRIVILEGES` (so sensitive tables
such as `message_keys` are never granted by default). Any Postgres change that
adds a table to `slock_rw_publication` or alters a published column list must
explicitly `GRANT SELECT` on that table—or on the exact published columns for
column-filtered tables, verifying via `has_column_privilege` that published
columns have effective `SELECT` and unpublished columns do not—to the
environment's CDC login role in the same change.

**Current rollout status (remove once `#raft-botiverse-deployment:#382`
completes):** Staging's `slock_rw_cdc` already has neither `neon_superuser`
membership nor `BYPASSRLS` (legacy write/grant-option privileges on
`public.message_mentions` and legacy `SELECT` on `public.inbox_notification_facts`
are queued for revocation in `#382`), so missing grants already fail RisingWave
CDC validation and initial snapshot with `permission denied` on staging.
Production's `slock_dist_rw_cdc` is still a Neon-Console-created role in
`neon_superuser` (`BYPASSRLS`) until `#382`'s same-name SQL rebuild runs: before
that rebuild completes, missing explicit `SELECT` grants on production are
masked by `neon_superuser` and will **not** fail at runtime, so enforce this
rule and the `has_column_privilege` check proactively rather than relying on
runtime errors; once `#382` completes on production, missing grants will fail
with `permission denied` there as well.

`075-inbox-cursor-decouple.sql` and `076-cursor-decouple-consumers.sql` are the
inbox arms with the read cursor as a join condition (a cursor move no longer
rewrites every message of the conversation), plus the 068 consumers re-pointed
at them. `076-parity-checks.sql` compares each new view with the one it
replaces; every pair must report 0. The server reads the
076 views; until an environment has built them, a read that finds one missing
reads its 068 counterpart (`withUnifiedChainTransition` in
`packages/server/src/db/risingwave.ts`). Drop the 068 generation (and
`rw_inbox_normal_v4`, `rw_inbox_muted_prefix_v1`) only after 076 is built
everywhere and traces show no `inbox.rw.unified_chain_view_fallback` events.
Keep `rw_inbox_muted_full_v1`: 078's `rw_conversation_unread_v4` reads it.

The fallback covers a view that is missing or still backfilling (RW 3.0.3
answers `42704 table or source not found` for both), but not a view whose index
is still being built: in that gap reads would go to the new view unindexed and
scan it. So the four server-read views are built under a `_build` name and
renamed only once everything, indexes included, has finished (see Building
the views below).
Until the last rename, at least one read view is missing, so every read stays on
068; after it, all four switch together. A server that reads 076 can therefore
be deployed before, during or after the build. An environment built under the
final names directly (such as the dev bootstrap) must not run that server until
its indexes exist.

`077-deleted-parent-threads.sql` drops threads whose parent is
deleted (an agent's DM after the agent is deleted), archived, or no longer
visible to the receiver (removed from a private, DM or joint parent) from the
human Activity, matching the canonical Postgres read and the sidebar
(`rw_conversation_unread_v3`). `rw_inbox_items_v12`
filters 076's `rw_inbox_items_v11` (which therefore stays, as its base); 077
replaces 076's `rw_inbox_serving_v7`, `rw_activity_totals_v5` and 063-chain-v5's
`rw_activity_watermark_v5` with `rw_inbox_serving_v8`, `rw_activity_totals_v6`
and `rw_activity_watermark_v6`; the columns are unchanged. The server reads serving v8 / totals v6 and, while they are missing, falls
back to v7 / v5, or to 068's v6 / v4 where 076 is not built either (same
mechanism as above, one step further). Unlike 076,
077 is not meant to be identical to what it replaces: `077-parity-checks.sql`
expects the only differences to be threads below a deleted, archived or
invisible parent.

`078-task-conversations.sql` makes a task conversation (`channels.type =
'task'`, task v2: a task's own discussion, with a parent channel but no parent
message) a sub-conversation like a thread everywhere the chain special-cased
threads. `rw_conversation_parent_v1` is `rw_thread_parent_v3` plus one row per
task conversation, whose parent is `channels.parent_channel_id` (the local
parent on every face, joint projections included). On it, with the previous
definitions and the upstream names advanced: `rw_inbox_mention_v7` (a task
conversation is kind 'thread', visible through its parent or a follow),
`rw_task_conversation_replies_v1` (a task conversation's reply count: its chat
messages, not its lifecycle lines), `rw_task_conversation_unread_v1` (a followed
task conversation's unread on the same basis: chat messages after the cursor,
not the reader's own),
`rw_activity_watermark_v7`, `rw_inbox_items_v13` (076's items and 077's parent
filter in one view), `rw_inbox_serving_v9` (+ index), `rw_activity_totals_v7`,
`rw_agent_inbox_v7` (+ index) and `rw_conversation_unread_v4` (+ index). Inside
the chain a task conversation keeps the internal kind 'thread' (the arms and
the Done/suppression target kinds key on it); serving, agent inbox and
conversation unread output kind 'task'; a task row's `reply_count` is its chat
messages (a thread's stays every message), and its `unread_count` /
`first_unread_message_id` (serving) and `unread_count` (conversation unread)
count chat messages only too, so "N new" never counts lifecycle lines; mentions
(the assignment notice) are unchanged. Serving takes a row's task columns
from `rw_tasks` (a task conversation's own task; a thread's by its parent
message). Columns are unchanged, so the server switch is a rename: the server
reads serving v9, totals v7, agent inbox v7 and conversation unread v4 and,
while one is missing, the previous generation (same mechanism as above), where
task conversations are absent. 075's arms, 063's latest/eligibility views and
074's `rw_followed_threads_v5` are unchanged (the followed-threads list reads
task conversations from Postgres). `rw_conversation_unread_v4` reads 066's
`rw_inbox_muted_full_v1` as its muted arm, not 075's `rw_inbox_muted_full_v2`
(075 gives both the same columns and semantics), so it can be built where v2 is
not kept. 078 needs `rw_channels.parent_channel_id`
and `rw_channels.task_id` (`ALTER TABLE rw_channels ADD COLUMN ...` on a
cluster whose CDC table predates them). Adding the columns does not re-snapshot
existing rows: where they were added after Postgres had already filled
`parent_channel_id`, only rows inserted or updated since then carry it in
RisingWave, and older thread rows have it NULL.
078 reads the two columns only for `type = 'task'` rows, all created after the
columns existed, so it is unaffected. A new view must not take a thread's
parent channel from `rw_channels.parent_channel_id`; use `rw_thread_parent_v3`
(or `rw_conversation_parent_v1`), or re-touch the old rows first (a separately
scheduled bulk write). `078-parity-checks.sql` expects
differences only on task conversations and on serving's task columns.

Retirement (RFC 062): once 078 is built everywhere and traces show no
`inbox.rw.unified_chain_view_fallback` naming a 078 view, drop leaf-first, never
CASCADE, with `SHOW CREATE` receipts first: `rw_activity_totals_v6`,
`rw_inbox_serving_v8` and its index, `rw_inbox_items_v12`, `rw_inbox_items_v11`,
`rw_activity_watermark_v6`, `rw_agent_inbox_v6` and its index,
`rw_conversation_unread_v3` and its index, `rw_inbox_mention_v6`; remove them
from `UNIFIED_CHAIN_TRANSITION_VIEWS` in the same change. A cluster that went
from the 068 generation to 078 directly (077 never built, and of 076 only
`rw_agent_inbox_v6` and `rw_inbox_items_v11`) served `rw_inbox_serving_v6`,
`rw_activity_totals_v4`, `rw_agent_inbox_v6` and `rw_conversation_unread_v2`
until the 078 rename, and retires instead: `rw_activity_totals_v4`,
`rw_inbox_serving_v6` and its index, `rw_inbox_items_v10`, `rw_inbox_items_v11`
(not read by any view), `rw_activity_watermark_v5`, `rw_agent_inbox_v6` and its
index, `rw_conversation_unread_v2` and its index, `rw_inbox_mention_v6`,
`rw_inbox_normal_v4`, `rw_inbox_muted_prefix_v1` (10 views, 3 indexes), checked
against `rw_depend` before dropping. While a replaced generation is still the
rename's rollback path, keep it in the transition list until the drop has
run. The older 068 and 076
generations named above go first if they are still present, so no more than
two generations coexist. Keep 075's `rw_inbox_normal_v5` and
`rw_inbox_muted_prefix_v2` and 066's `rw_inbox_muted_full_v1`: 078 reads them
(`rw_inbox_muted_full_v1` is not one of the 068 leftovers to drop).

### Building the views

Every view in 075-078 backfills from the whole message table (078's
`rw_conversation_parent_v1` only from the channel table, and
`rw_task_conversation_replies_v1` and `rw_task_conversation_unread_v1` only from
task conversations' messages; `rw_inbox_preview_need_v1` only from the
views before it). Serving and conversation unread read previews from
`rw_inbox_preview_seq_v1` / `rw_inbox_preview_parent_v1`, which each scan the
message preview view once, so they no longer backfill the message table per
preview join. On a cluster with
real data, build them throttled and one object per step: in the session, before
each `CREATE`, set `BACKGROUND_DDL = true`, cap `STREAMING_PARALLELISM`, and set
`backfill_rate_limit`. Keep the parallelism cap even with a rate limit: a rate
limit alone still occupies every core (see the build note in 063). Before each
step, `rw_ddl_progress` must be empty and the previous object visible in the
catalog.

Order: 075 (`rw_inbox_normal_v5`, `rw_inbox_muted_full_v2`,
`rw_inbox_muted_prefix_v2`); 076 (`rw_inbox_items_v11`, `rw_inbox_serving_v7`,
its index, `rw_activity_totals_v5`, `rw_agent_inbox_v6`, its index,
`rw_conversation_unread_v3`, its index; environments without
`rw_inbox_muted_full_v2` skip `rw_conversation_unread_v3`); 077 (`rw_activity_watermark_v6`,
`rw_inbox_items_v12`, `rw_inbox_serving_v8`, its index, `rw_activity_totals_v6`);
078 (needs 066's `rw_inbox_muted_full_v1`; `rw_conversation_parent_v1`,
`rw_task_conversation_replies_v1`,
`rw_task_conversation_unread_v1`, `rw_inbox_mention_v7`,
`rw_activity_watermark_v7`, `rw_inbox_items_v13`, `rw_inbox_preview_need_v1`,
`rw_inbox_preview_seq_v1`, `rw_inbox_preview_parent_v1`, `rw_inbox_serving_v9`, its
index, `rw_activity_totals_v7`, `rw_agent_inbox_v7`, its index,
`rw_conversation_unread_v4`, its index).


The views the server reads (serving, totals, agent inbox, conversation unread)
and their indexes are created under a `_build` name (a totals `_build` view
reads the serving `_build` view) and renamed to their final names in one session
once the last index has finished and `rw_ddl_progress` is empty, for example:

```sql
ALTER MATERIALIZED VIEW rw_inbox_serving_v8_build RENAME TO rw_inbox_serving_v8;
ALTER MATERIALIZED VIEW rw_activity_totals_v6_build RENAME TO rw_activity_totals_v6;
ALTER INDEX idx_rw_inbox_serving_v8_receiver_build RENAME TO idx_rw_inbox_serving_v8_receiver;
```

The other views are not read by the server and keep their final names. A rename
is catalog-only and does not wait on a barrier. Indexes and downstream views
refer to their upstream by id, so they keep working and the planner keeps using
the renamed index. RW rewrites a dependent view's stored definition to
`FROM <new name> AS <old name>` and does not rewrite the stored text of an index
(it still says `ON ..._build`); both are cosmetic.

Then run the parity checks. Drop a replaced view only after its successor is
built everywhere and traces show no `inbox.rw.unified_chain_view_fallback`
events. Keep `rw_inbox_items_v11`: it is `rw_inbox_items_v12`'s base.

### Mention-only anchors on self-hosted RisingWave

`085-mention-anchors/` supplies two optional covering indexes for the Activity
page. Neither belongs in the Cloud or automatic bootstrap sequence. The
deployment owner applies one statement at a time through mv-bootstrap under
the active DDL pause and backfill rules. Check for equivalent indexes first.
Wait for each index to reach CREATED and verify its distribution key before
starting the next one. On the scoped joint query, EXPLAIN should show a
local_channel_id range on idx_rw_anchor_local and a joint_channel_id lookup on
idx_rw_anchor_siblings. The existing joint_channel_servers primary key includes
server_id, which is unknown for sibling projections. The application does not
name either index. To roll back, drop only the indexes created here in reverse
order through the same controlled path and recheck the plan.
