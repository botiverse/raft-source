"""Run the infrastructure#2176 formal ECS entrypoint against a built image."""

import io
import json
import subprocess
import sys
import tarfile

# Keep this literal and the four command vectors in sync with infrastructure's
# baked_freeze_entrypoint and mode_definitions. The image must satisfy that caller.
WRAPPER = "import pathlib, sys; p = pathlib.Path('/tmp/freeze.json'); p.write_text(sys.argv[1], encoding='utf-8'); p.chmod(0o600); sys.argv = ['/app/archive.py', *sys.argv[2:]]; import runpy; runpy.run_path('/app/archive.py', run_name='__main__')"
SOURCE = "agent_activity_events_archive"
LSN = "0/1234"
RECORD = json.dumps(dict(source=SOURCE, action="freeze", changeRecord="ci-only", postCommitLsn=LSN),
                    sort_keys=True, separators=(",", ":"))


def check(image, mode, scope):
    command = [mode, *scope, "--source", SOURCE, "--bucket", "ci-only"]
    if mode == "export":
        command.extend(["--commit", "a" * 40])
    command.extend(["--replay-lsn", LSN, "--freeze-record", "/tmp/freeze.json"])
    # A unique invalid libpq option proves the real CLI passed argument parsing
    # and reached its database connection. libpq rejects it before opening a socket.
    sentinel = "activity_smoke_sentinel=1"
    container = subprocess.check_output([
        "docker", "create", "--network", "none", "-e", "DATABASE_URL=" + sentinel,
        "-e", "ARCHIVE_FENCE_DATABASE_URL=" + sentinel, "--entrypoint", "python",
        image, "-c", WRAPPER, RECORD, *command,
    ], text=True).strip()
    try:
        result = subprocess.run(["docker", "start", "-a", container], capture_output=True, text=True)
        if (result.returncode != 1 or 'File "/app/archive.py"' not in result.stderr
                or 'invalid connection option "activity_smoke_sentinel"' not in result.stderr):
            raise RuntimeError(f"Unexpected result for {command}: {result}")
        copied = subprocess.check_output(["docker", "cp", container + ":/tmp/freeze.json", "-"])
        with tarfile.open(fileobj=io.BytesIO(copied)) as archive:
            record = archive.getmember("freeze.json")
            assert record.isfile() and record.mode == 0o600 and record.uid == 65534, record.get_info()
            assert archive.extractfile(record).read() == RECORD.encode()
        print(f"{mode} {scope[0]} reached libpq and wrote the expected private freeze record")
    finally:
        subprocess.run(["docker", "rm", "-f", container], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    for scope in (["--monday", "2026-05-04"], ["--all-weeks"]):
        for mode in ("export", "verify"):
            check(sys.argv[1], mode, scope)
    # Exercise default image dispatch without a branch record or network.
    diagnostic = subprocess.run(["docker", "run", "--rm", "--network", "none", sys.argv[1],
                                 "connect-diagnostic", "--fixed-neon-branch"], capture_output=True)
    if (diagnostic.returncode != 51 or diagnostic.stderr or
            json.loads(diagnostic.stdout) != {"category": "local_parameters_rejected"}):
        raise RuntimeError("Unexpected connect-diagnostic dispatch result")
