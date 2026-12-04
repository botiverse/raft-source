#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Fill the confusable keys (users/agents handle_key_a, handle_key_b,
 * handle_keys_exempt; migration handle_confusable_keys, #wg-rbac:#137 rule 2)
 * for handles written before that migration. Run once after it deploys.
 *
 * Within each scope (people: all of them; agents: the live ones of each
 * server) rows are taken oldest first. A row whose key A or key B equals one
 * an earlier row holds is marked exempt: it keeps its handle and its keys are
 * stored (so a NEW handle confusable with it is refused) but not held in the
 * unique indexes. Rows that already have keys (written since the deploy) hold
 * theirs first. Personal assistants and App Bots are exempt, as their creates
 * are (derived handles). A pending_* placeholder (profile setup not done), a
 * retired account (a deleted account's handle is the deleted_<id> tombstone,
 * and account deletion clears its keys) and a deleted agent get no keys.
 *
 * Only rows without keys are written, so re-running is safe. A row whose key a
 * concurrent sign-up or create took meanwhile is written exempt. Prints counts
 * only, never a handle. Defaults to dry-run; pass --apply to write.
 */
import { handleConfusableKeys, isReservedHandle, type HandlePrincipal } from "@botiverse/raft-shared";
import pg from "pg";

export interface HandleRow {
  id: string;
  /** The uniqueness scope: "people", or the agent's server id. */
  scope: string;
  name: string;
  /** Already keyed and not exempt: holds its keys in the unique index. */
  holdsKeys: boolean;
  /** Derived handle (personal assistant, App Bot): always exempt. */
  derived: boolean;
}

export interface PlannedKeys {
  id: string;
  a: string;
  b: string;
  exempt: boolean;
}

/** Rows in oldest-first order. Returns the keys for rows that do not hold keys yet. */
export function planHandleKeys(rows: readonly HandleRow[]): PlannedKeys[] {
  const held = new Map<string, { a: Set<string>; b: Set<string> }>();
  const heldIn = (scope: string) => {
    let entry = held.get(scope);
    if (!entry) held.set(scope, entry = { a: new Set(), b: new Set() });
    return entry;
  };
  for (const row of rows) {
    if (!row.holdsKeys) continue;
    const keys = handleConfusableKeys(row.name);
    heldIn(row.scope).a.add(keys.a);
    heldIn(row.scope).b.add(keys.b);
  }
  const planned: PlannedKeys[] = [];
  for (const row of rows) {
    if (row.holdsKeys) continue;
    const keys = handleConfusableKeys(row.name);
    const scope = heldIn(row.scope);
    const exempt = row.derived || scope.a.has(keys.a) || scope.b.has(keys.b);
    if (!exempt) {
      scope.a.add(keys.a);
      scope.b.add(keys.b);
    }
    planned.push({ id: row.id, a: keys.a, b: keys.b, exempt });
  }
  return planned;
}

function usage(exitCode: number): never {
  console.error(`Usage:
  DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-handle-confusable-keys -- [--apply] [--batch <n>]`);
  process.exit(exitCode);
}

export function parseArgs(argv: string[]): { apply: boolean; batch: number } {
  if (argv[0] === "--") argv = argv.slice(1);
  const options = { apply: false, batch: 500 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") { options.apply = true; continue; }
    if (arg === "--batch") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value <= 0 || value > 5_000) throw new Error("--batch must be 1..5000");
      options.batch = value;
      continue;
    }
    if (arg === "--help" || arg === "-h") usage(0);
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/** pg.Client, or PGlite in the test. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount?: number | null; affectedRows?: number }>;
}

const PEOPLE_SQL = `
  SELECT id, 'people' AS scope, name,
    (handle_key_a IS NOT NULL AND NOT handle_keys_exempt) AS "holdsKeys", false AS derived,
    (handle_key_a IS NOT NULL) AS keyed
  FROM users
  WHERE retired_at IS NULL
    AND NOT (profile_setup_completed_at IS NULL AND name LIKE 'pending\\_%')
  ORDER BY created_at, id`;
const AGENTS_SQL = `
  SELECT id, server_id AS scope, name,
    (handle_key_a IS NOT NULL AND NOT handle_keys_exempt) AS "holdsKeys",
    (assistant_owner_user_id IS NOT NULL OR managed_by_app_install_id IS NOT NULL) AS derived,
    (handle_key_a IS NOT NULL) AS keyed
  FROM agents
  WHERE deleted_at IS NULL
  ORDER BY created_at, id`;

type LoadedRow = HandleRow & { keyed: boolean };

/** Rows already keyed but exempt are left as they are (not re-planned). */
function plannable(rows: LoadedRow[]): HandleRow[] {
  return rows.filter((row) => row.holdsKeys || !row.keyed);
}

function report(label: string, principal: HandlePrincipal, rows: LoadedRow[], planned: PlannedKeys[]) {
  const exempt = planned.filter((row) => row.exempt).length;
  const reserved = rows.filter((row) => isReservedHandle(row.name, principal)).length;
  console.log(`${label}: ${rows.length} rows, ${planned.length} to key, ${exempt} of them exempt; ${reserved} hold a name now reserved for ${principal === "person" ? "people" : "agents"} (kept)`);
}

async function writeKeys(client: Queryable, table: "users" | "agents", planned: PlannedKeys[], batch: number): Promise<number> {
  let written = 0;
  const write = async (rows: PlannedKeys[]) => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query("SET LOCAL statement_timeout = '30s'");
      const result = await client.query(
        `UPDATE ${table} AS t
         SET handle_key_a = v.a, handle_key_b = v.b, handle_keys_exempt = v.exempt
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::boolean[]) AS v(id, a, b, exempt)
         WHERE t.id = v.id AND t.handle_key_a IS NULL`,
        [rows.map((r) => r.id), rows.map((r) => r.a), rows.map((r) => r.b), rows.map((r) => r.exempt)],
      );
      await client.query("COMMIT");
      written += result.rowCount ?? result.affectedRows ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  };
  for (let i = 0; i < planned.length; i += batch) {
    const rows = planned.slice(i, i + batch);
    try {
      await write(rows);
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      // A concurrent new handle took a key: one row at a time, that one exempt.
      for (const row of rows) {
        try {
          await write([row]);
        } catch (rowError) {
          if ((rowError as { code?: string }).code !== "23505") throw rowError;
          await write([{ ...row, exempt: true }]);
        }
      }
    }
  }
  return written;
}

export async function runBackfill(client: Queryable, options: { apply: boolean; batch: number }) {
  const people = (await client.query<LoadedRow>(PEOPLE_SQL)).rows;
  const agentRows = (await client.query<LoadedRow>(AGENTS_SQL)).rows;
  const plannedPeople = planHandleKeys(plannable(people));
  const plannedAgents = planHandleKeys(plannable(agentRows));
  report("people", "person", people, plannedPeople);
  report("agents", "agent", agentRows, plannedAgents);
  if (!options.apply) {
    console.log("dry-run; pass --apply to write");
    return { people: 0, agents: 0 };
  }
  const written = {
    people: await writeKeys(client, "users", plannedPeople, options.batch),
    agents: await writeKeys(client, "agents", plannedAgents, options.batch),
  };
  console.log(`done: keyed ${written.people} people, ${written.agents} agents`);
  return written;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) usage(2);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await runBackfill(client as unknown as Queryable, options);
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
