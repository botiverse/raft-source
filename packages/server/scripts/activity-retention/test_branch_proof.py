"""Fixed record, isolated physical standby and in-process object storage only."""
from contextlib import redirect_stdout
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from moto import mock_aws
import boto3
import psycopg

import archive
import benchmark
import branch_proof as bp


class BranchTest(unittest.TestCase):
    def setUp(self):
        self.record = dict(source=bp.SOURCE, action="freeze", changeRecord="test-only", postCommitLsn="1/2")
        self.proof = dict(project="project", parent="parent", child="child", host="ep-test.test.neon.tech",
                          database="postgres", role="fixture", expectedParentLsn="01/0002",
                          changeRecord="test-only", tableOid=42)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/"branch.json"
        env = patch.dict(os.environ, ARCHIVE_BRANCH_RECORD=str(self.path))
        env.start()
        self.addCleanup(env.stop)

    def test_record_binding(self):
        for key, value in (("changeRecord", "other"), ("expectedParentLsn", "1/3"), ("tableOid", 0)):
            self.path.write_text(json.dumps({**self.proof, key: value}))
            with self.subTest(key=key), self.assertRaises(ValueError):
                bp.Branch("export", self.record)

    @mock_aws
    def test_formal_entrypoints(self):
        pg = Path(os.environ.get("PG_BINDIR") or subprocess.check_output(
            ["pg_config", "--bindir"], text=True).strip())
        with tempfile.TemporaryDirectory() as tmp:
            cluster = Path(tmp) / "db"
            subprocess.run([pg/"initdb", "-D", cluster, "-U", "fixture", "-A", "trust", "--no-locale", "-E", "UTF8"],
                           check=True, stdout=subprocess.DEVNULL)
            subprocess.run([pg/"pg_ctl", "-D", cluster, "-o", f"-k {tmp} -c listen_addresses=''",
                            "-l", Path(tmp)/"log", "-w", "start"], check=True, stdout=subprocess.DEVNULL)
            try:
                with ExitStack() as stack:
                    self.exercise(tmp, pg, stack)
            finally:
                subprocess.run([pg/"pg_ctl", "-D", cluster, "-w", "stop"], check=True, stdout=subprocess.DEVNULL)

    def exercise(self, tmp, pg, stack):
        dsn = f"host={tmp} dbname=postgres user=fixture"
        with psycopg.connect(dsn, autocommit=True) as db:
            db.execute("""CREATE TABLE agent_activity_events_archive(id uuid,agent_id uuid,activity text,
                        detail text, entries text, dedupe_key text, created_at timestamptz);
                        INSERT INTO agent_activity_events_archive VALUES
                        (gen_random_uuid(),gen_random_uuid(),'fixture',NULL,'[]',NULL,'2026-05-04');
                        CREATE TABLE activity_erased_agents(agent_id uuid,server_id uuid);
                        CREATE TABLE activity_erased_servers(server_id uuid)""")
            self.proof["tableOid"] = db.execute("SELECT 'agent_activity_events_archive'::regclass::oid").fetchone()[0]
            db.execute("CREATE ROLE ledger LOGIN")
            db.execute("GRANT SELECT ON activity_erased_agents, activity_erased_servers TO ledger")
            db.execute("CREATE ROLE fence LOGIN")
        self.path.write_text(json.dumps(self.proof))
        standby = Path(tmp)/"standby"
        subprocess.run(["pg_basebackup", "--checkpoint=fast", "-d", dsn, "-D", standby, "-X", "stream"], check=True)
        (standby/"standby.signal").touch()
        subprocess.run([pg/"pg_ctl", "-D", standby, "-o", f"-k {tmp} -p 55439 -c listen_addresses=''",
                        "-l", Path(tmp)/"standby.log", "-w", "start"], check=True)
        stack.callback(subprocess.run, [pg/"pg_ctl", "-D", standby, "-w", "stop"], check=True)
        branch = bp.Branch("benchmark")
        for port, setting in ((5432, "child"), (55439, "wrong"), (55439, None)):
            options = {"options": f"-cneon.branch_id={setting}"} if setting else {}
            with psycopg.connect(dsn, port=port, **options) as db, self.assertRaises((ValueError, psycopg.Error)):
                db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                branch.snapshot(db)
        record = Path(tmp)/"freeze.json"
        record.write_text(json.dumps(self.record))
        bucket = "branch-test-only"
        boto3.client("s3", region_name="us-east-1").create_bucket(Bucket=bucket)

        def invoke(mode):
            args = ["archive.py", mode, "--source", bp.SOURCE, "--bucket", bucket, "--commit", "a"*40,
                    "--all-weeks", "--fixed-neon-branch", "--freeze-record", str(record), "--replay-lsn", "1/2"]
            with patch.object(sys, "argv", args), redirect_stdout(io.StringIO()) as out:
                archive.main()
            return [json.loads(line) for line in out.getvalue().splitlines()]

        with patch.dict(os.environ, ARCHIVE_FENCE_DATABASE_URL=dsn+" user=fence",
                        ARCHIVE_LEDGER_DATABASE_URL=dsn+" user=ledger options=-cneon.branch_id=parent",
                        AWS_DEFAULT_REGION="us-east-1"), patch.object(bp.Branch, "connect",
                    side_effect=lambda: psycopg.connect(dsn, port=55439, options="-cneon.branch_id=child", autocommit=True)):
            with tempfile.TemporaryDirectory() as scratch:
                measured = benchmark.measure(Path(scratch), bp.Branch("benchmark"))
                self.assertTrue(measured["ok"])
                self.assertEqual(measured["databaseRows"], 1)
            export = invoke("export")
            self.assertFalse(any(row["deletionEvidenceEligible"] for row in export))
            del os.environ["ARCHIVE_FENCE_DATABASE_URL"]
            verified = invoke("verify")
            self.assertTrue(verified[-1]["wholeSourceVerified"])
            self.assertFalse(any(row["deletionEvidenceEligible"] for row in verified))
            self.assertEqual(verified[-1]["exportRunIds"], [export[-1]["runId"]])
            with psycopg.connect(dsn, autocommit=True) as db:
                db.execute("INSERT INTO activity_erased_agents SELECT agent_id,gen_random_uuid() FROM agent_activity_events_archive")
            with self.assertRaises(ValueError):
                invoke("verify")
