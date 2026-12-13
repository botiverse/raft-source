"""One session-scoped fence on the primary for all archive readers and writers."""
from contextlib import contextmanager

LOCK_ID = 73206759460087054


@contextmanager
def archive_fence(primary, exclusive=False):
    if primary.execute("SELECT pg_is_in_recovery()").fetchone()[0]:
        raise RuntimeError("archive fence requires a direct primary connection")
    suffix = "" if exclusive else "_shared"
    if not primary.execute(f"SELECT pg_try_advisory_lock{suffix}(%s)", (LOCK_ID,)).fetchone()[0]:
        raise RuntimeError("archive fence busy; retry")
    try:
        yield
    finally:
        primary.execute(f"SELECT pg_advisory_unlock{suffix}(%s)", (LOCK_ID,))
