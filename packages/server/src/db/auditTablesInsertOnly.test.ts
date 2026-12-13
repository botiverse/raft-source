import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "./index";
import { agentConfigChangeEvents, agentOperatorEvents, agents, integrationAuditEvents, serverMemberRoleAuditEvents, servers, users } from "./schema";
import { AUDIT_TABLE_NAME, INSERT_ONLY_AUDIT_TABLES, RUNTIME_WRITABLE_AUDIT_TABLES } from "./insertOnlyAuditTables";
import { CLOSED_SERVER_PURGE_FINISH_STEPS, finishClosedServerPurge } from "../services/closedServerPurgeFinish";

// Audit tables are insert-only for the runtime role slock_server_rw (migration
// audit_tables_insert_only): it may read and add records, never rewrite or
// erase one. That does not stop a forged new record, nor a runtime erasing
// rows through a parent it really deletes (app_artifacts.audit with its item,
// integration_audit_events.client_id with its App: the action runs as the
// owner); keys to parents only ever soft-deleted are RESTRICT
// (auditForeignKeysRestrictMigration.test.ts). The owner (migration identity)
// is unaffected.
//
// 0837_server_data_role's default privileges give every new table UPDATE and
// DELETE. A new audit table revokes them in its own migration and is listed in
// insertOnlyAuditTables.ts; a table whose name contains "audit" that is
// neither listed nor exempt fails this test, and so does an exempt table that
// no longer exists (docs/development/migration-numbering.md, "Audit tables are
// insert-only"). CI runs these tests as the owner; for the runtime code paths
// see auditTablesInsertOnly.structure.test.ts.

type Privileges = { schema: string; name: string; can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean; can_truncate: boolean };

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  return String(e.code ?? e.cause?.code ?? "");
}

/** The statement's SQLSTATE, run in a savepoint so the transaction goes on. */
async function refused(tx: DatabaseExecutor, statement: SQL): Promise<string> {
  try {
    await tx.transaction(async (sp) => { await sp.execute(statement); });
  } catch (error) {
    return sqlState(error)!;
  }
  assert.fail("expected the statement to be refused");
}

test("audit tables are insert-only for slock_server_rw, and every table named like one is listed or exempt", async ({ db }) => {
  const rows = (await db.execute(sql`
    SELECT n.nspname AS schema, c.relname AS name,
      has_table_privilege('slock_server_rw', c.oid, 'SELECT') AS can_select,
      has_table_privilege('slock_server_rw', c.oid, 'INSERT') AS can_insert,
      has_any_column_privilege('slock_server_rw', c.oid, 'UPDATE') AS can_update,
      has_table_privilege('slock_server_rw', c.oid, 'DELETE') AS can_delete,
      has_table_privilege('slock_server_rw', c.oid, 'TRUNCATE') AS can_truncate
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'app_artifacts') AND c.relkind IN ('r', 'p') AND NOT c.relispartition
  `)).rows as Privileges[];
  const byName = new Map(rows.map((row) => [`${row.schema}.${row.name}`, row]));
  const listed = new Set<string>(INSERT_ONLY_AUDIT_TABLES);

  for (const table of Object.keys(RUNTIME_WRITABLE_AUDIT_TABLES)) {
    assert.ok(!listed.has(table), `${table} is both insert-only and exempt`);
  }
  const unclassified = [...byName.keys()].filter((name) => AUDIT_TABLE_NAME.test(name.split(".")[1]!)
    && !listed.has(name) && !(name in RUNTIME_WRITABLE_AUDIT_TABLES));
  assert.deepEqual(unclassified, [],
    "a new audit table revokes UPDATE, DELETE and TRUNCATE from slock_server_rw in its migration and is listed in INSERT_ONLY_AUDIT_TABLES, or is exempt in RUNTIME_WRITABLE_AUDIT_TABLES with the reason");
  const goneExempt = Object.keys(RUNTIME_WRITABLE_AUDIT_TABLES).filter((name) => !byName.has(name));
  assert.deepEqual(goneExempt, [], "an exempt table no longer exists: remove it from RUNTIME_WRITABLE_AUDIT_TABLES");

  for (const table of INSERT_ONLY_AUDIT_TABLES) {
    const row = byName.get(table);
    assert.ok(row, `${table} is listed but does not exist: remove it from the list`);
    assert.equal(row.can_select, true, `${table}: SELECT`);
    assert.equal(row.can_insert, true, `${table}: INSERT`);
    assert.equal(row.can_update, false, `${table}: UPDATE (table or any column)`);
    assert.equal(row.can_truncate, false, `${table}: TRUNCATE`);
    assert.equal(row.can_delete, false, `${table}: DELETE`);
  }
});

test("as slock_server_rw an audit record can be written but not rewritten or erased, nor erased or blanked by deleting its server", async ({ db }) => {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({ email: `audit-${suffix}@example.com`, name: `audit_${suffix}`, passwordHash: "hash", emailVerified: true }).returning({ id: users.id });
  const [server] = await db.insert(servers).values({ slug: `audit-${suffix}`, name: "Audit", ownerId: owner!.id }).returning({ id: servers.id });
  const serverId = server!.id;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    const [roleEvent] = await tx.insert(serverMemberRoleAuditEvents).values({
      serverId, actorUserId: owner!.id, targetUserId: owner!.id, previousRole: "member", nextRole: "admin",
    }).returning({ id: serverMemberRoleAuditEvents.id });
    const [integrationEvent] = await tx.insert(integrationAuditEvents).values({
      serverId, eventType: "test.audit_insert_only", eventCategory: "membership", outcome: "success",
      source: "system", actorType: "system", targetType: "server", metadata: { requestIp: "203.0.113.9" },
    }).returning({ id: integrationAuditEvents.id });

    assert.equal(await refused(tx, sql`UPDATE server_member_role_audit_events SET next_role = 'owner' WHERE id = ${roleEvent!.id}`), "42501");
    assert.equal(await refused(tx, sql`DELETE FROM server_member_role_audit_events WHERE id = ${roleEvent!.id}`), "42501");
    assert.equal(await refused(tx, sql`UPDATE integration_audit_events SET metadata = '{}'::jsonb WHERE id = ${integrationEvent!.id}`), "42501");
    assert.equal(await refused(tx, sql`DELETE FROM integration_audit_events WHERE id = ${integrationEvent!.id}`), "42501");
    assert.equal(await refused(tx, sql`TRUNCATE announcement_audit_events`), "42501");
    assert.equal(await refused(tx, sql`UPDATE agent_operator_events SET details = '{}'::jsonb`), "42501");
    assert.equal(await refused(tx, sql`DELETE FROM agent_config_change_events`), "42501");

    // The keys to servers are ON DELETE RESTRICT (audit_fks_to_servers_restrict): a CASCADE
    // or SET NULL would run as the table owner and erase or blank the records.
    assert.equal(await refused(tx, sql`DELETE FROM servers WHERE id = ${serverId}`), "23503");
    const [role] = await tx.select({ serverId: serverMemberRoleAuditEvents.serverId }).from(serverMemberRoleAuditEvents).where(eq(serverMemberRoleAuditEvents.id, roleEvent!.id));
    assert.deepEqual(role, { serverId });
    const [kept] = await tx.select({ serverId: integrationAuditEvents.serverId }).from(integrationAuditEvents).where(eq(integrationAuditEvents.id, integrationEvent!.id));
    assert.deepEqual(kept, { serverId });
  });
});

test("the owner functions are the runtime's only rewrites, each limited to its one row and keys; PUBLIC cannot run them", async ({ db }) => {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({ email: `hold-${suffix}@example.com`, name: `hold_${suffix}`, passwordHash: "hash", emailVerified: true }).returning({ id: users.id });
  const [server] = await db.insert(servers).values({ slug: `hold-${suffix}`, name: "Hold", ownerId: owner!.id }).returning({ id: servers.id });
  const [agent] = await db.insert(agents).values({ serverId: server!.id, name: `hold-bot-${suffix}`, runtime: "claude", model: "sonnet" }).returning({ id: agents.id });
  const restart = randomUUID();
  const stop = randomUUID();
  const old = randomUUID();
  await db.insert(agentOperatorEvents).values([
    { id: restart, serverId: server!.id, agentId: agent!.id, actorKind: "user", actorUserId: owner!.id, kind: "restart", details: { resetStartedAt: "t0" } },
    { id: stop, serverId: server!.id, agentId: agent!.id, actorKind: "user", actorUserId: owner!.id, kind: "stop" },
    { id: old, serverId: server!.id, agentId: agent!.id, actorKind: "user", actorUserId: owner!.id, kind: "restart", occurredAt: new Date(Date.now() - 2 * 86_400_000) },
  ]);
  const retired = (createdAt: Date) => ({
    serverId: server!.id, eventType: "computer.device_session_retired", eventCategory: "computer" as const, outcome: "success" as const,
    source: "api" as const, actorType: "human" as const, targetType: "computer", metadata: { requestIp: "203.0.113.7", reason: "migration_retire" }, createdAt,
  });
  const [fresh] = await db.insert(integrationAuditEvents).values(retired(new Date(Date.now() - 29 * 86_400_000))).returning({ id: integrationAuditEvents.id });
  const [aged] = await db.insert(integrationAuditEvents).values(retired(new Date(Date.now() - 31 * 86_400_000))).returning({ id: integrationAuditEvents.id });
  const [otherEvent] = await db.insert(integrationAuditEvents).values({ ...retired(new Date(Date.now() - 31 * 86_400_000)), eventType: "computer.removed" }).returning({ id: integrationAuditEvents.id });

  await db.transaction(async (tx) => {
    const [acl] = (await tx.execute(sql`
      SELECT has_function_privilege('public', 'public.scrub_retired_device_session_request_ip(timestamptz, integer)', 'EXECUTE') AS scrub,
        has_function_privilege('public', 'public.record_agent_operator_released_delivery_hold(uuid, text, text, text)', 'EXECUTE') AS hold
    `)).rows;
    assert.deepEqual(acl, { scrub: false, hold: false });

    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    const stamp = async (id: string, hold: string, runtime: string | null, model: string | null) => (await tx.execute(sql`
      SELECT public.record_agent_operator_released_delivery_hold(${id}::uuid, ${hold}::text, ${runtime}::text, ${model}::text) AS ok`)).rows[0]!.ok;
    assert.equal(await stamp(restart, "quota_exhausted", "claude", "sonnet"), true);
    assert.equal(await stamp(restart, "provider_limit", "codex", "gpt"), false, "once per record");
    assert.equal(await stamp(stop, "quota_exhausted", "claude", "sonnet"), false, "only a restart record");
    assert.equal(await stamp(old, "quota_exhausted", "claude", "sonnet"), false, "only a record of the last day");
    assert.equal(await stamp(randomUUID(), "quota_exhausted", null, null), false);
    assert.equal(await refused(tx, sql`SELECT public.record_agent_operator_released_delivery_hold(${restart}::uuid, ${"x".repeat(129)}::text, NULL, NULL)`), "22023");

    // A cutoff younger than 30 days is clamped to 30 days; only that event's requestIp goes.
    const scrub = async (cutoff: Date, limit: number) => Number((await tx.execute(sql`
      SELECT public.scrub_retired_device_session_request_ip(${cutoff.toISOString()}::timestamptz, ${limit}::integer) AS n`)).rows[0]!.n);
    assert.equal(await scrub(new Date(Date.now() + 86_400_000), 1000), 1);
    assert.equal(await scrub(new Date(), 1000), 0);
    assert.equal(await refused(tx, sql`SELECT public.scrub_retired_device_session_request_ip(now(), 1001)`), "22023");
    assert.equal(await refused(tx, sql`SELECT public.scrub_retired_device_session_request_ip(now(), 0)`), "22023");
  });

  const details = async (id: string) => (await db.select({ details: agentOperatorEvents.details }).from(agentOperatorEvents).where(eq(agentOperatorEvents.id, id)))[0]!.details;
  assert.deepEqual(await details(restart), { resetStartedAt: "t0", releasedDeliveryHold: "quota_exhausted", runtime: "claude", model: "sonnet" });
  assert.equal(await details(stop), null);
  assert.equal(await details(old), null);
  const metadata = async (id: string) => (await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents).where(eq(integrationAuditEvents.id, id)))[0]!.metadata;
  assert.deepEqual(await metadata(aged!.id), { reason: "migration_retire" });
  assert.deepEqual(await metadata(fresh!.id), { requestIp: "203.0.113.7", reason: "migration_retire" });
  assert.deepEqual(await metadata(otherEvent!.id), { requestIp: "203.0.113.7", reason: "migration_retire" });
});

test("as slock_server_rw the closed-server purge still deletes a finishing server's agent events, through owner functions that refuse any other server", async ({ db }) => {
  const DAY_MS = 86_400_000;
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({ email: `purge-${suffix}@example.com`, name: `purge_${suffix}`, passwordHash: "hash", emailVerified: true }).returning({ id: users.id });
  const serverWithEvents = async (slug: string) => {
    const [server] = await db.insert(servers).values({ slug: `${slug}-${suffix}`, name: slug, ownerId: owner!.id }).returning({ id: servers.id });
    const [agent] = await db.insert(agents).values({ serverId: server!.id, name: `${slug}-bot-${suffix}`, runtime: "claude", model: "sonnet" }).returning({ id: agents.id });
    await db.insert(agentOperatorEvents).values({ serverId: server!.id, agentId: agent!.id, actorKind: "system", kind: "system_restart" });
    await db.insert(agentConfigChangeEvents).values({ serverId: server!.id, agentId: agent!.id, source: "test", afterRuntime: "claude", afterModel: "sonnet" });
    return server!.id as ServerId;
  };
  const finishing = await serverWithEvents("finishing");
  const other = await serverWithEvents("other");
  const events = async (serverId: string) => [
    (await db.select({ id: agentOperatorEvents.id }).from(agentOperatorEvents).where(eq(agentOperatorEvents.serverId, serverId))).length,
    (await db.select({ id: agentConfigChangeEvents.id }).from(agentConfigChangeEvents).where(eq(agentConfigChangeEvents.serverId, serverId))).length,
  ];
  const asRuntime = <T,>(work: (tx: DatabaseExecutor) => Promise<T>): Promise<T> => db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    return work(tx);
  });
  const refusals = (serverId: string) => asRuntime(async (tx) => [
    await refused(tx, sql`SELECT public.purge_closed_server_agent_operator_events(${serverId}::uuid, 1000)`),
    await refused(tx, sql`SELECT public.purge_closed_server_agent_config_change_events(${serverId}::uuid, 1000)`),
  ]);
  const finishState = { deletedAt: new Date(Date.now() - 40 * DAY_MS), purgeState: "rows_deleted" as const, purgeLeaseToken: randomUUID(), purgeLeaseUntil: new Date(Date.now() + 3_600_000) };

  // Open, closed too recently, at an earlier step, or not claimed: refused.
  assert.deepEqual(await refusals(finishing), ["55000", "55000"]);
  await db.update(servers).set({ ...finishState, deletedAt: new Date(Date.now() - 10 * DAY_MS) }).where(eq(servers.id, finishing));
  assert.deepEqual(await refusals(finishing), ["55000", "55000"]);
  await db.update(servers).set({ ...finishState, purgeState: "channels" }).where(eq(servers.id, finishing));
  assert.deepEqual(await refusals(finishing), ["55000", "55000"]);
  await db.update(servers).set({ ...finishState, purgeLeaseToken: null }).where(eq(servers.id, finishing));
  assert.deepEqual(await refusals(finishing), ["55000", "55000"]);
  assert.equal(await asRuntime((tx) => refused(tx, sql`SELECT public.purge_closed_server_agent_operator_events(${other}::uuid, 1001)`)), "22023");

  // As the purge leaves it after its scrub step: the finish's server_rows step completes as the runtime.
  await db.update(servers).set(finishState).where(eq(servers.id, finishing));
  const serverRows = CLOSED_SERVER_PURGE_FINISH_STEPS.filter((step) => step.name === "server_rows");
  assert.equal(serverRows.length, 1);
  const counts: Record<string, number> = {};
  const finished = await finishClosedServerPurge({
    serverId: finishing,
    batch: asRuntime,
    add: (key, n) => { counts[key] = (counts[key] ?? 0) + n; },
    clock: () => new Date(),
    keepChannelIds: [],
  }, serverRows);
  assert.equal(finished, true);
  assert.equal(counts.server_rows_agent_operator_events, 1);
  assert.equal(counts.server_rows_agent_config_change_events, 1);
  assert.deepEqual(await events(finishing), [0, 0]);
  assert.deepEqual(await events(other), [1, 1], "another server's records stay");
});
