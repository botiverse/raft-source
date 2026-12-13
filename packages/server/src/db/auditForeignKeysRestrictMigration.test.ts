import { dbTest } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq, sql, type SQL } from "drizzle-orm";
import { test } from "vitest";
import type { DatabaseExecutor } from "./index";
import { agentOperatorEvents, agents, announcementAuditEvents, announcements, servers, users } from "./schema";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// Audit records' foreign keys to parents that are only ever soft-deleted
// (servers, agents, users, announcements) are ON DELETE RESTRICT
// (#proj-deploy:#79): a CASCADE or SET NULL action runs as the table owner,
// so a runtime that deleted the parent would erase or blank records that
// audit_tables_insert_only keeps it from touching directly. Four migrations:
// one hot parent per file (drop and re-add NOT VALID, same name), then one
// that validates them all. Two keys stay as they were, their parents really
// are deleted: app_artifacts.audit with its Artifact (CASCADE) and
// integration_audit_events.client_id with its App (SET NULL).
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

const RESTRICTED = {
  servers: [
    ["server_member_role_audit_events", "server_id"],
    ["server_membership_agreement_audit", "server_id"],
    ["server_lab_audit_events", "server_id"],
    ["integration_audit_events", "server_id"],
    ["agent_config_change_events", "server_id"],
    ["agent_operator_events", "server_id"],
  ],
  agents: [
    ["agent_config_change_events", "agent_id"],
    ["agent_operator_events", "agent_id"],
    ["announcement_audit_events", "actor_agent_id"],
  ],
  users: [
    ["announcement_audit_events", "actor_user_id"],
    ["agent_operator_events", "actor_user_id"],
  ],
  announcements: [
    ["announcement_audit_events", "announcement_id"],
  ],
} as const;
const constraintName = (table: string, column: string, parent: string) => `${table}_${column}_${parent}_id_fk`;
const ALL = Object.entries(RESTRICTED).flatMap(([parent, keys]) => keys.map(([table, column]) => ({ table, column, parent, name: constraintName(table, column, parent) })));

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(suffix: string): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith(suffix));
  assert.ok(entry, `${suffix} is in the journal`);
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

const swap = (table: string, column: string, parent: string) => {
  const name = constraintName(table, column, parent);
  return [
    `ALTER TABLE "${table}" DROP CONSTRAINT "${name}";`,
    `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "public"."${parent}"("id") ON DELETE restrict ON UPDATE no action NOT VALID;`,
  ];
};

test("each step swaps its keys under a bounded lock wait, one hot parent per file, and the last validates all twelve", async () => {
  const steps: Array<[string, Array<readonly [string, string, string]>]> = [
    ["_audit_fks_to_servers_restrict", RESTRICTED.servers.map(([table, column]) => [table, column, "servers"] as const)],
    ["_audit_fks_to_agents_restrict", RESTRICTED.agents.map(([table, column]) => [table, column, "agents"] as const)],
    ["_audit_fks_to_users_announcements_restrict", [
      ...RESTRICTED.users.map(([table, column]) => [table, column, "users"] as const),
      ...RESTRICTED.announcements.map(([table, column]) => [table, column, "announcements"] as const),
    ]],
  ];
  for (const [suffix, keys] of steps) {
    const sqlSteps = await migration(suffix);
    assertBoundedLockTimeout(sqlSteps[0], suffix, { maxMs: 2_000 });
    assert.deepEqual(sqlSteps.slice(1), keys.flatMap(([table, column, parent]) => swap(table, column, parent)), suffix);
  }
  const validate = await migration("_audit_fks_restrict_validate");
  assertBoundedLockTimeout(validate[0], "validate", { maxMs: 2_000 });
  assert.deepEqual(validate.slice(1), ALL.map(({ table, name }) => `ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}";`));
});

dbTest("the twelve keys are RESTRICT and validated; the Artifact audit and the App key are unchanged", async ({ db }) => {
  const rows = (await db.execute(sql`
    SELECT n.nspname AS schema, c.conrelid::regclass::text AS tbl, c.conname AS name, c.confdeltype AS action, c.convalidated AS validated
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f'
  `)).rows as Array<{ schema: string; tbl: string; name: string; action: string; validated: boolean }>;
  const byName = new Map(rows.map((row) => [`${row.schema}.${row.name}`, row]));
  for (const { name } of ALL) {
    const row = byName.get(`public.${name}`);
    assert.ok(row, `${name} exists under its old name`);
    assert.equal(row.action, "r", `${name}: ON DELETE RESTRICT`);
    assert.equal(row.validated, true, `${name}: validated`);
  }
  assert.equal(byName.get("public.integration_audit_events_client_id_oauth_clients_id_fk")?.action, "n", "an App's deletion still blanks client_id (SET NULL)");
  assert.equal(byName.get("app_artifacts.audit_item_id_items_id_fk")?.action, "c", "an Artifact's audit rows still go with it (CASCADE)");
});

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

dbTest("as slock_server_rw, deleting an agent or an announcement with audit records is refused and the records stay", async ({ db }) => {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await db.insert(users).values({ email: `fk-${suffix}@example.com`, name: `fk_${suffix}`, passwordHash: "hash", emailVerified: true }).returning({ id: users.id });
  const [server] = await db.insert(servers).values({ slug: `fk-${suffix}`, name: "Audit keys", ownerId: owner!.id }).returning({ id: servers.id });
  const [agent] = await db.insert(agents).values({ serverId: server!.id, name: `fk-bot-${suffix}`, runtime: "claude", model: "sonnet" }).returning({ id: agents.id });
  const [announcement] = await db.insert(announcements).values({ title: "Audit keys", pages: [{ body: "x" }] }).returning({ id: announcements.id });
  const [operatorEvent] = await db.insert(agentOperatorEvents).values({
    serverId: server!.id, agentId: agent!.id, actorKind: "user", actorUserId: owner!.id, kind: "stop",
  }).returning({ id: agentOperatorEvents.id });
  const [announcementEvent] = await db.insert(announcementAuditEvents).values({
    announcementId: announcement!.id, actorAgentId: agent!.id, action: "created",
  }).returning({ id: announcementAuditEvents.id });

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    assert.equal(await refused(tx, sql`DELETE FROM agents WHERE id = ${agent!.id}`), "23503");
    assert.equal(await refused(tx, sql`DELETE FROM announcements WHERE id = ${announcement!.id}`), "23503");
    const [operator] = await tx.select({ agentId: agentOperatorEvents.agentId }).from(agentOperatorEvents).where(eq(agentOperatorEvents.id, operatorEvent!.id));
    assert.deepEqual(operator, { agentId: agent!.id });
    const [announced] = await tx.select({ announcementId: announcementAuditEvents.announcementId, actorAgentId: announcementAuditEvents.actorAgentId })
      .from(announcementAuditEvents).where(eq(announcementAuditEvents.id, announcementEvent!.id));
    assert.deepEqual(announced, { announcementId: announcement!.id, actorAgentId: agent!.id });
  });
});
