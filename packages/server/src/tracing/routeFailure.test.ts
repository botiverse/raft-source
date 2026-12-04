import assert from "node:assert/strict";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import {
  ROUTE_FAILURE_SUBKINDS,
  RouteFailureError,
  resolveRouteFailureKind,
  resolveRouteFailureSubkind,
  sanitizeRouteErrorMessage,
  traceRouteFailure,
} from "./routeFailure";
import { serializeErrorForLog } from "./safeErrorLog";
import { runWithTraceSpan } from "./semanticTrace";

test("resolveRouteFailureSubkind returns the tagged subkind for a RouteFailureError", () => {
  assert.equal(
    resolveRouteFailureSubkind(new RouteFailureError("daemon_timeout", "timed out")),
    "daemon_timeout",
  );
  assert.equal(
    resolveRouteFailureSubkind(new RouteFailureError("daemon_offline", "ws not ready")),
    "daemon_offline",
  );
});

test("resolveRouteFailureSubkind never sniffs a free-form message — falls back to unknown", () => {
  // A bare Error carrying a daemon-reported reason must NOT be classified by
  // string content. This is the closed-classifier discipline: no string-match.
  assert.equal(resolveRouteFailureSubkind(new Error("Runtime model detect request timed out")), "unknown");
  assert.equal(resolveRouteFailureSubkind(new Error("ENOENT models_cache.json missing")), "unknown");
  assert.equal(resolveRouteFailureSubkind("unsupported"), "unknown");
  assert.equal(resolveRouteFailureSubkind(undefined), "unknown");
  assert.equal(resolveRouteFailureSubkind(null), "unknown");
});

test("resolveRouteFailureKind groups closed subkinds into low-cardinality owner buckets", () => {
  assert.equal(resolveRouteFailureKind("daemon_offline"), "daemon_unavailable");
  assert.equal(resolveRouteFailureKind("daemon_timeout"), "daemon_unavailable");
  assert.equal(resolveRouteFailureKind("unknown"), "server_exception");
});

test("the closed subkind set is locked", () => {
  // The ratified initial set (design anchor #proj-daemon:40c26bd4), less
  // daemon_error_unsupported and the reserved daemon_threw: every daemon past
  // the 1.0.53 floor reports runtime-model results as a structured `outcome`,
  // so neither can be constructed.
  assert.deepEqual([...ROUTE_FAILURE_SUBKINDS].sort(), ["daemon_offline", "daemon_timeout", "unknown"]);
});

test("every subkind round-trips through RouteFailureError; the constructor rejects values outside the set", () => {
  for (const subkind of ROUTE_FAILURE_SUBKINDS) {
    assert.equal(resolveRouteFailureSubkind(new RouteFailureError(subkind, "x")), subkind);
  }
  // @ts-expect-error a value outside the closed set must not be constructable
  void (() => new RouteFailureError("daemon_threw", "must not compile"));
  assert.throws(() => new RouteFailureError("daemon_threw" as never, "x"), /not in the closed set/);
  assert.throws(() => new RouteFailureError("nonsense" as never, "x"), /not in the closed set/);
});

test("sanitizeRouteErrorMessage redacts secrets and URLs (byte-aligned with #74)", () => {
  const dirty =
    "fetch failed http://127.0.0.1:9999/internal/agent-api/send?token=sk_agent_abc123 sap_deadbeef key sk_machine_cafef00d";
  const clean = sanitizeRouteErrorMessage(dirty);
  assert.ok(clean.includes("[url]"), "url should be redacted");
  assert.ok(clean.includes("sk_[redacted]"), "sk_ token should be redacted");
  assert.ok(clean.includes("sap_[redacted]"), "sap_ token should be redacted");
  assert.doesNotMatch(clean, /127\.0\.0\.1/, "host inside url must be gone");
  assert.doesNotMatch(clean, /sk_agent_abc123|sk_machine_cafef00d|sap_deadbeef/, "raw token bytes must be gone");
});

test("sanitizeRouteErrorMessage collapses database query failures", () => {
  const clean = sanitizeRouteErrorMessage(
    'Failed query: delete from "daemons" where "daemons"."id" = $1 params: private-machine-id server_members',
  );
  assert.equal(clean, "Database query failed");
});

test("sanitizeRouteErrorMessage collapses whitespace and caps at 240 chars", () => {
  assert.equal(sanitizeRouteErrorMessage("  a\n\t  b   c  "), "a b c");

  const long = "x".repeat(500);
  const capped = sanitizeRouteErrorMessage(long);
  assert.equal(capped.length, 240);
  assert.ok(capped.endsWith("..."), "over-cap message ends with ellipsis");

  const exact = "y".repeat(240);
  assert.equal(sanitizeRouteErrorMessage(exact), exact, "exactly-240 message is untouched");
});

test("trace errors redact daemon, Bearer and JWT credentials", () => {
  const secrets = ["sk_daemon_synthetic-secret", "Bearer opaque-synthetic-secret", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c3ludGhldGlj"];
  for (const secret of secrets) assert.ok(!sanitizeRouteErrorMessage(`failed: ${secret}`).includes(secret), secret);
});

test("sanitizeRouteErrorMessage redacts connection strings in every form", () => {
  // A connection string pasted into an error is the highest-value secret this
  // function can meet, and it arrives in more than one shape. All three must be
  // redacted; the earlier `https?`-only rule let two of them through whole.
  const spilled = [
    "postgres://raft:synthetic-pw@db.internal:5432/app",
    "connection failed: host=db.internal user=raft password=synthetic-pw dbname=app",
    "connect failed host=db.internal password=synthetic-pw",
    "sslkey=/run/secrets/synthetic-client.key",
  ];
  for (const message of spilled) {
    const clean = sanitizeRouteErrorMessage(`failed: ${message}`);
    assert.ok(!clean.includes("synthetic-pw"), `password survived: ${clean}`);
    assert.ok(!clean.includes("synthetic-client.key"), `sslkey survived: ${clean}`);
  }
  assert.equal(
    sanitizeRouteErrorMessage("connect failed host=db password=synthetic-pw"),
    "connect failed host=db password=[redacted]",
    "the key name is kept and only the value replaced",
  );

  // A value may be QUOTED AND CONTAIN SPACES. A bare \S+ stops at the first
  // space, so 'password="two words"' would leave ' words"' behind -- and the
  // earlier tests, which all used a space-free value, stayed green while it did.
  const spaced = [
    'connect failed host=db password="synthetic two" dbname=app',
    "connect failed host=db password='synthetic two' dbname=app",
  ];
  for (const message of spaced) {
    const clean = sanitizeRouteErrorMessage(message);
    assert.ok(!clean.includes("synthetic"), `spaced value survived: ${clean}`);
    assert.ok(!clean.includes("two"), `spaced value remainder survived: ${clean}`);
    // The KEY must survive: its name is what makes the line diagnostic, and the
    // comment on SPILLED_DSN_SECRET says so. Asserting only that secret-looking
    // things are gone would let the key be dropped without any test noticing.
    assert.ok(clean.includes("password="), `key was dropped: ${clean}`);
  }

  // Positive control: a message with nothing sensitive is not mangled, so the
  // rules above cannot pass by redacting indiscriminately.
  assert.equal(sanitizeRouteErrorMessage("connection refused"), "connection refused");
  assert.equal(
    sanitizeRouteErrorMessage("failed: host=db.internal dbname=app"),
    "failed: host=db.internal dbname=app",
    "non-secret DSN keys stay readable for diagnosis",
  );
});

test("sanitizeRouteErrorMessage redacts customer LLM API keys and sealed envelopes (#proj-runtime:#79)", () => {
  const cases: Array<[string, string]> = [
    ["upstream rejected sk-ant-api03-secretvalue1234567890", "sk-ant-api03-secretvalue1234567890"],
    ["upstream rejected sk-proj-secretvalue1234567890", "sk-proj-secretvalue1234567890"],
    ["upstream rejected sk-or-v1-secretvalue1234567890", "sk-or-v1-secretvalue1234567890"],
    ["upstream rejected sk-1234567890abcdefghijklmno", "sk-1234567890abcdefghijklmno"],
    ["upstream rejected AIzaSyDummyKeyValue1234567890123456", "AIzaSyDummyKeyValue1234567890123456"],
    ["upstream rejected gsk_dummyvalue1234567890", "gsk_dummyvalue1234567890"],
    ["upstream rejected xai-dummyvalue1234567890", "xai-dummyvalue1234567890"],
    ["bad envelope 0123456789abcdef:env-aes-256-gcm:v1:eyJzY2hlbWEiOiJ0ZXN0In0", "eyJzY2hlbWEiOiJ0ZXN0In0"],
  ];
  for (const [raw, leaked] of cases) {
    const clean = sanitizeRouteErrorMessage(raw);
    assert.equal(clean.includes(leaked), false, `secret survived sanitization: ${clean}`);
  }
  assert.equal(sanitizeRouteErrorMessage("short token sk-short stays readable"), "short token sk-short stays readable");
});

test("sanitizeRouteErrorMessage, serializeErrorForLog, and traceRouteFailure redact draftBefore/draft_before/draftAfter/draft_after/contactHints/contact_hints (#wg-call:#9, #wg-call:#19)", () => {
  const cases: Array<[string, string[]]> = [
    ['failed parsing {"draftBefore":"SECRET_DRAFT_JSON","draftAfter":"SECRET_AFTER_JSON","contactHints":["SECRET_HINT_A","SECRET_HINT_B"]}', ["SECRET_DRAFT_JSON", "SECRET_AFTER_JSON", "SECRET_HINT_A", "SECRET_HINT_B"]],
    ['failed with draft_before="SECRET_QUOTED_DRAFT" draft_after="SECRET_QUOTED_AFTER" contact_hints=["SECRET_ARR_HINT"]', ["SECRET_QUOTED_DRAFT", "SECRET_QUOTED_AFTER", "SECRET_ARR_HINT"]],
    ["failed with draft_before='SECRET_SINGLE_DRAFT' draft_after='SECRET_SINGLE_AFTER' contactHints=SECRET_BARE_HINT", ["SECRET_SINGLE_DRAFT", "SECRET_SINGLE_AFTER", "SECRET_BARE_HINT"]],
    ["failed with draftBefore=SECRET_BARE_DRAFT draftAfter=SECRET_BARE_AFTER contact_hints='SECRET_SINGLE_HINT'", ["SECRET_BARE_DRAFT", "SECRET_BARE_AFTER", "SECRET_SINGLE_HINT"]],
  ];
  for (const [raw, secrets] of cases) {
    const clean = sanitizeRouteErrorMessage(raw);
    const logged = serializeErrorForLog(new Error(raw));
    for (const secret of secrets) {
      assert.equal(clean.includes(secret), false, `secret leaked in sanitizeRouteErrorMessage: ${clean}`);
      assert.equal(logged.message.includes(secret), false, `secret leaked in serializeErrorForLog: ${logged.message}`);
    }
  }

  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  runWithTraceSpan(span, () => {
    traceRouteFailure(
      "voice.dictation.failed",
      new Error('bad request {"draft_before":"SECRET_ERR_DRAFT","draft_after":"SECRET_ERR_AFTER","contact_hints":["SECRET_ERR_HINT"]}'),
      {
        route_pattern: "/api/voice/dictation/permits",
        draftBefore: "SECRET_ATTR_DRAFT_CAMEL",
        draft_before: "SECRET_ATTR_DRAFT_SNAKE",
        draftAfter: "SECRET_ATTR_AFTER_CAMEL",
        draft_after: "SECRET_ATTR_AFTER_SNAKE",
        contactHints: ["SECRET_ATTR_HINT_CAMEL"],
        contact_hints: ["SECRET_ATTR_HINT_SNAKE"],
      },
    );
  });
  span.end();

  const serialized = JSON.stringify(sink.getAllSpans());
  for (const secret of [
    "SECRET_ERR_DRAFT",
    "SECRET_ERR_AFTER",
    "SECRET_ERR_HINT",
    "SECRET_ATTR_DRAFT_CAMEL",
    "SECRET_ATTR_DRAFT_SNAKE",
    "SECRET_ATTR_AFTER_CAMEL",
    "SECRET_ATTR_AFTER_SNAKE",
    "SECRET_ATTR_HINT_CAMEL",
    "SECRET_ATTR_HINT_SNAKE",
  ]) {
    assert.equal(serialized.includes(secret), false, `secret leaked into route failure trace: ${serialized}`);
  }
  assert.ok(serialized.includes("/api/voice/dictation/permits"));
});
