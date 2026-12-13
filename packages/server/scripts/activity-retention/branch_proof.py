"""Bind archive snapshots to fixed expectations from the controlled branch record."""
import hashlib
import json
import os
import re
import secrets
from pathlib import Path

import psycopg
from psycopg.conninfo import conninfo_to_dict

SOURCE = "agent_activity_events_archive"


def require(condition):
    if not condition:
        raise ValueError("fixed branch evidence missing or inconsistent")


def position(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-fA-F0-9]{1,8}/[a-fA-F0-9]{1,8}", value))
    high, low = value.split("/")
    result = int(high, 16) << 32 | int(low, 16)
    require(result > 0)
    return result


class Branch:
    def __init__(self, mode, record=None):
        self.record = record
        self.run_id = secrets.token_hex(32)
        self.exports = set()
        with Path(os.environ["ARCHIVE_BRANCH_RECORD"]).open() as stream:
            p = json.load(stream)
        keys = {"changeRecord", "project", "parent", "child", "host", "database", "role", "tableOid", "expectedParentLsn"}
        require(isinstance(p, dict) and set(p) == keys)
        require(all(isinstance(p[k], str) and p[k].strip() for k in keys - {"tableOid"}))
        require(type(p["tableOid"]) is int and 0 < p["tableOid"] < 2**32)
        require(p["child"] != p["parent"] and re.fullmatch(r"ep-[a-z0-9-]+[.][a-z0-9.-]+[.]neon[.]tech", p["host"])
                and "-pooler." not in p["host"])
        expected = position(p["expectedParentLsn"])
        if mode != "benchmark":
            require(record and record["changeRecord"] == p["changeRecord"]
                    and position(record["postCommitLsn"]) == expected)
        self.proof = p

    def connection_parameters(self):
        params = conninfo_to_dict(os.environ["DATABASE_URL"])
        require(set(params) <= {"host", "dbname", "user", "password", "sslmode", "port", "sslrootcert"})
        require(params.get("host") == self.proof["host"] and params.get("user") == self.proof["role"]
                and params.get("dbname") == self.proof["database"] and params.get("port", "5432") == "5432")
        require(not any(k.startswith("PG") for k in os.environ))
        return dict(params, sslmode="verify-full", gssencmode="disable", autocommit=True)

    def connect(self):
        return psycopg.connect(**self.connection_parameters())

    def snapshot(self, db):
        row = db.execute("""SELECT pg_is_in_recovery(), current_setting('transaction_read_only'), current_setting('transaction_isolation'),
            current_setting('neon.branch_id'), current_database(), session_user, current_user,
            'public.agent_activity_events_archive'::regclass::oid, transaction_timestamp()""").fetchone()
        p = self.proof
        require(row[:-1] == (True, "on", "repeatable read", p["child"], p["database"], p["role"], p["role"], p["tableOid"]))
        return row[-1].isoformat()


def ledger(db):
    """Fixed-width UUID bytes in primary-key order, with separate digests per relation."""
    result = []
    for query in ("SELECT agent_id, server_id FROM public.activity_erased_agents ORDER BY agent_id",
                  "SELECT server_id FROM public.activity_erased_servers ORDER BY server_id"):
        digest = hashlib.sha256()
        with db.cursor(name="archive_ledger") as cursor:
            cursor.execute(query)
            for row in cursor:
                for value in row:
                    digest.update(value.bytes)
        result.append(digest.hexdigest())
    return result


def current_ledger(primary, proof):
    with primary.transaction():
        primary.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        row = primary.execute("""SELECT pg_is_in_recovery(), current_setting('neon.branch_id'),
                              current_database()""").fetchone()
        require(row == (False, proof["parent"], proof["database"]))
        return ledger(primary)
