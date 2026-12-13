from compression import zstd
from datetime import UTC, datetime, timedelta
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import boto3
from moto import mock_aws
import archive
import erase_cold


class ErasureTest(unittest.TestCase):
    @mock_aws
    def test_versioned_orphans_and_retry(self):
        client = boto3.client("s3", region_name="us-east-1")
        bucket = "archive-test"
        client.create_bucket(Bucket=bucket)
        client.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
        week = "2026-W49"
        prefix = f"agent_activity_events/v1/week={week}/source=frozen"
        start = datetime(2026, 11, 30, tzinfo=UTC)
        rows = [dict(id=str(n), agent_id=agent, entries=[], detail="", activity="test",
                     dedupe_key=None, created_at=start.isoformat()) for n, agent in enumerate(["erase", "keep"])]
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            parts = archive.objects(directory, [(None, json.dumps(r), r["agent_id"]) for r in rows])
            files = []
            for part in parts:
                data = part.read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                key = f"{prefix}/{digest}/{part.name}"
                client.put_object(Bucket=bucket, Key=key, Body=data)
                files.append(dict(key=key, sha256=digest, size=len(data)))
            manifest = dict(source="frozen", week=week, files=files, rewrites=[], shardCount=64,
                            rowRule=archive.ROW_RULE, shardRule=archive.SHARD_RULE)
            manifest["stats"] = archive.verify(client, bucket, prefix, manifest, directory, (start,start+timedelta(days=7)))
            client.put_object(Bucket=bucket, Key=prefix+"/manifest.json", Body=json.dumps(manifest).encode())
            orphan = f"agent_activity_events/v1/week={week}/old/part-01.jsonl.zst"
            client.put_object(Bucket=bucket, Key=orphan, Body=zstd.compress(json.dumps(rows[0]).encode()+b"\n"))
            client.put_object(Bucket=bucket, Key=orphan, Body=zstd.compress(b""))
            # Interleave the real conditional rewrite after the verifier has read
            # every old shard and before it rechecks the published manifest.
            original_verify = archive.verify

            def rewrite_after_read(*args):
                stats = original_verify(*args)
                with patch.object(archive, "verify", original_verify):
                    erase_cold.rewrite_manifest(client, bucket, prefix, {"erase"})
                return stats

            args = SimpleNamespace(mode="verify", source="frozen", bucket=bucket)
            with patch.object(archive, "verify", side_effect=rewrite_after_read):
                with self.assertRaisesRegex(RuntimeError, "manifest changed during verification"):
                    archive.finish_week(args, client, start, manifest["stats"], (), {})
            with patch.object(client, "delete_object", side_effect=RuntimeError("interrupted")):
                with self.assertRaisesRegex(RuntimeError, "interrupted"):
                    erase_cold.sweep(client, bucket, {"erase"})
            result = erase_cold.sweep(client, bucket, {"erase"})
            self.assertEqual(result["versions_removed"], 2)
            result = erase_cold.sweep(client, bucket, {"erase"})
            self.assertEqual(result["versions_removed"], 0)
            current = archive.manifest_at(client, bucket, prefix)
            self.assertEqual(current["stats"]["count"], 1)
            self.assertEqual(len(current["rewrites"]), 1)
