"""One fixed UTC week on a standby, with compressed task-local scratch only."""
from contextlib import contextmanager
from enum import IntEnum
import json
import os
import signal
from pathlib import Path
import tempfile
from time import monotonic_ns


class Exit(IntEnum):
    UNKNOWN = 1
    BOOTSTRAP = 40
    CONNECT = 41
    VALIDATION = 42
    QUERY = 43


class BenchmarkFailure(Exception):
    def __init__(self, code):
        self.code = code


@contextmanager
def classify(code, errors):
    try:
        yield
    except InterruptedError:
        raise
    except errors:
        raise BenchmarkFailure(code) from None


def ms(start):
    return (monotonic_ns() - start) // 1_000_000


def measure(directory, branch=None):
    from compression import zstd
    from datetime import date
    import hashlib
    import psycopg
    from psycopg import sql
    from archive import COLUMNS, ROWS, objects, sql_stats, stats_query

    table = sql.Identifier("public", "agent_activity_events_archive")
    rows = sql.SQL(ROWS).format(table, sql.SQL("WHERE src.created_at >= %s AND src.created_at < %s"))
    week = date(2026, 5, 4)
    bounds = (week, date(2026, 5, 11))
    start = monotonic_ns()
    with classify(Exit.CONNECT, (KeyError, ValueError, psycopg.Error)):
        connection = branch.connect() if branch else psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)
    with connection as db, classify(Exit.QUERY, psycopg.Error), db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        db.execute("SET LOCAL timezone='UTC'")
        if branch:
            with classify(Exit.VALIDATION, ValueError):
                snapshot_at = branch.snapshot(db)
        elif not db.execute("SELECT pg_is_in_recovery()").fetchone()[0]:
            raise BenchmarkFailure(Exit.VALIDATION)
        if {c.name for c in db.execute(sql.SQL("SELECT * FROM {} LIMIT 0").format(table)).description} != COLUMNS:
            raise BenchmarkFailure(Exit.VALIDATION)
        aggregate = monotonic_ns()
        expected = sql_stats(db, stats_query(rows), bounds).get(week, {"count": 0, "checksum": "0"})
        aggregate_ms = ms(aggregate)
        scan = monotonic_ns()
        with db.cursor(name="benchmark_source") as cursor:
            cursor.execute(sql.SQL("SELECT monday,line,agent_id FROM ({}) r").format(rows), bounds)
            paths = objects(directory, cursor)
        scan_ms = ms(scan)
    db_ms = ms(start)

    count = raw = checksum = 0
    for path in paths:
        with zstd.open(path, "rb") as stream:
            for line in stream:
                if not line.endswith(b"\n"):
                    raise BenchmarkFailure(Exit.VALIDATION)
                raw += len(line)
                count += 1
                checksum += int.from_bytes(hashlib.sha256(line[:-1]).digest(), "big")
    sizes = [path.stat() for path in paths]
    return dict(**({"snapshotAt": snapshot_at, "branchProof": branch.proof, "inRecovery": True} if branch else {}), ok=count == expected["count"] and str(checksum) == expected["checksum"],
                databaseRows=expected["count"], scratchRows=count, uncompressedBytes=raw,
                compressedBytes=sum(s.st_size for s in sizes),
                scratchPeakAllocatedBytes=sum(s.st_blocks for s in sizes + [directory.stat()]) * 512,
                aggregateMs=aggregate_ms, scanAndCompressMs=scan_ms, databaseWallMs=db_ms)


def main(args):
    # libpq, warnings, and cleanup callbacks can emit diagnostics independently of exceptions.
    # Retain a private output descriptor for the single allowlisted report.
    output = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    def terminate(signum, frame):
        raise InterruptedError()

    signal.signal(signal.SIGTERM, terminate)
    result = {"ok": False}
    code = Exit.UNKNOWN
    try:
        branch = None
        if "--fixed-neon-branch" in args:
            from branch_proof import Branch
            args = args.copy()
            args.remove("--fixed-neon-branch")
            with classify(Exit.BOOTSTRAP, (KeyError, ValueError, OSError)):
                branch = Branch("benchmark")
        if args == ["--monday", "2026-05-04"]:
            with tempfile.TemporaryDirectory() as tmp:
                measured = measure(Path(tmp), branch)
            if measured["ok"]:
                result = measured
                code = 0
            else:
                code = Exit.VALIDATION
        else:
            code = Exit.BOOTSTRAP
    except BenchmarkFailure as failure:
        code = failure.code
    except Exception:
        pass
    with os.fdopen(output, "w") as stream:
        print(json.dumps(result), file=stream)
    return code
