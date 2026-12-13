# Activity event archive and weekly successor

0875 prepares an empty RANGE parent, lookup indexes, and ten UTC Monday partitions (five prior, current, four future). Existing apps continue to use the original table. Run the daily psql job with a direct maintenance connection. Each missing partition takes an exclusive lock on its parent, with a two-second lock timeout. Concurrent job or catalog conflicts fail visibly and can be retried. The partition coverage alert belongs to phase H.

    psql -X "$MAINTENANCE_URL" -f create-ahead.sql

## Export and verify

Build the image from this directory. The one-off Fargate definition is a template for phase A's image, secret, roles, region and log group. Run it in the private VPC subnets with the replica and S3 endpoints reachable. Set its command to the arguments below. The template requests 200 GiB of ephemeral storage. Estimate peak GiB from measured compressed weekly spool sizes (including the agent ID prefix): sum all weeks, add the largest week of compressed shards, the largest single compressed download, image layers and a margin for growth. Benchmark representative weeks and confirm the estimate fits available space before launch. If it exceeds capacity, provision larger scratch storage before running. Each shard must fit a single S3 PutObject (5 GiB). Record runtime, replica read I/O, lag, temporary sort disk and compressed bytes in the staging rehearsal before sizing a production task.

    export --source agent_activity_events_archive --monday 2026-06-01 --bucket BUCKET --commit GIT_SHA --replay-lsn POST_FREEZE_LSN --freeze-record /run/freeze.json
    verify --source agent_activity_events_archive --monday 2026-06-01 --bucket BUCKET --replay-lsn POST_FREEZE_LSN --freeze-record /run/freeze.json

Pass a UTC Monday per invocation. Use --through for an inclusive Monday range. For a whole frozen source use --all-weeks. One SQL aggregate groups the independent database checksums/counts by UTC week. Whole-source export scans the heap once more without ordering, writing compressed task-local weekly files with at most 32 writers. It checks both query plans for sort nodes. The snapshot closes before the first bucket request. Each week is then split into 64 shards, verified and released. Empty intervening weeks also receive manifests. Whole-source verify needs only the aggregate and releases the snapshot before downloading. Retry order may differ. The published manifest identifies the files to verify and unreferenced uploads are collected in phase G. The final report compares the sum of database counts to downloaded rows. An empty table produces no manifests or deletion evidence. Explicit Monday ranges retain their ordered cursor and snapshot through verification.

After the primary commits the freeze/detach, record its WAL position and keep the source immutable. Supply the operator's attestation as a mounted JSON file, for example:

    {"source":"agent_activity_events_archive","action":"freeze","postCommitLsn":"2A/7FC30018","changeRecord":"raft change #123"}

The operator reviewing deletion must check the linked record establishes the named source was frozen at that fence and has stayed frozen. On a replica, the nonzero post-commit fence must already be replayed before the snapshot starts. Reports include recovery status, required and observed replay LSN, UTC snapshot timestamp and the supplied attestation. Only a successful report with top-level `deletionEvidenceEligible: true` can support a later human approval. A primary run, a missing attestation or an older manifest without the matching freeze evidence cannot qualify on retry. Conditional publication preserves the original evidence. A failed check, cancellation or manifest race yields no positive report for that week. Retain the source and verify the winning manifest. Rehearse on an Aurora reader after migration and confirm recovery status and replay LSN advance past an observed primary freeze commit before relying on its evidence.

Each source has one manifest per UTC week. It names all 64 immutable parts, their sizes and SHA-256 digests, including compressed empty streams. UUID hashing and row canonicalization are recorded in the manifest. The SQL checksum and downloaded JSONL checksum sum all SHA-256 bits with multiplicity. JSON object order, whitespace and duplicate keys inside entries follow PostgreSQL JSONB normalization. If PostgreSQL cannot normalize entries, the job uses pg_input_is_valid (PostgreSQL 16+) to report an offending row ID at the same snapshot and stops. SQL reads use one read-only repeatable-read snapshot. Only the manifest publishes a generation. Files left by an interrupted run have no authority. The phase G role must account for unreferenced objects and superseded object versions during physical deletion. Each rewrite appends its time, scope and superseded object keys to rewrites; historical files may already have expired through deletion processing. Source names must remain stable across retries.

## Scratch restore

Record requester, purpose, source, UTC weeks, allowed agents, reader identity and expiration in a task. Use the named read role and manifest keys only. Validate every compressed size/hash, shard, row range, complete file list and aggregate against its manifest before loading. Use a disposable, access-restricted PostgreSQL database and a scratch table with the seven source column types. Parse JSONL as UTF-8. For each permitted row use a parameterized insert:

    INSERT INTO scratch SELECT * FROM json_populate_record(NULL::scratch, $1);

Resolve the requested server to its allowed agent IDs through the authorized mapping. Exclude every agent/server on the current phase G tombstone list before exposing any row, recheck the list at handoff, and fail closed if either mapping or list is unavailable. Remove the scratch database after use and record the actor, counts and completion time. The integration test restores only synthetic data.

## Phase E cutover contract

The background copy is preparatory. Use a direct migration connection with psycopg installed, run once per whole hot week, starting with the UTC Monday containing the 30-day cutoff. Pages follow the existing agent/time index. A repeated pass skips existing primary keys. Start with one worker and adjust delay using WAL, replica lag, disk and latency measurements.

    DATABASE_URL=... python copy-hot.py --monday 2026-11-30 --limit 1000 --pause 0.25

Before the first authoritative copy pass, the separately approved cutover migration must start durable change capture on the old table (including late/backdated inserts, deletes, updates with original and new identity, and server purges). Alternatively quiesce writers and purges for the entire authoritative copy and validation. A timestamp high-water mark cannot reconcile concurrent changes. A pilot copy predating capture requires a full set reconciliation, including surplus target rows. Establish privileges, FK/orphan handling, free disk and the handling of out-of-range history writes before cutover. Monitor insert errors and provision any required historical partitions before resuming writers.

Preserve global dedupe with a separately numbered, unpartitioned key table, unique on (agent_id,dedupe_key), containing event_id and indexed created_at. Seed it from final hot rows. All keyed writers must claim the key and insert the event in one transaction; a conflict skips the event. Audit every writer, including explicit conflict-target SQL. On detach, expire keys for exactly that week in the same coordinated operation. Older retries may create new rows. Exercise duplicate, undo, purge and late-event cases before routing traffic.

Drain captured identities in bounded batches by re-reading current source state. Validate full hot-set equality (including extra target rows) and keys at a common snapshot, then keep capturing all later changes. Pause/drain writers and purge workers for the final bounded tail, use a short lock timeout, replay touched identities and validate the tail, keys, grants, FK and index-name conflicts. Rename both tables atomically. Keep the old table frozen. Abort before rename on any discrepancy. Before new writes, rollback can reverse the rename. After new writes, freeze again and reconcile all post-swap inserts/updates/deletes to the old table before reversing. Disable the old writer versions at the cutover boundary. An application rollback to one using the old unique conflict target is unsafe after cutover. Rehearse this protocol on a scratch copy; phase E owns change capture, global keys, writer rollout and execution.

## Regression check

Use Python 3.14 with psycopg[binary], boto3 and moto[s3], PostgreSQL server binaries (PG_BINDIR or pg_config) and psql on PATH. From packages/server run pnpm run test:activity-retention. This is a manual regression outside hosted CI. It starts a private Unix-socket primary and physical standby plus a mock bucket, checks multiweek snapshot consistency during a concurrent insert, empty weeks, retry evidence, scratch restore, invalid entries, corruption and missing objects. The image installs the locked Linux wheels with pip --require-hashes.

### One-week scratch benchmark

Run the image in the VPC with task-local ephemeral storage (`TMPDIR`, default
`/tmp`) and a read-only direct replica connection in `DATABASE_URL`. Use the
image entrypoint with ECS command `["benchmark","--monday","2026-05-04"]`,
equivalent to `python archive.py benchmark --monday 2026-05-04`. The table
is fixed to `public.agent_activity_events_archive` and the UTC interval is
May 4 inclusive through May 11 exclusive. No AWS credentials, bucket, manifest,
freeze record or WAL fence are used.

One repeatable-read, read-only snapshot on a standby covers the SQL count and
checksum plus the unordered cursor scan into 64 compressed shards. The task
closes the connection, decompresses the shards locally, compares count and
checksum, and removes its temporary directory before reporting. Task teardown
discards the ephemeral volume after a hard kill. This measures a single week
before freeze and grants no deletion eligibility.

Stdout contains one JSON result. Success includes `ok`, `databaseRows`,
`scratchRows`, `uncompressedBytes` (UTF-8 JSONL including newlines),
`compressedBytes` (sum of shard lengths), and `scratchPeakAllocatedBytes`
(allocated blocks for the directory and all append-only shards at completion).
`aggregateMs` measures the aggregate query, `scanAndCompressMs` includes
cursor transfer and compression, and `databaseWallMs` spans connect through
transaction completion and disconnect. These are elapsed times. Collect
replica I/O and replay lag externally over the task window. Failure exits
nonzero with `ok: false`; SQL diagnostics and data values stay out of task logs.

## Phase G operations

0878 adds two empty receipt tables. Deploy the migration before the purge writer. Keep production delete rules disabled until all writer replicas record receipts. Recheck that every nonnull servers.purged_at has a receipt at rollout. Tenny found zero completed purges on December 3 and canceled historical backfill. The final purge transaction captures all retained agent IDs for that server including archived agents. Account retirement hands agents over or archives them. Neither case starts an activity erasure deadline.

Run `python erase.py status` hourly with a read-only monitoring role. Its JSON reports pending, age at least seven days, age at least fourteen days, and completed purges without receipts. Alert immediately on missing receipts, any failing sweep, missing daily status check, or age at least seven days. Page the purge owner on a seven-day warning and on any missed fourteen-day deadline. Schedule approved `python erase.py sweep --bucket BUCKET` only when status reports pending > 0, on the direct primary and retry failed runs hourly. The deadline runs from purged_at. Reserve and measure enough throughput for a full inventory and verification before enabling real erasure. Logs should retain the invocation identity, UTC run times, exit status and aggregate output. Restrict access to service errors. Each production destructive run needs the approval in the retention proposal.

Use the restricted retention bucket with the deployment's expected account and prefix. The sweep role needs GetBucketVersioning, ListBucketVersions, GetObject/GetObjectVersion, PutObject, and DeleteObject/DeleteObjectVersion scoped to the weekly namespace and KMS permissions for those objects. Allow only the fenced tasks to write to the namespace. Keep the export role read/write without deletion, the restore role read-only, and the erasure role separate. The erasure DB role needs SELECT on source and receipt tables and servers, DELETE on the activity relations and UPDATE(verified_at) on activity_erased_servers. The application purge writer needs INSERT on the receipts. No role requires removing receipts. Provision the scheduler, IAM, secrets, warnings and human approval routing before enabling sweeps. Retain the receipt tables beyond source table drops.

Export takes a shared session advisory lock on the direct primary using ARCHIVE_FENCE_DATABASE_URL, including when DATABASE_URL reads a replica. Use a connect-only primary role with advisory-lock access and no table privileges. Standby verify needs only the replica DSN and checks replay, freeze evidence, object contents and the manifest revision. A verification report describes each week at its final manifest read. Keep later destructive actions under the primary fence and recheck the revision at handoff. The export snapshot must include the ledger fence. Erasure takes the same lock exclusively. Drain old unfenced exporters before rollout. Coordinate all detach/rename/copy/drop operations and scratch restores through the same primary fence (73206759460087054). For restore, hold the shared session lock from manifest lookup until the scratch data is discarded. Use isolated scratch with no consumer grants. At handoff, use a short primary transaction locking activity_erased_agents IN SHARE MODE, recheck all requested IDs against the ledger, and withhold access on an absent mapping, a denied ID, or any error. Release the transaction immediately after handoff. Do not retain scratch past the approved restore session.

The current source inventory expects the live, archive and pre-cutover weekly parent, plus detached aae_week_YYYY_wWW and agent_activity_events_old or agent_activity_events_old_N tables. Attached partitions are covered through the parent. Phase E/F must revise the expected inventory before planned renames or drops. SQL deletion removes accessible database tuples. PostgreSQL reclaims the old tuple storage by vacuum, and backup retention is controlled by the database operator. Ensure the retention configuration for backups, scratch copies and replicas meets the physical deadline independently.

A sweep runs again for already verified IDs, to detect late copies. It checks every manifest, replaces it conditionally, then inspects all object versions under every week, including unreferenced directories and delete-marker-hidden versions. Only the exact obsolete data versions containing erased rows are removed. A failure leaves receipts pending and keeps the published manifest readable. Provision object-version access even for null versions. Unsupported layouts, Object Lock, incomplete source inventory, unavailable mappings and checksum failures require intervention. Do not grant the erasure role Object Lock bypass. Keep non-archive objects outside the weekly namespace.

### Fixed Neon read-only endpoint

For phase D, yezizp approved a temporary Neon branch. In staging cross confirmed that a branch can start with one read-only endpoint, that recovery is true there and that `neon.branch_id` matches the child. Staging reported a six-hour history window. Read the actual project window again before creating each branch. Use a separate branch for the pre-freeze benchmark. The branch contains the entire database. Inject the direct TLS DSN only into the task secret. Use the existing read-only role, with no pooling or application access.

Before creation, cross records the project history window, the parent branch ID, F and the observation time. For formal export take F after the freeze commits. Create the child at F within that window. Save the creation request and control-plane readback with the project, parent and child IDs, requested LSN, returned parent_lsn, endpoint ID, host, type, binding and UTC creation time. Restrict changes to endpoints, branch resets and rebinding until cleanup. Tenny uses independent read-only control-plane access after creation, after export and immediately before deletion. At each readback compare the same fields and inspect the operation history. Only the single recorded read-only endpoint may appear in that history. Compare both LSNs numerically to F. The SQL snapshot checks recovery, isolation, identity and OID. The fork position and endpoint history require the control-plane records.

For benchmark, export and verify append `--fixed-neon-branch`. Set `ARCHIVE_BRANCH_RECORD` to a protected read-only JSON file prepared from the approved change record. Example shape (synthetic values):

```json
{"changeRecord":"fixture-53","project":"fixture-project","parent":"br-parent","child":"br-child","host":"ep-fixture.region.neon.tech","database":"fixture","role":"archive_reader","tableOid":4242,"expectedParentLsn":"1/2"}
```

Benchmark may use a separately recorded pre-freeze point. Both formal commands require the same branch file, freeze record and post-commit F. The manifests bind these expectations to the snapshot. Retain the successful export completion reports and match every referenced export run ID from the independent whole-source verify report. Verify uses read-only bucket credentials. Weekly results are provisional.

NotZZ injects `ARCHIVE_LEDGER_DATABASE_URL` into branch export and branch verify only. Use a direct TLS connection to the recorded parent and a primary login with only SELECT on `public.activity_erased_agents` and `public.activity_erased_servers`, without other table grants or inherited write privileges. The task compares both ledgers before scanning and at completion. A changed ledger requires a fresh approved source. Only export receives `ARCHIVE_FENCE_DATABASE_URL` for the shared primary lock. Benchmark and standby verify need only their source DSN.

After independent verify, or on failure, cross immediately deletes all endpoints and the branch and records IDs and UTC deletion times. Never keep the branch overnight. Before deletion approval Tenny independently checks the complete endpoint history from creation through cleanup, read-only types and bindings, absence of resets or rebinds, and final absence and deletion times of every endpoint and the child. Attach both matching control-plane records, completed export and verify reports, and the matching freeze record. Missing or incomplete history or any mismatch blocks approval. Recheck the manifest revisions and the erasure fence at handoff.

### Benchmark failure status

For a pinned image implementing this protocol, the launcher can decode a failed
benchmark's archive container exit code without reading its logs. Failed runs
have a null status summary.

| Exit code | failure.stage | failure.category |
| --- | --- | --- |
| 40 | bootstrap | setup_failed |
| 41 | connect | connection_setup_failed |
| 42 | validation | validation_failed |
| 43 | query | database_error |
| Other, missing, or ambiguous failure signal | unknown | unknown |

Connection setup includes local DSN and fixed-branch checks before the driver
opens a connection. Code 42 covers branch snapshot, schema, and scratch
integrity checks. A successful benchmark exits 0 and emits the measured report.

`connect-diagnostic --fixed-neon-branch` uses the benchmark branch record and connection parameters.
It calls psycopg once, closes the connection immediately, and emits one JSON object. The
`category` values and process exit codes are `connected` (0), `local_parameters_rejected` (51),
`server_auth_rejected` (52), `certificate_verification_failed` (53), `connection_timeout` (54),
`unknown` (55), and `server_rejected_other` (56, explicit non-password ERROR/FATAL). When connection setup was attempted, `elapsed_ms` is the integer
monotonic duration of the driver call, including DNS and driver address selection, excluding
close. It totals all attempts. With three addresses and the default 130-second timeout per
attempt, three timeouts can take approximately 390 seconds plus overhead. A complete driver
failure list reports integer `attempt_count` for its entries. A recognized single failure
reports 1. Success, pre-connect rejection and errors without a reliable count omit this field.
Only unanimous recognized failures share a category. Mixed or ambiguous failures return 55.
