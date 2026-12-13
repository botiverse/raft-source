"""One throttled hot-week copy pass. Each page commits independently."""
import argparse
from datetime import UTC, date, datetime, timedelta
import os
import time

import psycopg

from erasure_fence import archive_fence


def copy(db, monday, limit, pause):
    if monday.weekday() != 0 or not 1 <= limit <= 10000 or pause < 0:
        raise ValueError("expected Monday, page size 1..10000, and nonnegative delay")
    start = datetime.combine(monday, datetime.min.time(), UTC)
    stop = start + timedelta(days=7)
    agent = None
    while True:
        # Loose index scan includes orphaned agents missing from the agents table.
        where = "WHERE agent_id > %s" if agent else ""
        with db.transaction():
            result = db.execute("SELECT agent_id FROM public.agent_activity_events " + where +
                                " ORDER BY agent_id LIMIT 1", (agent,) if agent else ()).fetchone()
        if not result:
            return
        agent = result[0]
        after = None
        while True:
            cursor = "AND (created_at,id) > (%s,%s)" if after else ""
            with db.transaction():
                db.execute("SET LOCAL lock_timeout='2s'")
                page = db.execute("""
                    WITH page AS MATERIALIZED (
                      SELECT id,agent_id,activity,detail,entries,dedupe_key,created_at
                      FROM public.agent_activity_events
                      WHERE agent_id=%s AND created_at >= %s AND created_at < %s """ + cursor + """
                      ORDER BY created_at,id LIMIT %s
                    ), inserted AS (
                      INSERT INTO public.agent_activity_events_weekly
                          (id,agent_id,activity,detail,entries,dedupe_key,created_at)
                      SELECT * FROM page ON CONFLICT (id,created_at) DO NOTHING
                    )
                    SELECT created_at,id FROM page ORDER BY created_at DESC,id DESC LIMIT 1
                """, (agent,start,stop,*(after or ()),limit)).fetchone()
            if not page:
                break
            after = page
            time.sleep(pause)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--monday", required=True, type=date.fromisoformat)
    parser.add_argument("--limit", type=int, default=1000)
    parser.add_argument("--pause", type=float, default=0.25)
    args = parser.parse_args()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as db:
        with archive_fence(db):
            if db.execute("""SELECT EXISTS (SELECT FROM agent_activity_events a
                          JOIN activity_erased_agents e ON e.agent_id=a.agent_id)""").fetchone()[0]:
                raise RuntimeError("source contains erased activity; wait for database cleanup")
            copy(db, args.monday, args.limit, args.pause)
