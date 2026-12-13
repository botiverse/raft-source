import assert from "node:assert/strict";
import { test } from "vitest";
import { LOCK, progressOnlyTransaction, statementWrites, usersFirstViolation, writesAnyOf, type Statement } from "./jointUsersFirstGuard";

// Counterexamples for the real-PG guard's check, on recorded statement lists.
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const S = "00000000-0000-4000-8000-0000000000f5";

const helper = (...ids: string[]): Statement => ({
  text: `SELECT u.id FROM users u WHERE u.id IN (${ids.map((_, i) => `$${i + 1}::uuid`).join(", ")})\n    ORDER BY u.id FOR KEY SHARE OF u`,
  values: ids,
});
const server: Statement = { text: "SELECT id FROM servers WHERE id = $1::uuid FOR SHARE", values: [S] };
const referenced = (...ids: string[]): Statement => ({
  text: `SELECT id FROM users WHERE id IN (${ids.map((_, i) => `$${i + 1}::uuid`).join(", ")}) ORDER BY id FOR KEY SHARE`,
  values: ids,
});
const drizzleForUpdate = (id: string): Statement => ({ text: `select "id" from "users" where "users"."id" = $1 for update`, values: [id] });
const insert: Statement = { text: `insert into "joint_channel_members" ("user_id") values ($1)`, values: [A] };
const none = new Set<number>();

test("users A, a server, then the helper locking B: a violation", () => {
  assert.match(usersFirstViolation([helper(A), server, helper(B), insert], [A], none) ?? "", /users row .*b locked after the first lock/);
});

test("users A, a server, then another users-row lock of a new person (lockReferencedRows, a raw FOR UPDATE): a violation", () => {
  assert.notEqual(usersFirstViolation([helper(A), server, referenced(A, B), insert], [A], none), null);
  assert.notEqual(usersFirstViolation([helper(A), server, drizzleForUpdate(B), insert], [A], none), null);
});

test("users A, a server, then A again: passes", () => {
  assert.equal(usersFirstViolation([helper(A), server, helper(A), referenced(A), insert], [A], none), null);
});

test("users A and B, a server, then B: passes", () => {
  assert.equal(usersFirstViolation([helper(A, B), server, helper(B), insert], [A, B], none), null);
});

test("a server first: a violation", () => {
  assert.match(usersFirstViolation([server, helper(A), insert], [A], none) ?? "", /first lock is not the users rows/);
});

test("a person whose FK the writes check, missing from the first lock: a violation", () => {
  assert.match(usersFirstViolation([helper(A), server, insert], [A, B], none) ?? "", /users lock misses/);
});

test("only the conversion fence may come before the users rows", () => {
  const fence: Statement = { text: "SELECT pg_advisory_xact_lock_shared($1, $2)", values: [1, 42] };
  assert.equal(usersFirstViolation([fence, helper(A), server, insert], [A], new Set([42])), null);
  assert.notEqual(usersFirstViolation([fence, helper(A), server, insert], [A], new Set([7])), null);
});

// USERS_FIRST_PROGRESS_ONLY_TRANSACTIONS: by entry point, exact write set and exact lock sequence.
const fence: Statement = { text: "SELECT pg_advisory_xact_lock_shared($1, $2)", values: [1, 2] };
const jobSkipLocked: Statement = { text: `select "id" from "channel_conversion_jobs" where ("channel_conversion_jobs"."id" = $1 and "channel_conversion_jobs"."status" = $2) limit $3 for update skip locked`, values: [] };
const progress: Statement = { text: `update "channel_conversion_jobs" set "progress" = $1 where "channel_conversion_jobs"."id" = $2`, values: [] };

test("a verify transaction of the gated switch is exempt in its entry point only", () => {
  assert.equal(progressOnlyTransaction("conversionOnlineSwitch", [fence, jobSkipLocked, progress]), "onlineDrainVerify");
  assert.equal(progressOnlyTransaction("convertToJoint", [fence, jobSkipLocked, progress]), null);
});

test("a verify that also moves a late row (another table written) is held to the rule", () => {
  const moved: Statement = { text: `update "messages" set "channel_id" = $1 where "messages"."id" = $2`, values: [] };
  assert.equal(progressOnlyTransaction("conversionOnlineSwitch", [fence, jobSkipLocked, moved, progress]), null);
});

test("a progress-only write after any other lock (a users or servers row) is held to the rule", () => {
  assert.equal(progressOnlyTransaction("conversionOnlineSwitch", [fence, jobSkipLocked, server, progress]), null);
  assert.equal(progressOnlyTransaction("conversionOnlineSwitch", [fence, jobSkipLocked, referenced(A), progress]), null);
});

test("a batch that pairs a thread (its writes in a CTE) is held to the rule", () => {
  const pairs: Statement = { text: `WITH pair AS (SELECT 1), canonical AS (INSERT INTO "channels" (id) SELECT 1 RETURNING id), projection AS (INSERT INTO "joint_channel_servers" (joint_channel_id) SELECT 1 RETURNING 1) SELECT 1`, values: [] };
  assert.equal(progressOnlyTransaction("conversionOnlineSwitch", [fence, jobSkipLocked, pairs, progress]), null);
});

// The write parser JOINT_WRITE, LOCK and writtenTables share: a write anywhere in a statement.
const jointTables = new Map([["joint_channel_servers", { insertsOnly: false }], ["channel_external_invites", { insertsOnly: true }]]);

test("a leading write, a CTE's write and a write in a subquery are all seen, in order", () => {
  assert.deepEqual(statementWrites(`insert into "joint_channel_servers" ("x") values ($1)`), [{ kind: "insert", table: "joint_channel_servers" }]);
  assert.deepEqual(statementWrites(`WITH pair AS (SELECT 1), projection AS (INSERT INTO "joint_channel_servers" (joint_channel_id) SELECT 1 RETURNING 1) SELECT 1`),
    [{ kind: "insert", table: "joint_channel_servers" }]);
  assert.deepEqual(statementWrites(`WITH gone AS (DELETE FROM channel_humans WHERE channel_id = $1 RETURNING user_id), moved AS (UPDATE "joint_channel_members" m SET x = 1 FROM gone) SELECT 1`),
    [{ kind: "delete", table: "channel_humans" }, { kind: "update", table: "joint_channel_members" }]);
  assert.deepEqual(statementWrites(`SELECT count(*) FROM (INSERT INTO "public"."joint_channel_admissions" (id) VALUES ($1) RETURNING id) inserted`),
    [{ kind: "insert", table: "joint_channel_admissions" }]);
});

test("row locks, upserts' DO UPDATE and column names are not writes", () => {
  assert.deepEqual(statementWrites(`select "id" from "joint_channel_servers" where id = $1 for update`), []);
  assert.deepEqual(statementWrites(`select u.id from users u for no key update of u`), []);
  assert.deepEqual(statementWrites(`insert into "joint_channel_members" (id) values ($1) on conflict (id) do update set "updated_at" = now()`), [{ kind: "insert", table: "joint_channel_members" }]);
  assert.deepEqual(statementWrites(`select "updated_at", "deleted_at" from "joint_channel_servers"`), []);
});

test("JOINT_WRITE's check: a CTE write to a joint table counts; an inserts-only table's update does not", () => {
  assert.equal(writesAnyOf(`WITH p AS (INSERT INTO "joint_channel_servers" (id) SELECT 1 RETURNING 1) SELECT 1`, jointTables), true);
  assert.equal(writesAnyOf(`WITH p AS (UPDATE channel_external_invites SET status = 'x' RETURNING 1) SELECT 1`, jointTables), false);
  assert.equal(writesAnyOf(`WITH p AS (INSERT INTO channel_external_invites (id) SELECT 1 RETURNING 1) SELECT 1`, jointTables), true);
  assert.equal(writesAnyOf(`WITH p AS (INSERT INTO messages (id) SELECT 1 RETURNING 1) SELECT 1`, jointTables), false);
});

test("LOCK sees a write inside a CTE: before the users rows it is a violation", () => {
  const cte: Statement = { text: `WITH p AS (INSERT INTO "joint_channel_servers" (id) SELECT 1 RETURNING 1) SELECT 1`, values: [] };
  assert.ok(LOCK.test(cte.text));
  assert.match(usersFirstViolation([cte, helper(A)], [A], none) ?? "", /first lock is not the users rows/);
  assert.equal(usersFirstViolation([helper(A), cte], [A], none), null);
});
