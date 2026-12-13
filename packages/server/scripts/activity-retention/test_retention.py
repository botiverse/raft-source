"""Integration with an isolated PostgreSQL cluster and an in-process S3 service."""
from compression import zstd
from contextlib import redirect_stdout
from datetime import date, timedelta
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import boto3
from moto import mock_aws
import psycopg

import archive


class RetentionTest(unittest.TestCase):
    def test_benchmark_redacts_errors(self):
        script = Path(__file__).with_name("archive.py")
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, TMPDIR=tmp, DATABASE_URL="invalid-secret-option=private")
            for monday, code in (("2026-05-04", 41), ("private-argument", 40)):
                run = subprocess.run([sys.executable, script, "benchmark", "--monday", monday],
                                     env=env, capture_output=True, check=False)
                self.assertEqual(run.returncode, code)
                self.assertEqual(json.loads(run.stdout), {"ok": False})
                self.assertEqual(run.stderr, b"")
                self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_benchmark_failure_exit_protocol(self):
        # Exercise the entrypoint in a child because it redirects the process descriptors.
        fixture = """
from unittest.mock import MagicMock
import os, psycopg, runpy, sys
scenario = sys.argv.pop()
db = MagicMock()
psycopg.connect = lambda *a, **kw: db
db.__enter__.return_value = db
if scenario == "query":
    db.execute.side_effect = psycopg.DatabaseError("private query text")
elif scenario == "validation":
    db.execute.return_value.fetchone.return_value = (False,)
elif scenario == "unknown":
    db.execute.side_effect = RuntimeError("private exception")
elif scenario == "interrupt":
    db.execute.side_effect = InterruptedError("private signal")
runpy.run_path("archive.py", run_name="__main__")
"""
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, TMPDIR=tmp, DATABASE_URL="fixture",
                       ARCHIVE_BRANCH_RECORD=str(Path(tmp) / "missing"))
            for case, code in (("bootstrap", 40), ("query", 43), ("validation", 42),
                               ("unknown", 1), ("interrupt", 1)):
                flags = ["--fixed-neon-branch"] if case == "bootstrap" else []
                with self.subTest(case=case):
                    proc = subprocess.run([sys.executable, "-c", fixture, "benchmark", "--monday",
                                           "2026-05-04", *flags, case], cwd=Path(__file__).parent,
                                          env=env, capture_output=True)
                    self.assertEqual(proc.returncode, code)
                    self.assertEqual(proc.stdout, b'{"ok": false}\n')
                    self.assertEqual(proc.stderr, b"")
                    self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_reopened_spool(self):
        days = [date(2026, 1, 5) + timedelta(weeks=n) for n in range(33)]
        cursor = MagicMock()
        cursor.__iter__.return_value = [(day, str(n), "agent") for n, day in enumerate(days + days[:1])]
        db = MagicMock()
        db.cursor.return_value.__enter__.return_value = cursor
        with tempfile.TemporaryDirectory() as tmp:
            archive.spool_weeks(db, None, Path(tmp))
            records = archive.spool_records(Path(tmp) / days[0].isoformat())
            self.assertEqual(list(records), [(None, "0", "agent"), (None, "33", "agent")])

    def test_roundtrip(self):
        folder = Path(__file__).resolve().parent
        pg = Path(os.environ["PG_BINDIR"]) if "PG_BINDIR" in os.environ else Path(subprocess.check_output(["pg_config", "--bindir"], text=True).strip())
        with tempfile.TemporaryDirectory() as tmp, mock_aws():
            cluster = Path(tmp) / "db"
            subprocess.run([pg/"initdb", "-D", cluster, "-A", "trust", "--no-locale", "-E", "UTF8"],
                           check=True, stdout=subprocess.DEVNULL)
            subprocess.run([pg/"pg_ctl", "-D", cluster, "-o", f"-k {tmp} -c listen_addresses=''",
                            "-l", Path(tmp)/"log", "-w", "start"], check=True)
            try:
                dsn = f"host={tmp} dbname=postgres"
                args = SimpleNamespace(mode="export", bucket="activity-test", monday="2026-11-30",
                                       source="agent_activity_events", commit="a"*40, replay_lsn=None, freeze_record=None, all_weeks=False, through=None)
                s3 = boto3.client("s3", region_name="us-east-1")
                s3.create_bucket(Bucket=args.bucket)
                with psycopg.connect(dsn, autocommit=True) as db:
                    migration, = (folder/"../../drizzle").glob("*_activity_events_weekly.sql")
                    db.execute(migration.read_text())
                    subprocess.run(["psql", "-X", dsn, "-f", folder/"create-ahead.sql"], check=True)
                    db.execute("CREATE TABLE agent_activity_events (LIKE agent_activity_events_weekly INCLUDING DEFAULTS)")
                    db.execute("""INSERT INTO agent_activity_events(id,agent_id,activity,entries,created_at)
                        SELECT gen_random_uuid(), gen_random_uuid(), 'working', '[{"x":"hello"}]', ts
                        FROM unnest(ARRAY['2026-11-30','2026-12-06 23:59:59.999999','2026-12-07']::timestamptz[]) ts""")
                    # An explicit fixture partition makes the test independent of the current date.
                    if not db.execute("SELECT to_regclass('aae_week_2026_w49')").fetchone()[0]:
                        db.execute("""CREATE TABLE aae_week_2026_w49 PARTITION OF agent_activity_events_weekly
                                      FOR VALUES FROM ('2026-11-30 UTC') TO ('2026-12-07 UTC')""")
                    copy = runpy.run_path(str(folder/"copy-hot.py"))["copy"]
                    for _ in range(2):
                        copy(db, date.fromisoformat(args.monday), 1, 0)
                    self.assertEqual(db.execute("SELECT count(*) FROM agent_activity_events_weekly").fetchone()[0], 2)
                    for mode in ("export", "export", "verify"):
                        args.mode = mode
                        with redirect_stdout(io.StringIO()) as output:
                            archive.run_range(args, db, s3)
                        report = json.loads(output.getvalue())
                        self.assertTrue(report["match"])
                        self.assertEqual(report["objects"]["count"], 2)
                    prefix = "agent_activity_events/v1/week=2026-W49/source=agent_activity_events"
                    manifest = archive.manifest_at(s3, args.bucket, prefix)
                    self.assertEqual(len(manifest["files"]), 64)
                    db.execute("CREATE TEMP TABLE scratch (LIKE agent_activity_events)")
                    for item in manifest["files"]:
                        body = s3.get_object(Bucket=args.bucket, Key=item["key"])["Body"].read()
                        for line in zstd.decompress(body).splitlines():
                            db.execute("INSERT INTO scratch SELECT * FROM json_populate_record(NULL::scratch,%s)",
                                       (line.decode(),))
                    self.assertEqual(db.execute("SELECT count(*) FROM scratch").fetchone()[0], 2)
                    self.assertFalse(report["deletionEvidenceEligible"])
                    self.assertFalse(manifest["evidence"]["inRecovery"])
                    # W49 already exists, W51 is empty, W52 is new.
                    db.execute("""INSERT INTO agent_activity_events SELECT gen_random_uuid(), agent_id, activity,
                        detail, entries, dedupe_key, '2026-12-21 UTC' FROM agent_activity_events LIMIT 1""")
                    args.mode, args.all_weeks = "export", True
                    spool = archive.spool_weeks
                    def concurrent_insert(*params):
                        with psycopg.connect(dsn) as writer:
                            writer.execute("""INSERT INTO agent_activity_events SELECT gen_random_uuid(),
                                agent_id, activity, detail, entries, dedupe_key, '2026-12-22 UTC'
                                FROM agent_activity_events LIMIT 1""")
                        spool(*params)

                    def require_idle(**kwargs):
                        self.assertEqual(db.info.transaction_status, psycopg.pq.TransactionStatus.IDLE)

                    s3.meta.events.register("before-call.s3", require_idle)
                    with patch.object(archive, "spool_weeks", concurrent_insert), redirect_stdout(io.StringIO()) as output:
                        archive.run_range(args, db, s3)
                    *weekly, summary = map(json.loads, output.getvalue().splitlines())
                    self.assertEqual([r["objects"]["count"] for r in weekly], [2, 1, 0, 1])
                    self.assertEqual(summary["database"], summary["weeklyTotal"])
                    self.assertEqual(len({r["evidence"]["snapshotAt"] for r in weekly}), 1)
                    self.assertFalse(summary["deletionEvidenceEligible"])
                    db.execute("DELETE FROM agent_activity_events WHERE created_at = '2026-12-22 UTC'")
                    # The fixture has no indexes. Count physical sequential scans on the source
                    # itself, excluding the concurrent writer used in the snapshot test.
                    def scans():
                        db.execute("SELECT pg_stat_force_next_flush()")
                        return db.execute("""SELECT seq_scan FROM pg_stat_all_tables
                            WHERE relid='agent_activity_events'::regclass""").fetchone()[0]
                    # Reverse physical order before retry; published keys remain authoritative.
                    db.execute("CREATE INDEX reorder_retry ON agent_activity_events(created_at DESC)")
                    db.execute("CLUSTER agent_activity_events USING reorder_retry")
                    db.execute("DROP INDEX reorder_retry")
                    before = scans()
                    with redirect_stdout(io.StringIO()):
                        archive.run_range(args, db, s3)
                    self.assertEqual(scans() - before, 2)
                    args.mode = "verify"
                    before = scans()
                    with redirect_stdout(io.StringIO()):
                        archive.run_range(args, db, s3)
                    self.assertEqual(scans() - before, 1)
                    s3.meta.events.unregister("before-call.s3", require_idle)
                    args.mode, args.all_weeks = "verify", False
                    key = next(x["key"] for x in manifest["files"] if x["size"] > 20)
                    body = s3.get_object(Bucket=args.bucket, Key=key)["Body"].read()
                    s3.put_object(Bucket=args.bucket, Key=key, Body=body[:-1] + bytes([body[-1] ^ 1]))
                    with self.assertRaisesRegex(ValueError, "size/hash mismatch"):
                        archive.run_range(args, db, s3)
                    s3.put_object(Bucket=args.bucket, Key=key, Body=body)

                    # A partial erasure must leave the original receipt pending.
                    import erase
                    from erasure_fence import archive_fence
                    db.execute((folder/"../../drizzle/0878_activity_erasure_receipts.sql").read_text())
                    db.execute("CREATE TABLE servers(id uuid PRIMARY KEY,purged_at timestamptz)")
                    server = db.execute("INSERT INTO servers VALUES(gen_random_uuid(),now()) RETURNING id").fetchone()[0]
                    db.execute("INSERT INTO activity_erased_servers SELECT id,purged_at,NULL FROM servers")
                    db.execute("CREATE TABLE agent_activity_events_archive AS TABLE agent_activity_events")
                    db.execute("INSERT INTO activity_erased_agents SELECT agent_id,%s FROM agent_activity_events ORDER BY created_at LIMIT 1", (server,))
                    args.ledger_fence = db.execute("SELECT pg_current_wal_insert_lsn()::text").fetchone()[0]
                    with self.assertRaisesRegex(RuntimeError, "source contains erased activity"):
                        archive.run_range(args, db, s3)
                    args.ledger_fence = None
                    erase_bucket = "isolated-erasure"
                    s3.create_bucket(Bucket=erase_bucket)
                    s3.put_object(Bucket=erase_bucket, Key=prefix+"/old/part-00.jsonl.zst",
                                  Body=zstd.compress(b""))
                    with psycopg.connect(dsn, autocommit=True) as second, archive_fence(second):
                        with self.assertRaisesRegex(RuntimeError, "busy"):
                            erase.run(db, s3, erase_bucket)
                    with patch.object(erase, "sweep", side_effect=RuntimeError("storage unavailable")):
                        with self.assertRaisesRegex(RuntimeError, "storage unavailable"):
                            erase.run(db, s3, erase_bucket)
                    self.assertEqual(erase.status(db)["pending"], 1)
                    self.assertEqual(erase.run(db, s3, erase_bucket)["completed"], 1)
                    self.assertEqual(erase.status(db)["pending"], 0)
                    # Restore the pre-erasure fixtures for the separate freeze/replica tests.
                    db.execute("INSERT INTO agent_activity_events SELECT * FROM scratch s WHERE NOT EXISTS "
                               "(SELECT FROM agent_activity_events a WHERE a.id=s.id)")
                    # A physical standby exercises the actual replay fence and snapshot metadata.
                    db.execute("CREATE TABLE frozen AS TABLE agent_activity_events")
                    db.execute("CREATE TABLE frozen_clean AS SELECT * FROM frozen WHERE agent_id NOT IN "
                               "(SELECT agent_id FROM activity_erased_agents)")
                    lsn, = db.execute("SELECT pg_current_wal_flush_lsn()::text").fetchone()
                    standby = Path(tmp) / "standby"
                    subprocess.run(["pg_basebackup", "-d", dsn, "-D", standby, "-R", "-X", "stream"], check=True)
                    subprocess.run([pg/"pg_ctl", "-D", standby, "-o", f"-k {tmp} -p 55439 -c listen_addresses=''",
                                    "-l", Path(tmp)/"standby.log", "-w", "start"], check=True)
                    try:
                        with psycopg.connect(dsn + " port=55439", autocommit=True) as replica:
                            with self.assertRaisesRegex(ValueError, "nonzero"):
                                archive.run_range(args, replica, s3)
                            args.replay_lsn = lsn
                            with redirect_stdout(io.StringIO()) as output:
                                archive.run_range(args, replica, s3)
                            self.assertFalse(json.loads(output.getvalue())["deletionEvidenceEligible"])
                            proof = Path(tmp)/"freeze.json"
                            args.freeze_record = proof
                            record = dict(source=args.source, action="freeze", changeRecord="test-52", postCommitLsn=lsn)
                            proof.write_text(json.dumps(record))
                            with redirect_stdout(io.StringIO()) as output:
                                archive.run_range(args, replica, s3)
                            stale = json.loads(output.getvalue())
                            self.assertTrue(stale["evidence"]["freezeEvidencePresent"])
                            self.assertFalse(stale["deletionEvidenceEligible"])
                            args.mode, args.source = "export", "frozen"
                            with self.assertRaisesRegex(ValueError, "freeze record"):
                                archive.run_range(args, replica, s3)
                            record["source"] = args.source
                            proof.write_text(json.dumps(record))
                            with redirect_stdout(io.StringIO()) as output:
                                archive.run_range(args, replica, s3)
                            report = json.loads(output.getvalue())
                            self.assertTrue(report["deletionEvidenceEligible"])
                            self.assertTrue(report["evidence"]["actualReplayLsn"])
                            argv = ["archive.py", "verify", "--source", args.source, "--bucket", args.bucket,
                                    "--monday", args.monday, "--freeze-record", str(proof), "--replay-lsn", lsn]
                            replica_dsn = dsn + " port=55439"
                            with patch.dict(os.environ, {"DATABASE_URL": replica_dsn}), patch("sys.argv", argv):
                                os.environ.pop("ARCHIVE_FENCE_DATABASE_URL", None)
                                with archive_fence(db, exclusive=True), patch.object(
                                    psycopg, "connect", wraps=psycopg.connect
                                ) as connect, redirect_stdout(io.StringIO()) as output:
                                    archive.main()
                                    connect.assert_called_once_with(replica_dsn, autocommit=True)
                                    self.assertTrue(json.loads(output.getvalue())["deletionEvidenceEligible"])
                                    argv[1] = "export"
                                    argv.extend(["--commit", "a" * 40])
                                    with self.assertRaisesRegex(KeyError, "ARCHIVE_FENCE_DATABASE_URL"):
                                        archive.main()
                                    os.environ["ARCHIVE_FENCE_DATABASE_URL"] = dsn
                                    with self.assertRaisesRegex(RuntimeError, "busy"):
                                        archive.main()
                                # With the writer fence free, export must still reject a
                                # stale source, and publish from a clean, replayed source.
                                db.execute("CHECKPOINT")
                                target = db.execute("SELECT pg_current_wal_insert_lsn()").fetchone()[0]
                                deadline = time.monotonic() + 10
                                while not replica.execute("SELECT pg_last_wal_replay_lsn() >= %s::pg_lsn",
                                                          (target,)).fetchone()[0]:
                                    self.assertLess(time.monotonic(), deadline, "standby failed to replay checkpoint")
                                    time.sleep(0.05)
                                with self.assertRaisesRegex(RuntimeError, "source contains erased activity"):
                                    archive.main()
                                argv[3] = "frozen_clean"
                                proof.write_text(json.dumps({**record, "source": "frozen_clean"}))
                                with redirect_stdout(io.StringIO()) as output:
                                    archive.main()
                                self.assertTrue(json.loads(output.getvalue())["deletionEvidenceEligible"])
                            record["changeRecord"] = "different freeze"
                            proof.write_text(json.dumps(record))
                            with redirect_stdout(io.StringIO()) as output:
                                archive.run_range(args, replica, s3)
                            self.assertFalse(json.loads(output.getvalue())["deletionEvidenceEligible"])
                    finally:
                        subprocess.run([pg/"pg_ctl", "-D", standby, "-m", "immediate", "-w", "stop"], check=True)
                    args.mode, args.source = "verify", "agent_activity_events"
                    args.freeze_record = args.replay_lsn = None
                    bad_id, = db.execute("""INSERT INTO agent_activity_events SELECT gen_random_uuid(),agent_id,
                        activity,detail,%s::json,dedupe_key,created_at FROM agent_activity_events
                        WHERE created_at = '2026-11-30 UTC' RETURNING id""", ('"\\u0000"',)).fetchone()
                    with self.assertRaisesRegex(ValueError, str(bad_id)):
                        archive.run_range(args, db, s3)
                    db.execute("DELETE FROM agent_activity_events WHERE id=%s", (bad_id,))
                    db.execute("UPDATE agent_activity_events SET activity='error'")
                    with self.assertRaisesRegex(ValueError, "verification mismatch"):
                        archive.run_range(args, db, s3)
                    s3.delete_object(Bucket=args.bucket, Key=manifest["files"][0]["key"])
                    with self.assertRaises(archive.ClientError):
                        archive.run_range(args, db, s3)
            finally:
                subprocess.run([pg/"pg_ctl", "-D", cluster, "-m", "immediate", "-w", "stop"], check=True)
