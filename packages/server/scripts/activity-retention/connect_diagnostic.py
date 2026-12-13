"""One fixed-branch connection, with an allowlisted result on a private fd."""
import json
import os
import re
from time import monotonic_ns

CODES = {"connected": 0, "local_parameters_rejected": 51, "server_auth_rejected": 52,
         "certificate_verification_failed": 53, "connection_timeout": 54, "unknown": 55,
         "server_rejected_other": 56}


AGGREGATE = "\nMultiple connection attempts failed. All failures were:\n"
ATTEMPT = re.compile(r"- host: '[A-Za-z0-9.:%-]+', port: (?:None|'[0-9]+'), "
                     r"hostaddr: '[a-fA-F0-9.:]+': (.+)", re.DOTALL)


def classify_attempt(message, params):
    if message == "connection timeout expired":
        return "connection_timeout"
    port = re.escape(str(params.get("port", "5432")))
    match = re.fullmatch(r'connection failed: connection to server at "[a-zA-Z0-9.:%-]+"'
                         r'(?: \([a-fA-F0-9.:]+\))?, port ' + port + r' failed: ([^\r\n]+)', message)
    if not match:
        return "unknown"
    reason = match[1]
    server = re.fullmatch(r"(?:ERROR|FATAL):[ \t]+(.+)", reason)
    if server:
        # A proxy can quote a role or database in a rejection message.
        primary = re.sub(r"""(?:'[^']*'|"[^"]*")""", " ", server[1])
        if re.search(r"\bpassword authentication failed\b", primary, re.IGNORECASE):
            return "server_auth_rejected"
        return "server_rejected_other"
    if (reason == "SSL error: certificate verify failed"
            or re.fullmatch(r'SSL error: certificate verify failed: [A-Za-z0-9 ()_-]+', reason)
            or re.fullmatch(r'server certificate for "[^"\r\n]+"(?: \(and [0-9]+ other names?\))?'
                            r' does not match host name "' + re.escape(params["host"]) + '"', reason)):
        return "certificate_verification_failed"
    return "unknown"


def classify(error, params, result):
    import psycopg

    message = str(error)
    if not isinstance(error, psycopg.OperationalError) or "\r" in message:
        return "unknown"
    if AGGREGATE in message:
        # 3.3.9 repeats the last error above the list and reuses its type.
        preamble, _, entries = message.partition(AGGREGATE)
        attempts = []
        for line in re.split(r"\n(?=-)", entries):
            match = ATTEMPT.fullmatch(line)
            if not match:
                return "unknown"
            attempts.append(match[1])
        if len(attempts) < 2 or attempts[-1] != preamble:
            return "unknown"
        result["attempt_count"] = len(attempts)
        categories = {classify_attempt(entry, params) for entry in attempts}
        return categories.pop() if len(categories) == 1 else "unknown"
    category = classify_attempt(message, params)
    if category != "unknown":
        result["attempt_count"] = 1
    return category


def diagnose(args, result):
    import psycopg
    from branch_proof import Branch

    if args != ["--fixed-neon-branch"]:
        return "local_parameters_rejected"
    try:
        params = Branch("benchmark").connection_parameters()
    except (KeyError, ValueError, OSError, psycopg.ProgrammingError):
        return "local_parameters_rejected"
    try:
        start = monotonic_ns()
        try:
            db = psycopg.connect(**params)
        finally:
            result["elapsed_ms"] = (monotonic_ns() - start) // 1_000_000
    except psycopg.Error as error:
        return classify(error, params, result)
    db.close()
    return "connected"


def main(args):
    with os.fdopen(os.dup(1), "w") as output:
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)
            os.dup2(sink.fileno(), 2)
        result = {}
        try:
            category = diagnose(args, result)
        except Exception:
            category = "unknown"
        print(json.dumps(dict(category=category, **result)), file=output)
    return CODES[category]
