"""Rewrite one committed v1 generation while the caller owns the archive writer fence."""
from compression import zstd
from contextlib import closing
from datetime import UTC, datetime, timedelta
import hashlib
import json
import re
from pathlib import Path
import tempfile

import archive


def rewrite_manifest(s3, bucket, prefix, denied):
    key = prefix + "/manifest.json"
    response = s3.get_object(Bucket=bucket, Key=key)
    with closing(response["Body"]) as body:
        original = json.load(body)
    week, source = original["week"], original["source"]
    week_root = f"agent_activity_events/v1/week={week}"
    source_directory = prefix.rsplit("/", 1)[-1]
    if (prefix != week_root and not prefix.startswith(week_root + "/")) or (
            source_directory.startswith("source=") and source_directory != f"source={source}"):
        raise ValueError("manifest identity mismatch")
    start = datetime.strptime(week + "-1", "%G-W%V-%u").replace(tzinfo=UTC)
    bounds = start, start + timedelta(days=7)
    affected = {archive.shard(agent) for agent in denied}
    candidate = dict(original, files=list(original["files"]))
    removed = removed_checksum = 0
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        before = archive.verify(s3, bucket, prefix, original, directory, bounds)
        if before != original["stats"]:
            raise ValueError("original manifest statistics mismatch")
        for index in sorted(affected):
            item = original["files"][index]
            old = directory / "old.zst"
            new = directory / "new.zst"
            with old.open("wb") as target:
                s3.download_fileobj(bucket, item["key"], target)
            with old.open("rb") as part:
                if hashlib.file_digest(part, "sha256").hexdigest() != item["sha256"]:
                    raise ValueError("input changed during rewrite")
            dropped = 0
            with zstd.open(old, "rb") as src, zstd.open(new, "wb") as dst:
                for line in src:
                    if json.loads(line)["agent_id"].lower() in denied:
                        dropped += 1
                        removed_checksum += int.from_bytes(hashlib.sha256(line[:-1]).digest(), "big")
                    else:
                        dst.write(line)
            if dropped:
                if new.stat().st_size == 0:
                    new.write_bytes(zstd.compress(b""))
                removed += dropped
                with new.open("rb") as part:
                    digest = hashlib.file_digest(part, "sha256").hexdigest()
                    part.seek(0)
                    name = f"{prefix}/{digest}/part-{index:02}.jsonl.zst"
                    archive.publish(s3, bucket, name, part)
                candidate["files"][index] = dict(key=name, size=new.stat().st_size, sha256=digest)
        if removed:
            after = archive.verify(s3, bucket, prefix, candidate, directory, bounds)
            if (after["count"] + removed != before["count"] or
                    int(after["checksum"]) + removed_checksum != int(before["checksum"])):
                raise ValueError("rewritten generation does not reconcile")
            candidate.update(stats=after, deletionEvidenceEligible=False,
                             rewrites=[*original["rewrites"], dict(at=datetime.now(UTC).isoformat(),
                                                                  removed=removed, before=before, after=after,
                                                                  superseded=[a["key"] for a,b in
                                                                              zip(original["files"], candidate["files"])
                                                                              if a != b])])
            s3.put_object(Bucket=bucket, Key=key, IfMatch=response["ETag"],
                          Body=json.dumps(candidate).encode())
        if archive.manifest_at(s3, bucket, prefix) != candidate:
            raise RuntimeError("manifest changed; retry under writer fence")
    return candidate, removed


def inventory(s3, bucket):
    # ListObjectVersions also enumerates null versions in a never-versioned bucket.
    versioned = bool(s3.get_bucket_versioning(Bucket=bucket).get("Status"))
    rows = []
    for page in s3.get_paginator("list_object_versions").paginate(
            Bucket=bucket, Prefix="agent_activity_events/v1/week="):
        for version in page.get("Versions", []):
            version["version_args"] = {"VersionId": version["VersionId"]} if versioned else {}
            rows.append(version)
    return rows


def contains_erased(s3, bucket, item, denied):
    with tempfile.TemporaryFile() as spool:
        s3.download_fileobj(bucket, item["Key"], spool, ExtraArgs=item["version_args"])
        spool.seek(0)
        with zstd.open(spool, "rb") as stream:
            return any(json.loads(line)["agent_id"].lower() in denied for line in stream)


def sweep(s3, bucket, denied):
    versions = inventory(s3, bucket)
    manifests = sorted(v["Key"] for v in versions if v["IsLatest"] and v["Key"].endswith("/manifest.json"))
    active = set()
    removed_rows = 0
    for key in manifests:
        manifest, removed = rewrite_manifest(s3, bucket, key.removesuffix("/manifest.json"), denied)
        active.update(item["key"] for item in manifest["files"])
        removed_rows += removed
    removed_versions = 0
    # Delete by version, oldest first. Current manifests are authoritative. An
    # interrupted scan restarts from inventory and the winning manifest.
    for item in sorted(inventory(s3, bucket), key=lambda v: v["IsLatest"]):
        key = item["Key"]
        if key.endswith("/manifest.json") or (item["IsLatest"] and key in active):
            continue
        if not re.search(r"/part-[0-9]{2}\.jsonl\.zst$", key):
            raise ValueError("unrecognized object under weekly archive prefix")
        if contains_erased(s3, bucket, item, denied):
            s3.delete_object(Bucket=bucket, Key=key, **item["version_args"])
            removed_versions += 1
    # A fresh paginated inventory proves each exact deleted version is gone,
    # including a prior version which became latest after deletion.
    for item in inventory(s3, bucket):
        if not item["Key"].endswith("/manifest.json") and contains_erased(s3, bucket, item, denied):
            raise RuntimeError("cold verification still finds erased rows")
    return dict(manifests=len(manifests), rows_removed=removed_rows, versions_removed=removed_versions)
