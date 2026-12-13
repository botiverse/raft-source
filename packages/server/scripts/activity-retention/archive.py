"""Export or verify UTC ISO weeks. DATABASE_URL is a direct read-only connection."""
import sys

if __name__ == "__main__" and sys.argv[1:2] == ["benchmark"]:
    from benchmark import main
    sys.exit(main(sys.argv[2:]))

if __name__ == "__main__" and sys.argv[1:2] == ["connect-diagnostic"]:
    from connect_diagnostic import main
    sys.exit(main(sys.argv[2:]))

import argparse
from collections import OrderedDict
from itertools import groupby
from compression import zstd
from contextlib import ExitStack, closing, contextmanager
from datetime import UTC, date, datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

import branch_proof
from erasure_fence import archive_fence

import boto3
from botocore.exceptions import ClientError
import psycopg
from psycopg import sql

SHARDS = 64
SHARD_RULE = "uint64be(sha256(lowercase agent_id UTF-8)[0:8]) modulo 64"
ROW_RULE = "UTF-8 PostgreSQL row_to_json of ordered id,agent_id,activity,detail,entries::jsonb,dedupe_key,created_at UTC ISO microseconds; sum unsigned SHA256 integers (no modulus), excluding LF"
COLUMNS = {"id", "agent_id", "activity", "detail", "entries", "dedupe_key", "created_at"}
ROWS = """SELECT row_to_json(r)::text AS line, src.agent_id, src.created_at, src.id,
    date_trunc('week', src.created_at AT TIME ZONE 'UTC')::date AS monday,
    r.created_at AS stamp
    FROM {} src CROSS JOIN LATERAL (
        SELECT src.id, src.agent_id, src.activity, src.detail, src.entries::jsonb AS entries, src.dedupe_key,
               to_char(src.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    ) r {}"""
# SQL uses exact numeric arithmetic. Each signed int64 is converted back to uint64.
LANES = ", ".join(
    f"coalesce(sum((('x'||substr(h,{1+16*i},16))::bit(64)::bigint::numeric + 18446744073709551616) %% 18446744073709551616),0)"
    for i in range(4)
)


def shard(agent):
    return int.from_bytes(hashlib.sha256(agent.lower().encode()).digest()[:8], "big") % SHARDS


def stats_query(rows):
    return sql.SQL("""SELECT monday, count(*), min(stamp), max(stamp), """ + LANES +
                    """ FROM (SELECT monday, stamp, encode(sha256(convert_to(line,'UTF8')),'hex') h
                        FROM ({}) r OFFSET 0) hashes GROUP BY monday""").format(rows)


def sql_stats(db, query, params):
    weeks = {}
    for monday, count, first, last, *lanes in db.execute(query, params):
        checksum = sum(int(n) << (64*(3-i)) for i, n in enumerate(lanes))
        weeks[monday] = dict(count=count, minimum=first, maximum=last, checksum=str(checksum))
    return weeks


def objects(directory, records):
    paths = [directory / f"part-{i:02}.jsonl.zst" for i in range(SHARDS)]
    with ExitStack() as stack:
        writers = [stack.enter_context(zstd.open(path, "wb")) for path in paths]
        for _, line, agent in records:
            writers[shard(str(agent))].write(line.encode() + b"\n")
    for path in paths:
        if path.stat().st_size == 0:
            path.write_bytes(zstd.compress(b""))
    return paths


def publish(s3, bucket, key, body):
    try:
        s3.put_object(Bucket=bucket, Key=key, Body=body, IfNoneMatch="*")
        return True
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        return False


def manifest_at(s3, bucket, prefix):
    try:
        response = s3.get_object(Bucket=bucket, Key=prefix + "/manifest.json")
    except ClientError as error:
        if error.response["Error"]["Code"] in ("NoSuchKey", "404"):
            return None
        raise
    with closing(response["Body"]) as body:
        return json.load(body)


def verify(s3, bucket, prefix, manifest, directory, bounds):
    files = manifest["files"]
    if len(files) != SHARDS or manifest["shardCount"] != SHARDS or manifest["shardRule"] != SHARD_RULE or manifest["rowRule"] != ROW_RULE:
        raise ValueError("unexpected archive format")
    count = checksum = 0
    first = last = None
    for i, item in enumerate(files):
        name = f"part-{i:02}.jsonl.zst"
        key = f"{prefix}/{item['sha256']}/{name}"
        if item["key"] != key or not re.fullmatch("[0-9a-f]{64}", item["sha256"]):
            raise ValueError(f"invalid manifest key for {name}")
        path = directory / "verify.zst"
        with path.open("wb") as target:
            s3.download_fileobj(bucket, key, target)
        with path.open("rb") as part:
            digest = hashlib.file_digest(part, "sha256").hexdigest()
        if path.stat().st_size != item["size"] or digest != item["sha256"]:
            raise ValueError(f"compressed size/hash mismatch for {key}")
        with zstd.open(path, "rb") as part:
            for line in part:
                record = json.loads(line)
                stamp = record["created_at"]
                if (set(record) != COLUMNS or shard(record["agent_id"]) != i or not line.endswith(b"\n")
                        or not bounds[0] <= datetime.fromisoformat(stamp) < bounds[1]):
                    raise ValueError(f"invalid row in {key}")
                first = min(first or stamp, stamp)
                last = max(last or stamp, stamp)
                count += 1
                checksum += int.from_bytes(hashlib.sha256(line[:-1]).digest(), "big")
    return dict(count=count, minimum=first, maximum=last, checksum=str(checksum))


def freeze_record(path, source, lsn):
    if path is None:
        return None
    with Path(path).open() as proof:
        record = json.load(proof)
    if (not isinstance(record, dict) or record.get("source") != source
            or record.get("action") not in ("freeze", "detach")
            or not isinstance(record.get("changeRecord"), str) or not record["changeRecord"].strip()
            or record.get("postCommitLsn") != lsn or not lsn
            or not re.fullmatch(r"[0-9A-Fa-f]{1,8}/[0-9A-Fa-f]{1,8}", lsn)
            or int(lsn.replace("/", ""), 16) == 0):
        raise ValueError("freeze record must identify the source, committed freeze/detach, change record and matching nonzero LSN")
    return {key: record[key] for key in ("source", "action", "changeRecord", "postCommitLsn")}


def snapshot_evidence(args, db, fence, record):
    recovery, actual, stamp = db.execute("""
        SELECT pg_is_in_recovery(), pg_last_wal_replay_lsn()::text, statement_timestamp()
    """).fetchone()
    return dict(inRecovery=recovery, requiredReplayLsn=args.replay_lsn, actualReplayLsn=actual,
                snapshotAt=stamp.isoformat(), freezeRecord=record,
                freezeEvidencePresent=bool(fence and recovery and actual and record))


@contextmanager
def snapshot(args, db):
    # Confirm the recorded post-commit fence *before* opening the data snapshot.
    branch = getattr(args, "branch", None)
    if branch:
        with db.transaction():
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            db.execute("SET LOCAL timezone='UTC'")
            stamp = branch.snapshot(db)
            args.snapshot_ledger = branch_proof.ledger(db)
            branch_proof.require(args.snapshot_ledger == branch_proof.current_ledger(args.ledger_db, branch.proof))
            yield dict(branchProof=branch.proof, inRecovery=True, transactionReadOnly=True, isolation="repeatable read", runId=branch.run_id, snapshotAt=stamp,
                       requiredReplayLsn=args.replay_lsn, freezeRecord=branch.record, freezeEvidencePresent=True)
        return
    record = freeze_record(args.freeze_record, args.source, args.replay_lsn)
    recovery, fence = db.execute("""
        SELECT pg_is_in_recovery(), %s::pg_lsn > '0/0' AND pg_last_wal_replay_lsn() >= %s::pg_lsn
    """, (args.replay_lsn, args.replay_lsn)).fetchone()
    if recovery and not fence:
        raise ValueError("replica requires a replayed nonzero post-freeze --replay-lsn")
    if getattr(args, "ledger_fence", None) and not db.execute(
            "SELECT NOT pg_is_in_recovery() OR pg_last_wal_replay_lsn() >= %s::pg_lsn",
            (args.ledger_fence,)).fetchone()[0]:
        raise RuntimeError("replica has not replayed erasure ledger; retry")
    with db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        db.execute("SET LOCAL timezone='UTC'")
        yield snapshot_evidence(args, db, recovery and fence, record)


def eligible(current, manifest):
    original = manifest.get("evidence")
    return bool(original and original.get("branchProof") == current.get("branchProof") and current["freezeEvidencePresent"]
                and original.get("freezeEvidencePresent") is True
                and (manifest.get("rewrites") == [] if current.get("branchProof") else
                     manifest.get("deletionEvidenceEligible") is True)
                and all(original.get(k) == current[k] for k in ("freezeRecord", "requiredReplayLsn")))


def finish_week(args, s3, start, expected, records, evidence):
    bounds = (start, start + timedelta(days=7))
    week = start.strftime("%G-W%V")
    prefix = f"agent_activity_events/v1/week={week}/source={args.source}"
    manifest = manifest_at(s3, args.bucket, prefix)
    if manifest is None and args.mode == "verify":
        raise ValueError("manifest missing")
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        if manifest is None:
            paths = objects(directory, records)
            files = []
            for path in paths:
                with path.open("rb") as part:
                    digest = hashlib.file_digest(part, "sha256").hexdigest()
                    key = f"{prefix}/{digest}/{path.name}"
                    part.seek(0)
                    publish(s3, args.bucket, key, part)
                files.append(dict(key=key, size=path.stat().st_size, sha256=digest))
                path.unlink()
            manifest = dict(source=args.source, week=week, files=files, stats=expected, rowRule=ROW_RULE,
                            shardCount=SHARDS, shardRule=SHARD_RULE, commit=args.commit,
                            evidence=evidence, deletionEvidenceEligible=evidence["freezeEvidencePresent"] and "branchProof" not in evidence,
                            exportedAt=datetime.now(UTC).isoformat(), rewrites=[])
            new = True
        else:
            new = False
        if manifest["source"] != args.source or manifest["week"] != week:
            raise ValueError("unexpected source or week")
        actual = verify(s3, args.bucket, prefix, manifest, directory, bounds)
        match = actual == expected == manifest["stats"]
        report = dict(source=args.source, week=week, database=expected, objects=actual, match=match,
                      evidence=evidence, manifestEvidence=manifest.get("evidence"), deletionEvidenceEligible=False)
        if not match:
            print(json.dumps(report))
            raise ValueError("verification mismatch")
        if new and not publish(s3, args.bucket, prefix + "/manifest.json", json.dumps(manifest).encode()):
            raise RuntimeError("another publisher won; rerun verify against its manifest")
        if manifest_at(s3, args.bucket, prefix) != manifest:
            raise RuntimeError("manifest changed during verification; rerun against the new revision")
        verified = eligible(evidence, manifest)
        if "branchProof" in evidence and not verified:
            raise ValueError("manifest is bound to another freeze or source")
        if "branchProof" in evidence and args.mode == "verify":
            run_id = manifest["evidence"]["runId"]
            branch_proof.require(re.fullmatch(r"[a-f0-9]{64}", run_id))
            args.branch.exports.add(run_id)
        report["deletionEvidenceEligible"] = verified and "branchProof" not in evidence
        print(json.dumps(report))
        return actual["count"], verified


def require_unsorted_plan(db, query, params):
    plan = db.execute(sql.SQL("EXPLAIN (FORMAT JSON) {}").format(query), params).fetchone()[0]
    nodes = [plan[0]["Plan"]]
    while nodes:
        node = nodes.pop()
        if "Sort" in node["Node Type"]:
            raise ValueError("whole-source plan requires a sort; inspect EXPLAIN before retrying")
        nodes.extend(node.get("Plans", []))


def spool_weeks(db, query, directory):
    # Reopening in append mode creates another independently decodable zstd frame.
    writers = OrderedDict()
    try:
        with db.cursor(name="export_source") as cursor:
            cursor.execute(query)
            for day, line, agent in cursor:
                writer = writers.pop(day, None)
                if writer is None:
                    if len(writers) == 32:
                        writers.popitem(last=False)[1].close()
                    writer = zstd.open(directory / day.isoformat(), "ab")
                writers[day] = writer
                writer.write(str(agent).encode() + b" " + line.encode() + b"\n")
    finally:
        for writer in writers.values():
            writer.close()


def spool_records(path):
    if path.exists():
        with zstd.open(path, "rb") as stream:
            for record in stream:
                agent, line = record[:-1].split(b" ", 1)
                yield None, line.decode(), agent.decode()


def run_range(args, db, s3):
    table = sql.Identifier("public", args.source)
    condition = sql.SQL("")
    params = ()
    if not args.all_weeks:
        start = date.fromisoformat(args.monday)
        stop = date.fromisoformat(args.through) if args.through else start
        if start.weekday() or stop.weekday() or stop < start:
            raise ValueError("range must be inclusive UTC Mondays in chronological order")
        condition = sql.SQL("WHERE src.created_at >= %s AND src.created_at < %s")
        params = (start, stop + timedelta(days=7))
    rows = sql.SQL(ROWS).format(table, condition)
    with ExitStack() as scratch:
        with snapshot(args, db) as evidence:
            if getattr(args, "ledger_fence", None) or getattr(args, "branch", None):
                # The freeze proof covers the complete source. Wait for database
                # cleanup rather than issuing deletion evidence for a filtered set.
                dirty = sql.SQL("""SELECT EXISTS (SELECT FROM {} src JOIN public.activity_erased_agents e
                                  ON e.agent_id=src.agent_id {})""").format(table, condition)
                if db.execute(dirty, params).fetchone()[0]:
                    raise RuntimeError("source contains erased activity; wait for database cleanup")
            if set(c.name for c in db.execute(sql.SQL("SELECT * FROM {} LIMIT 0").format(table)).description) != COLUMNS:
                raise ValueError("source columns differ from archive format")
            try:
                with db.transaction():
                    aggregate = stats_query(rows)
                    if args.all_weeks:
                        db.execute("SET LOCAL enable_sort = off")
                        require_unsorted_plan(db, aggregate, params)
                    weeks = sql_stats(db, aggregate, params)
            except psycopg.DataError:
                # Diagnose only on failure, at the same snapshot, without logging customer JSON.
                invalid = db.execute(sql.SQL("""SELECT id FROM (SELECT id, entries FROM {} src {}) src
                    WHERE NOT pg_input_is_valid(entries::text, 'jsonb') LIMIT 1""").format(table, condition), params).fetchone()
                if invalid:
                    raise ValueError(f"entries cannot be normalized for id={invalid[0]}") from None
                raise
            if args.all_weeks and args.mode == "export" and weeks:
                directory = Path(scratch.enter_context(tempfile.TemporaryDirectory()))
                scan = sql.SQL("SELECT monday,line,agent_id FROM ({}) src").format(rows)
                require_unsorted_plan(db, scan, ())
                spool_weeks(db, scan, directory)
            if not args.all_weeks:
                with db.cursor(name="export_source") as cursor:
                    groups = iter(())
                    if args.mode == "export":
                        cursor.execute(sql.SQL("SELECT monday,line,agent_id FROM ({}) src ORDER BY monday,agent_id,created_at,id").format(rows), params)
                        groups = groupby(cursor, key=lambda row: row[0])
                    group = next(groups, None)
                    while start <= stop:
                        records = group[1] if group and group[0] == start else ()
                        process_day(args, s3, start, weeks, records, evidence)
                        if group and group[0] == start:
                            group = next(groups, None)
                        start += timedelta(days=7)
                return

        total = 0
        all_eligible = bool(weeks)
        if weeks:
            day = min(weeks)
            while day <= max(weeks):
                if args.mode == "export":
                    path = directory / day.isoformat()
                    with closing(spool_records(path)) as records:
                        count, approved = process_day(args, s3, day, weeks, records, evidence)
                    path.unlink(missing_ok=True)
                else:
                    count, approved = process_day(args, s3, day, weeks, (), evidence)
                total += count
                all_eligible = all_eligible and approved
                day += timedelta(days=7)
        database = sum(w["count"] for w in weeks.values())
        if database != total:
            raise ValueError("whole-source count mismatch")
        if getattr(args, "branch", None):
            args.whole_verified = all_eligible
            all_eligible = False
        print(json.dumps(dict(source=args.source, weeks=len(weeks), database=database, weeklyTotal=total,
                              match=True, evidence=evidence, deletionEvidenceEligible=all_eligible)))


def process_day(args, s3, day, weeks, records, evidence):
    stats = weeks.get(day, dict(count=0, minimum=None, maximum=None, checksum="0"))
    return finish_week(args, s3, datetime.combine(day, datetime.min.time(), UTC), stats, records, evidence)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["export", "verify"])
    scope = parser.add_mutually_exclusive_group(required=True)
    scope.add_argument("--monday")
    scope.add_argument("--all-weeks", action="store_true", help="all weeks of a frozen source, plus whole-source count")
    parser.add_argument("--through", help="last inclusive Monday of a range")
    for option in ("source", "bucket"):
        parser.add_argument("--" + option, required=True)
    parser.add_argument("--commit")
    parser.add_argument("--replay-lsn", help="primary WAL position obtained after freeze or detach")
    parser.add_argument("--freeze-record", metavar="FILE", help="operator-attested freeze/detach JSON record for this source and post-commit LSN")
    parser.add_argument("--fixed-neon-branch", action="store_true")
    args = parser.parse_args()
    if args.through and args.all_weeks:
        parser.error("--through requires --monday")
    if args.mode == "export" and not re.fullmatch(r"[a-f0-9]{40}", args.commit or ""):
        parser.error("export requires --commit <40-character git SHA>")
    with ExitStack() as stack:
        branch = None
        if args.fixed_neon_branch:
            if args.source != branch_proof.SOURCE or not args.freeze_record:
                parser.error("fixed branch requires archive source and freeze record")
            branch = branch_proof.Branch(args.mode, freeze_record(args.freeze_record, args.source, args.replay_lsn))
            args.branch = branch
        if branch:
            args.ledger_db = stack.enter_context(psycopg.connect(os.environ["ARCHIVE_LEDGER_DATABASE_URL"], autocommit=True))
        if args.mode == "export":
            primary = stack.enter_context(psycopg.connect(os.environ["ARCHIVE_FENCE_DATABASE_URL"], autocommit=True))
            stack.enter_context(archive_fence(primary))
            args.ledger_fence = primary.execute("SELECT pg_current_wal_insert_lsn()::text").fetchone()[0]
        with (branch.connect() if branch else psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)) as connection:
            run_range(args, connection, boto3.client("s3"))
            if branch:
                branch_proof.require(args.snapshot_ledger == branch_proof.current_ledger(args.ledger_db, branch.proof))
                print(json.dumps(dict(mode=args.mode, branchProof=branch.proof, runId=branch.run_id, exportRunIds=sorted(branch.exports),
                                      freezeRecord=branch.record, cleanupAttestationRequired=True,
                                      deletionEvidenceEligible=False, independentControlPlaneReviewRequired=True,
                                      wholeSourceVerified=args.mode == "verify" and
                                      getattr(args, "whole_verified", False))))


if __name__ == "__main__":
    main()
