"""Daily activity erasure sweep. Invoke status separately for deadline monitoring."""
import argparse
import json
import os

import boto3
import psycopg
from psycopg import sql

from erase_cold import sweep
from erasure_fence import archive_fence


def status(db):
    pending, warning, overdue, unrecorded = db.execute("""
        SELECT count(*), count(*) FILTER (WHERE purged_at <= now()-interval '7 days'),
               count(*) FILTER (WHERE purged_at <= now()-interval '14 days'),
               (SELECT count(*) FROM servers s WHERE purged_at IS NOT NULL AND NOT EXISTS
                  (SELECT 1 FROM activity_erased_servers e WHERE e.server_id=s.id))
          FROM activity_erased_servers WHERE verified_at IS NULL
    """).fetchone()
    return dict(pending=pending, warning=warning, overdue=overdue, unrecorded=unrecorded)


def sources(db):
    names = {r[0] for r in db.execute("""
        SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND relkind IN ('r','p') AND NOT relispartition
          AND (relname IN ('agent_activity_events','agent_activity_events_archive','agent_activity_events_weekly')
            OR relname ~ '^aae_week_[0-9]{4}_w[0-9]{2}$' OR relname ~ '^agent_activity_events_old(_[0-9]+)?$')
    """)}
    required = {'agent_activity_events','agent_activity_events_archive','agent_activity_events_weekly'}
    if not required <= names:
        raise RuntimeError("required database source missing; reconcile inventory after rename/drop")
    return sorted(names)


def database_sweep(db, relations):
    removed = 0
    for name in relations:
        table = sql.Identifier("public", name)
        while True:
            with db.transaction():
                db.execute("SET LOCAL lock_timeout='2s'")
                db.execute("SET LOCAL statement_timeout='60s'")
                count = db.execute(sql.SQL("""
                    WITH batch AS (SELECT a.tableoid,a.ctid FROM {} a JOIN activity_erased_agents e
                         ON e.agent_id=a.agent_id LIMIT 2000 FOR UPDATE OF a)
                    DELETE FROM {} t USING batch b WHERE t.tableoid=b.tableoid AND t.ctid=b.ctid
                """).format(table, table)).rowcount
            removed += count
            if count == 0:
                break
    return removed


def run(db, s3, bucket):
    with archive_fence(db, exclusive=True):
        if status(db)["unrecorded"]:
            raise RuntimeError("purged server missing receipt")
        pending = [row[0] for row in db.execute(
            "SELECT server_id FROM activity_erased_servers WHERE verified_at IS NULL ORDER BY purged_at")]
        if not pending and not db.execute("SELECT EXISTS (SELECT FROM activity_erased_agents)").fetchone()[0]:
            return dict(completed=0)
        denied = {str(r[0]) for r in db.execute("SELECT agent_id FROM activity_erased_agents")}
        relations = sources(db)
        removed = database_sweep(db, relations)
        stats = sweep(s3, bucket, denied)
        with db.transaction():
            if sources(db) != relations:
                raise RuntimeError("database source inventory changed; retry")
            for name in relations:
                if db.execute(sql.SQL("""SELECT EXISTS (SELECT FROM {} a JOIN activity_erased_agents e
                                         ON e.agent_id=a.agent_id)""").format(sql.Identifier("public", name))).fetchone()[0]:
                    raise RuntimeError("database verification still finds erased rows")
            db.execute("UPDATE activity_erased_servers SET verified_at=now() WHERE server_id=ANY(%s::uuid[])",
                       (pending,))
        return dict(completed=len(pending), database_rows_removed=removed, **stats)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["status", "sweep"])
    parser.add_argument("--bucket")
    args = parser.parse_args()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as db:
        if args.mode == "sweep":
            if not args.bucket:
                parser.error("sweep requires --bucket")
            print(json.dumps(run(db, boto3.client("s3"), args.bucket)))
        report = status(db)
        print(json.dumps(report))
        raise SystemExit(2 if report["unrecorded"] or report["warning"] else 0)
