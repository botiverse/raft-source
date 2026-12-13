// What a failed closed-server purge may say about its error in a trace
// (closedServerPurgeDelete.ts purgeErrorOrigin / purgeErrorMessageOf, #55):
// the origin's code and a safe prefix of its message, never the SQL, its
// parameters or a value from a server's rows.
import assert from "node:assert/strict";
import { test } from "vitest";
import { PURGE_ERROR_MESSAGE_MAX, purgeErrorCodeOf, purgeErrorMessageOf, sqlstateOf } from "./closedServerPurgeDelete";

/** A driver error as drizzle wraps it: its own message is the SQL with its parameters. */
function wrapped(message: string, fields: Record<string, unknown> = {}) {
  const origin = Object.assign(new Error(message), fields);
  return new Error(`Failed query: SELECT id FROM servers WHERE id = $1\nparams: secret-param-value`, { cause: origin });
}

const message = (text: string) => purgeErrorMessageOf(new Error(text));

test("the origin's message, not the wrapper's SQL and parameters; never detail, where or hint", () => {
  const error = wrapped('invalid input syntax for type uuid: "secret-row-value"', {
    code: "22P02",
    detail: "Key (email)=(someone@example.test)",
    where: "SQL function secret_fn",
    hint: "secret hint",
  });
  assert.equal(sqlstateOf(error), "22P02");
  assert.equal(purgeErrorCodeOf(error), "", "a SQLSTATE is the run's sqlstate, not error_code");
  assert.equal(purgeErrorMessageOf(error), "invalid input syntax for type uuid");
});

test("a safe prefix: cut at the first character a value can start with, at DETAIL and the like, at SQL, at a line break", () => {
  assert.equal(
    purgeErrorMessageOf(wrapped('duplicate key value violates unique constraint "users_email_key"\nDETAIL: Key (email)=(a@b.test) already exists.', { code: "23505" })),
    "duplicate key value violates unique constraint",
  );
  assert.equal(message("unsupported pkt type: 80"), "unsupported pkt type");
  assert.equal(message("Key (email)=(a@b.test) already exists"), "Key");
  assert.equal(message("can't parse value 'secret-row' here"), "can", "an apostrophe cuts too: never pairs with a later quote");
  assert.equal(message("bad (outer secret (inner) tail secret2)"), "bad");
  assert.equal(message('json "a\\"secret b"'), "json");
  assert.equal(message("connect to postgres://user:pw@db.internal:5432/raft failed"), "connect to postgres");
  assert.equal(message("connect failed host=db password=hunter2"), "connect failed host");
  assert.equal(message("user someone@example.test not found"), "user", "an @ takes its whole word");
  assert.equal(message("query select a from t where id = secret-unquoted"), "query", "lowercase SQL too");
  assert.equal(message("statement failed DELETE FROM messages WHERE id = 42"), "statement failed");
  assert.equal(message("server conn crashed? DETAIL x"), "server conn crashed?");
  assert.equal(message("first line second secret line"), "first line");
  assert.equal(message("read ECONNRESET"), "read ECONNRESET");
});

test("digit runs and long words are replaced; truncated to PURGE_ERROR_MESSAGE_MAX; long input bounded", () => {
  assert.equal(message("lost 1234567 rows for abcdefghijklmnopqrstuvwxyz0"), "lost <n> rows for <redacted>");
  const long = message(`server conn crashed ${"abc ".repeat(200)}`);
  assert.equal(long.length, PURGE_ERROR_MESSAGE_MAX);
  assert.ok(long.startsWith("server conn crashed abc"));
  assert.ok(long.endsWith("…"));
  const started = Date.now();
  assert.equal(message("a.".repeat(100_000)), "<redacted>");
  assert.ok(Date.now() - started < 200, "linear");
});

test("never throws, and says nothing it can't read", () => {
  assert.equal(purgeErrorMessageOf(new Error("Failed query: SELECT 1\nparams: x")), "");
  assert.equal(purgeErrorMessageOf(Object.assign(new Error(), { message: 42 })), "");
  const hostile = new Error("x");
  Object.defineProperty(hostile, "message", { get: () => { throw new Error("boom"); } });
  assert.equal(purgeErrorMessageOf(hostile), "");
  assert.equal(purgeErrorMessageOf({ message: "a plain object" }), "");
  assert.equal(purgeErrorMessageOf("a thrown string"), "a thrown string");
  assert.equal(purgeErrorMessageOf(undefined), "");
});

test("a non-SQLSTATE code is the error code; the walk stops after five layers as sqlstateOf's did", () => {
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const error = new Error("Database query failed", { cause: reset });
  assert.equal(purgeErrorCodeOf(error), "ECONNRESET");
  assert.equal(sqlstateOf(error), "");
  assert.equal(purgeErrorMessageOf(error), "read ECONNRESET");
  assert.equal(purgeErrorCodeOf(Object.assign(new Error("x"), { code: "not a code" })), "");
  assert.equal(sqlstateOf(Object.assign(new Error("unsupported pkt type: 80"), { code: "08P01" })), "08P01");

  let deep: Error = Object.assign(new Error("deep"), { code: "08P01" });
  for (let i = 0; i < 5; i += 1) deep = new Error(`layer ${i}`, { cause: deep });
  assert.equal(sqlstateOf(deep), "", "the SQLSTATE six layers down is not found");
  assert.equal(purgeErrorMessageOf(deep), "layer 0", "the innermost layer reached");
});
