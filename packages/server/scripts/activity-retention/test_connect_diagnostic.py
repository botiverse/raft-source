"""Fixed protocol and pinned libpq startup failure shapes, using synthetic inputs."""
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import psycopg
import connect_diagnostic as diagnostic

HOST = "ep-test.test.neon.tech"
PARAMS = dict(host=HOST, user="fixture", dbname="test", password="private")
PREFIX = 'connection failed: connection to server at "127.0.0.1", port 5432 failed: '


class DiagnosticTest(unittest.TestCase):
    def test_driver_failures(self):
        fatal = PREFIX + 'FATAL:  password authentication failed for user "fixture"'
        aggregate = "\nMultiple connection attempts failed. All failures were:\n- host: ...: ..."
        for error, expected in (
            (psycopg.OperationalError(fatal), "server_auth_rejected"),
            (psycopg.OperationalError(PREFIX + "SSL error: certificate verify failed"), "certificate_verification_failed"),
            (psycopg.OperationalError(PREFIX + f'server certificate for "fixture" does not match host name "{HOST}"'),
             "certificate_verification_failed"),
            (psycopg.errors.ConnectionTimeout("connection timeout expired"), "connection_timeout"),
            (psycopg.OperationalError(PREFIX + "FATAL:  authentication service timeout"), "server_rejected_other"),
            (psycopg.OperationalError(PREFIX + "FATAL:  SSL error: certificate verify failed"), "server_rejected_other"),
            (psycopg.OperationalError(fatal + "\nDETAIL:  fixture"), "unknown"),
            (psycopg.errors.InvalidPassword(fatal + aggregate + "connection timeout expired"), "unknown"),
            (psycopg.errors.ConnectionTimeout("connection timeout expired" + aggregate + fatal), "unknown"),
            (psycopg.OperationalError(PREFIX + "ERROR:  unknown database 'password authentication failed'"),
             "server_rejected_other"),
            (psycopg.OperationalError('failed to resolve host "FATAL: password authentication failed"'), "unknown"),
            (psycopg.OperationalError(PREFIX + "Connection refused"), "unknown"),
        ):
            with self.subTest(expected=expected, error=error):
                self.assertEqual(diagnostic.classify(error, PARAMS, {}), expected)

    def test_driver_loopback_aggregates(self):
        def reject(listener, response):
            with listener.accept()[0] as peer:
                peer.settimeout(4)
                with peer.makefile("rb") as stream:
                    length, = struct.unpack("!I", stream.read(4))
                    stream.read(length - 4)
                if response:
                    severity, message = response
                    fields = b"S" + severity + b"\0C08004\0M" + message + b"\0\0"
                    peer.sendall(b"E" + struct.pack("!I", len(fields) + 4) + fields)

        auth = (b"ERROR", b"password authentication failed for user 'fixture'")
        other = (b"FATAL", b"source is not allowed")
        for responses, expected in (([auth]*3, "server_auth_rejected"),
                                    ([other]*3, "server_rejected_other"),
                                    ([auth, other, auth], "unknown"),
                                    ([auth, None, auth], "unknown")):
            with self.subTest(expected=expected), ExitStack() as stack:
                pool = stack.enter_context(ThreadPoolExecutor(max_workers=3))
                addresses, futures = [], []
                port = 0
                for index, response in enumerate(responses, 1):
                    addr = f"127.0.0.{index}"
                    listener = stack.enter_context(socket.socket())
                    listener.settimeout(5)
                    listener.bind((addr, port))
                    port = listener.getsockname()[1]
                    listener.listen()
                    addresses.append((socket.AF_INET, socket.SOCK_STREAM, 6, "", (addr, port)))
                    futures.append(pool.submit(reject, listener, response))
                params = dict(PARAMS, port=str(port), sslmode="disable", gssencmode="disable")
                with patch.object(socket, "getaddrinfo", return_value=addresses), self.assertRaises(psycopg.OperationalError) as err:
                    psycopg.connect(**params)
                for future in futures:
                    future.result()
                result = {}
                self.assertEqual(diagnostic.classify(err.exception, params, result), expected)
                self.assertEqual(result, {"attempt_count": 3})

    def test_timeout_aggregate(self):
        msg = "connection timeout expired"
        row = f"- host: '{HOST}', port: None, hostaddr: '127.0.0.1': {msg}"
        error = psycopg.errors.ConnectionTimeout(msg + diagnostic.AGGREGATE + "\n".join([row]*3))
        result = {}
        self.assertEqual(diagnostic.classify(error, PARAMS, result), "connection_timeout")
        self.assertEqual(result, {"attempt_count": 3})

    def test_connect_once_then_close(self):
        record = dict(host=HOST, role="fixture", database="test", parent="parent", child="child",
                      changeRecord="test", project="test", tableOid=123, expectedParentLsn="1/2")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"record"
            path.write_text(json.dumps(record))
            env = dict(ARCHIVE_BRANCH_RECORD=str(path), DATABASE_URL=psycopg.conninfo.make_conninfo(**PARAMS))
            db = Mock(spec_set=["close"])
            with patch.dict(os.environ, env, clear=True), patch.object(psycopg, "connect", return_value=db) as connect:
                with patch.object(diagnostic, "monotonic_ns", side_effect=[100, 8_000_100]):
                    result = {}
                    self.assertEqual(diagnostic.diagnose(["--fixed-neon-branch"], result), "connected")
                    self.assertEqual(result, {"elapsed_ms": 8})
                connect.assert_called_once_with(**PARAMS, sslmode="verify-full", gssencmode="disable", autocommit=True)
                db.close.assert_called_once_with()
                for change in ({"PGHOST": "private"}, {"DATABASE_URL": "malformed private"},
                               {"DATABASE_URL": "host=private"}):
                    with patch.dict(os.environ, change):
                        result = {}
                        self.assertEqual(diagnostic.diagnose(["--fixed-neon-branch"], result), "local_parameters_rejected")
                        self.assertEqual(result, {})
                self.assertEqual(connect.call_count, 1)

    def test_process_redacts_driver_and_cleanup_errors(self):
        fixture = """
import os, runpy
from unittest.mock import Mock
import branch_proof, psycopg
branch_proof.Branch = Mock()
branch_proof.Branch.return_value.connection_parameters.return_value = {}
def connect(**kwargs):
    os.write(2, b'private driver details')
    os.write(1, b'private host')
    db = Mock()
    db.close.side_effect = RuntimeError('private cleanup')
    return db
psycopg.connect = connect
runpy.run_path('archive.py', run_name='__main__')
"""
        proc = subprocess.run([sys.executable, "-c", fixture, "connect-diagnostic", "--fixed-neon-branch"],
                              cwd=Path(__file__).parent, capture_output=True)
        self.assertEqual(proc.returncode, 55)
        self.assertEqual(proc.stderr, b"")
        result = json.loads(proc.stdout)
        self.assertEqual(set(result), {"category", "elapsed_ms"})
        self.assertEqual(result["category"], "unknown")
        self.assertIs(type(result["elapsed_ms"]), int)
