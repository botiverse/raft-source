/**
 * One in-memory test database per file (#triage:#516, step 2).
 *
 * A file's first `dbTest` / `apiTest` case restores a fresh PGlite from the run's template. When
 * a case is done (its background work drained, before the connection would close),
 * `reclaimDatabase` decides whether the next case may have the database:
 *
 * 1. `DISCARD ALL` on the connection (PGlite has exactly one): it resets session settings, named
 *    prepared statements, cursors, LISTEN, advisory locks, SET ROLE and temp tables. What the case
 *    left is counted (`discarded.<kind>`, `setting.<name>`) before it goes.
 * 2. The check. Any of these discards the database and the next case restores a fresh one
 *    (`drop.<reason>`): the case failed; a transaction is still open or aborted; the case made
 *    temp tables; the catalogs moved (DDL, roles, comments, a case's own TRUNCATE); anything
 *    DISCARD ALL should have reset is still there; a sequence no cleared table owns moved.
 * 3. The clean, in one transaction with triggers off: the tables the case left rows in are emptied
 *    with DELETE, the template's seeded tables get the rows that changed back, owned
 *    sequences go back to the template's values. A table the case could have written has pages
 *    (`pg_relation_size` > 0); a DELETE leaves them (PGlite never vacuums), so of those only the ones
 *    holding a row (`EXISTS`, one round trip) are deleted from, and checked empty again after: a row
 *    left discards the database (`drop.rowsLeft`). DELETE, unlike the TRUNCATE … CASCADE before
 *    it, touches no catalog row, so the catalog mark the database was handed with stays the one the
 *    next case is checked against. What a DELETE does leave is dead pages, and the planner sizes a
 *    table by its pages: a table never vacuumed or analyzed counts as at least 10 pages, so up to
 *    there (or the template's own size) a cleared table plans like a fresh one. A table past that,
 *    a case's own rows or a seeded table's restored rows piling up, discards the database
 *    (`drop.deadPages`).
 * 4. With RAFT_TEST_DB_REUSE_CHECK on (the default), a self-check then requires every table,
 *    sequence and seeded row, the catalogs and the tables' planner sizes to match the template; a
 *    failure discards the database (`selfCheckFailed`), never the case.
 *
 * Counts go to the case's meta (`integrationReuse`: `restored` / `reused` for what the case got,
 * then `reusable`, `drop.*`, `selfCheckFailed`, ...), timings to its phases (`reuseBaseline`,
 * `reuseCheck`, `reuseDiscard`, and the clean's `reuseDelete`, `reuseSeeded`, `reuseSequences`,
 * `reuseSelfCheck`); scripts/serverShardTimingReporter.ts sums both per file. Reclaiming never fails
 * a case: an error in it is counted as `probeError`, one that outlasts its bound (database.ts) as
 * `probeTimeout`, and either discards the database. RAFT_TEST_DB_REUSE=0 turns all of it off: every
 * case restores a fresh database and nothing is reclaimed. REUSE_OPT_OUT does the same for one file.
 */
import type { PGlite } from "@electric-sql/pglite";

export const REUSE_ENV = "RAFT_TEST_DB_REUSE";
export const REUSE_CHECK_ENV = "RAFT_TEST_DB_REUSE_CHECK";

/**
 * Files whose cases never share a database: each case restores a fresh one and nothing is reclaimed
 * (RAFT_TEST_DB_REUSE=0, for one file; counted as `optedOut`). Path from packages/server -> why, in
 * one line. For a file whose trouble with reuse we can't explain yet, instead of turning reuse off
 * for everyone. Not for a file that closes its database itself (in a case or in afterEach): that
 * already skips the reclaim (`drop.closedByCase`). In code, not an env var, so CI and local runs
 * agree and every entry is reviewed with its reason.
 */
// reuseProbe.contract.test.ts checks every key here names a real test file, but it runs on PRs only
// when the test harness changes (select-server-touched-tests.ts, HARNESS_CHANGE_PREFIXES): a PR that
// renames a listed test elsewhere would only fail on staging. Keep this list empty or short.
export const REUSE_OPT_OUT: Readonly<Record<string, string>> = {};

export function reuseEnabled(): boolean {
  return process.env[REUSE_ENV] !== "0";
}

/** Whether a test file (its path from packages/server, as Vitest names it) is on REUSE_OPT_OUT. */
export function reuseOptedOut(file: string | undefined, optOut: Readonly<Record<string, string>> = REUSE_OPT_OUT): boolean {
  return file !== undefined && Object.hasOwn(optOut, file);
}

/** On by default (#triage:#516: on in CI for now); `0` skips the self-check after each clean. */
export function reuseSelfCheckEnabled(): boolean {
  return process.env[REUSE_CHECK_ENV] !== "0";
}

type ProbeClient = Pick<PGlite, "query" | "exec">;

/**
 * Catalogs whose rows DDL adds, changes or removes: a changed count or a newer row means the schema
 * moved. The last rows: roles, per-role/database settings, comments, default ACLs, large objects;
 * the planner's statistics (ANALYZE).
 */
const CATALOGS = [
  "pg_namespace", "pg_class", "pg_attribute", "pg_attrdef", "pg_constraint", "pg_index", "pg_trigger",
  "pg_proc", "pg_type", "pg_enum", "pg_rewrite", "pg_policy", "pg_extension", "pg_sequence",
  "pg_authid", "pg_auth_members", "pg_db_role_setting", "pg_description", "pg_default_acl", "pg_largeobject_metadata",
  "pg_statistic", "pg_statistic_ext", "pg_statistic_ext_data",
] as const;

// VACUUM and ANALYZE update pg_class's relpages / reltuples / relallvisible in place, keeping xmin.
const CATALOG_MARK_SQL = `SELECT concat_ws('|', ${CATALOGS.map((name) =>
  `(SELECT count(*) || ':' || coalesce(max(xmin::text::bigint), 0) FROM ${name})`).join(", ")},
  (SELECT sum(relpages) || ':' || sum(reltuples) || ':' || sum(relallvisible) FROM pg_class)) AS mark`;

/**
 * `pages`: its size. `assumedPages`: the fewest pages the planner sizes it at, 10 for a table never
 * vacuumed or analyzed (`reltuples` < 0) without inheritance children (PostgreSQL's
 * table_block_relation_estimate_size), else none: a table no bigger than that, or than the
 * template's, plans as a fresh restore's does.
 */
interface UserTable { name: string; written: boolean; pages: number; assumedPages: number }

// One pg_relation_size a table (OFFSET 0 keeps the subquery from being inlined into `written`).
const USER_TABLES_SQL = `
  SELECT name, pages > 0 AS written, pages, "assumedPages" FROM (
    SELECT c.oid::regclass::text AS name, (pg_relation_size(c.oid) / b.size)::int AS pages,
      CASE WHEN c.reltuples < 0 AND NOT c.relhassubclass THEN 10 ELSE 0 END AS "assumedPages"
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (SELECT current_setting('block_size')::int AS size) b
    WHERE c.relkind = 'r' AND c.relpersistence <> 't'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
    OFFSET 0) t`;

const SEQUENCES_SQL = `
  SELECT format('%I.%I', schemaname, sequencename) AS name, last_value::text AS value
  FROM pg_sequences ORDER BY 1`;

const SESSION_SQL = `
  SELECT
    (SELECT coalesce(string_agg(name, ',' ORDER BY name), '') FROM pg_settings WHERE source = 'session') AS settings,
    (SELECT count(*)::int FROM pg_listening_channels()) AS listening,
    (SELECT coalesce(string_agg(name, ',' ORDER BY name), '') FROM pg_prepared_statements) AS prepared,
    (SELECT count(*)::int FROM pg_cursors) AS cursors,
    (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory') AS advisory,
    (SELECT count(*)::int FROM pg_class WHERE relpersistence = 't') AS temp_relations`;

/**
 * Each transaction takes these afresh from their `default_*` settings, so they never reach the next
 * case; once a transaction sets them (drizzle's `transaction({ isolationLevel, accessMode })`)
 * pg_settings reports them as `session` for good, and DISCARD ALL can't reset them.
 */
const PER_TRANSACTION_SETTINGS = new Set(["transaction_isolation", "transaction_read_only", "transaction_deferrable"]);

function lastingSettings(settings: string): string {
  return settings.split(",").filter((name) => name && !PER_TRANSACTION_SETTINGS.has(name)).join(",");
}

interface SessionState {
  settings: string;
  listening: number;
  prepared: string;
  cursors: number;
  advisory: number;
  temp_relations: number;
}

/**
 * Whether the session is inside a transaction block: SAVEPOINT is refused outside one (25P01) and
 * in an aborted one (25P02), and taken (then released) inside a live one. `now()` against
 * `statement_timestamp()` can't tell: under PGlite they differ outside a block too.
 */
async function transactionState(client: ProbeClient): Promise<"none" | "open" | "aborted"> {
  try {
    await client.exec("SAVEPOINT reuse_probe");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "25P01") return "none";
    if (code === "25P02") return "aborted";
    throw error;
  }
  await client.exec("RELEASE SAVEPOINT reuse_probe");
  return "open";
}

/** The template as a fresh restore sees it: what a cleared database must equal again. */
export interface ReuseBaseline {
  catalogMark: string;
  session: SessionState;
  /** Tables the template already holds rows in, with those rows (JSON), a checksum of them and their pages. */
  seeded: Map<string, { checksum: string; rows: string; columns: string[]; pages: number }>;
  sequences: Map<string, string | null>;
  /**
   * Sequence name -> a table that owns it: an identity or serial column, or a column whose default
   * calls it without `OWNED BY` (`change_log.seq DEFAULT nextval('change_log_seq_seq')`, 0450).
   * A sequence only such a table's rows use goes back to the template's value with them.
   */
  sequenceOwners: Map<string, string>;
}

function checksumSql(table: string): string {
  return `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS checksum FROM ${table} t`;
}

/** Every seeded table's checksum in one round trip. */
async function readChecksums(client: ProbeClient, tables: readonly string[]): Promise<string[]> {
  if (!tables.length) return [];
  const row = (await client.query<Record<string, string>>(
    `SELECT ${tables.map((table, index) => `(${checksumSql(table)}) AS c${index}`).join(", ")}`)).rows[0]!;
  return tables.map((_, index) => row[`c${index}`]!);
}

/** Which of these tables hold a row, in one round trip. */
async function readNonEmpty(client: ProbeClient, tables: readonly string[]): Promise<string[]> {
  if (!tables.length) return [];
  const row = (await client.query<Record<string, boolean>>(
    `SELECT ${tables.map((table, index) => `EXISTS (SELECT FROM ${table}) AS e${index}`).join(", ")}`)).rows[0]!;
  return tables.filter((_, index) => row[`e${index}`]);
}

async function readUserTables(client: ProbeClient): Promise<UserTable[]> {
  return (await client.query<UserTable>(USER_TABLES_SQL)).rows;
}

/** Tables a case could have written (they have pages) that the template holds no rows in. */
function unseededWithPages(tables: readonly UserTable[], baseline: ReuseBaseline): string[] {
  return tables.filter((table) => table.written && !baseline.seeded.has(table.name)).map((table) => table.name);
}

/** Tables bigger than a fresh restore's planner sees them (see `UserTable`). */
function pastFreshPages(tables: readonly UserTable[], baseline: ReuseBaseline): string[] {
  return tables.filter((table) => table.pages > Math.max(table.assumedPages, baseline.seeded.get(table.name)?.pages ?? 0))
    .map((table) => table.name);
}

async function readSession(client: ProbeClient): Promise<SessionState> {
  return (await client.query<SessionState>(SESSION_SQL)).rows[0]!;
}

async function readCatalogMark(client: ProbeClient): Promise<string> {
  return (await client.query<{ mark: string }>(CATALOG_MARK_SQL)).rows[0]!.mark;
}

async function readSequences(client: ProbeClient): Promise<Map<string, string | null>> {
  const rows = (await client.query<{ name: string; value: string | null }>(SEQUENCES_SQL)).rows;
  return new Map(rows.map((row) => [row.name, row.value]));
}

/** Read from a database fresh from the template, before any case touches it. */
export async function readReuseBaseline(client: ProbeClient): Promise<ReuseBaseline> {
  const tables = await readUserTables(client);
  const seeded = new Map<string, { checksum: string; rows: string; columns: string[]; pages: number }>();
  for (const { name, written, pages } of tables) {
    if (!written) continue;
    const { checksum } = (await client.query<{ checksum: string }>(checksumSql(name))).rows[0]!;
    const { rows } = (await client.query<{ rows: string }>(`SELECT coalesce(json_agg(t), '[]')::text AS rows FROM ${name} t`)).rows[0]!;
    const columns = (await client.query<{ column: string }>(
      `SELECT quote_ident(attname) AS column FROM pg_attribute
       WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`, [name])).rows.map((row) => row.column);
    seeded.set(name, { checksum, rows, columns, pages });
  }
  const owners = (await client.query<{ sequence: string; owner: string }>(`
    SELECT format('%I.%I', sn.nspname, s.relname) AS sequence, d.refobjid::regclass::text AS owner
    FROM pg_depend d
    JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
    UNION ALL
    SELECT format('%I.%I', sn.nspname, s.relname), ad.adrelid::regclass::text
    FROM pg_depend d
    JOIN pg_attrdef ad ON ad.oid = d.objid
    JOIN pg_class s ON s.oid = d.refobjid AND s.relkind = 'S'
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    WHERE d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'n'`)).rows;
  return {
    catalogMark: await readCatalogMark(client),
    session: await readSession(client),
    seeded,
    sequences: await readSequences(client),
    sequenceOwners: new Map(owners.map((row) => [row.sequence, row.owner])),
  };
}

export type ReuseCounts = Record<string, number>;

export interface ReuseVerdict {
  counts: ReuseCounts;
  /** The catalog mark to check the next case against (the one it was handed with); null: discard the database. */
  catalogMark: string | null;
}

/**
 * Reclaim a database a case is done with for the next case (see the file comment). `catalogMark`
 * is the one it was handed over with: the baseline's (a clean moves no catalog row).
 */
export async function reclaimDatabase(
  client: ProbeClient,
  baseline: ReuseBaseline,
  options: {
    caseFailed: boolean;
    catalogMark: string;
    selfCheck: boolean;
    measure: <T>(phase: string, work: () => Promise<T>) => Promise<T>;
  },
): Promise<ReuseVerdict> {
  const counts: ReuseCounts = { probed: 1 };
  const drop = (reason: string) => { counts[`drop.${reason}`] = 1; };
  const dropped = () => Object.keys(counts).some((key) => key.startsWith("drop."));
  try {
    if (options.caseFailed) drop("caseFailed");
    // DISCARD ALL is refused inside a transaction block.
    const outside = await options.measure("reuseCheck", async () => {
      const transaction = await transactionState(client);
      if (transaction === "none") return true;
      drop(transaction === "open" ? "openTransaction" : "abortedTransaction");
      return false;
    });
    if (!outside) return { counts, catalogMark: null };

    await options.measure("reuseCheck", async () => {
      const left = await readSession(client);
      const before = new Set(baseline.session.settings.split(",").filter(Boolean));
      const after = new Set(left.settings.split(",").filter(Boolean));
      for (const name of after) if (!before.has(name)) counts[`setting.${name}`] = 1;
      for (const name of before) if (!after.has(name)) counts[`settingGone.${name}`] = 1;
      if (lastingSettings(left.settings) !== lastingSettings(baseline.session.settings)) counts["discarded.sessionSettings"] = 1;
      if (left.listening > baseline.session.listening) counts["discarded.listening"] = 1;
      if (left.prepared !== baseline.session.prepared) counts["discarded.preparedStatements"] = 1;
      if (left.cursors > baseline.session.cursors) counts["discarded.cursors"] = 1;
      if (left.advisory > baseline.session.advisory) counts["discarded.advisoryLocks"] = 1;
      // DISCARD ALL drops them too, but a case that needs temp tables is not one to share a database with.
      if (left.temp_relations > baseline.session.temp_relations) drop("tempTables");
    });
    await options.measure("reuseDiscard", () => client.exec("DISCARD ALL"));
    await options.measure("reuseCheck", async () => {
      // What DISCARD ALL should have reset: anything left means it couldn't.
      const session = await readSession(client);
      if (lastingSettings(session.settings) !== lastingSettings(baseline.session.settings)) drop("sessionSettings");
      if (session.listening > baseline.session.listening) drop("listening");
      if (session.prepared !== baseline.session.prepared) drop("preparedStatements");
      if (session.cursors > baseline.session.cursors) drop("cursors");
      if (session.advisory > baseline.session.advisory) drop("advisoryLocks");
      if (session.temp_relations > baseline.session.temp_relations) drop("tempTables");
      if (await readCatalogMark(client) !== options.catalogMark) drop("catalog");
    });
    if (dropped()) return { counts, catalogMark: null };

    if (!await clean(client, baseline, counts, options.measure)) return { counts, catalogMark: null };
    if (options.selfCheck && !await options.measure("reuseSelfCheck", () => selfCheck(client, baseline, options.catalogMark))) {
      counts.selfCheckFailed = 1;
      return { counts, catalogMark: null };
    }
    counts.reusable = 1;
    return { counts, catalogMark: options.catalogMark };
  } catch {
    counts.probeError = 1;
    return { counts, catalogMark: null };
  }
}

/**
 * Clear what the case wrote (see the file comment), timed in its parts (`reuseDelete`,
 * `reuseSeeded`, `reuseSequences`; they don't overlap). False: a sequence no table owns moved, a
 * DELETE left rows, a seeded table didn't come back, or a table holds more dead pages than a fresh
 * restore's planner would see.
 */
async function clean(
  client: ProbeClient,
  baseline: ReuseBaseline,
  counts: ReuseCounts,
  measure: <T>(phase: string, work: () => Promise<T>) => Promise<T>,
): Promise<boolean> {
  const deadPages = (names: readonly string[]) => {
    for (const name of names) {
      counts["drop.deadPages"] = 1;
      counts[`deadPages.${name}`] = 1;
    }
    return names.length > 0;
  };
  const { tables, candidates, written } = await measure("reuseDelete", async () => {
    const tables = await readUserTables(client);
    const candidates = unseededWithPages(tables, baseline);
    return { tables, candidates, written: await readNonEmpty(client, candidates) };
  });
  counts.writtenTables = written.length;
  // A DELETE neither grows nor shrinks a table: its pages now are its pages after the clean.
  if (deadPages(pastFreshPages(tables, baseline))) return false;
  // One transaction with triggers off (session_replication_role, local to it): no FK check or
  // action fires, so the DELETEs' order doesn't matter and nothing cascades into a seeded table, and
  // no change_log or guard trigger writes or refuses. Only a trigger or rule enabled ALWAYS still
  // fires (the schema has none); rows one kept are caught below.
  await client.exec("BEGIN");
  try {
    await measure("reuseDelete", async () => {
      await client.exec("SET LOCAL session_replication_role = replica");
      if (!written.length) return;
      await client.exec(written.map((table) => `DELETE FROM ${table};`).join("\n"));
      // Every table the case could have written must be empty now.
      for (const table of await readNonEmpty(client, candidates)) {
        counts["drop.rowsLeft"] = 1;
        counts[`rowsLeft.${table}`] = 1;
      }
    });
    await measure("reuseSeeded", async () => {
      const restored: string[] = [];
      const seededNames = [...baseline.seeded.keys()];
      const checksums = await readChecksums(client, seededNames);
      for (const [index, name] of seededNames.entries()) {
        const seeded = baseline.seeded.get(name)!;
        if (checksums[index] === seeded.checksum) continue;
        restored.push(name);
        // Only the rows that differ from the template's: each restore leaves that many dead rows
        // behind, not the whole table's (feature_flags: one row, not its 2 pages).
        const template = `json_populate_recordset(NULL::${name}, $1::json)`;
        await client.query(`DELETE FROM ${name} t WHERE t::text NOT IN (SELECT r::text FROM ${template} r)`, [seeded.rows]);
        if (seeded.columns.length) {
          const columns = seeded.columns.join(", ");
          await client.query(
            `INSERT INTO ${name} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${template} r WHERE r::text NOT IN (SELECT t::text FROM ${name} t)`,
            [seeded.rows]);
        }
      }
      counts.seededRestored = restored.length;
      if (!restored.length) return;
      // Rows compare as a set: a table without a unique key could keep a duplicate.
      const after = await readChecksums(client, restored);
      for (const [index, name] of restored.entries()) {
        if (after[index] === baseline.seeded.get(name)!.checksum) continue;
        counts["drop.seededRestore"] = 1;
        counts[`seededRestore.${name}`] = 1;
      }
      // The rows a restore wrote sit behind the ones it deleted.
      deadPages(pastFreshPages((await readUserTables(client)).filter((table) => restored.includes(table.name)), baseline));
    });
    await measure("reuseSequences", async () => {
      // A table's own sequences go back to the template's values (its rows are the template's again);
      // a sequence no table owns that moved means the next case would see different ids.
      for (const [name, value] of await readSequences(client)) {
        const expected = baseline.sequences.get(name) ?? null;
        if (value === expected) continue;
        if (!baseline.sequenceOwners.has(name)) {
          counts["drop.sequence"] = 1;
          counts[`sequence.${name}`] = 1;
          continue;
        }
        // Never called in the template: back to its own start value, not yet used.
        if (expected === null) {
          await client.query(`SELECT setval($1::text::regclass, (SELECT start_value FROM pg_sequences WHERE format('%I.%I', schemaname, sequencename) = $1::text), false)`, [name]);
        } else {
          await client.query("SELECT setval($1::regclass, $2::bigint, true)", [name, expected]);
        }
      }
    });
    await client.exec("COMMIT");
  } catch (error) {
    await client.exec("ROLLBACK").catch(() => {});
    throw error;
  }
  return !counts["drop.sequence"] && !counts["drop.rowsLeft"] && !counts["drop.deadPages"] && !counts["drop.seededRestore"];
}

/**
 * After clearing: nothing but the template's rows, the template's sequences, the template's schema
 * (`catalogMark`: the one the database was handed with), the template's planner sizes. A DELETE
 * leaves a table's pages, so the tables with pages the template has no rows in must hold none.
 */
export async function selfCheck(client: ProbeClient, baseline: ReuseBaseline, catalogMark = baseline.catalogMark): Promise<boolean> {
  const tables = await readUserTables(client);
  if (pastFreshPages(tables, baseline).length) return false;
  if ((await readNonEmpty(client, unseededWithPages(tables, baseline))).length) return false;
  const seededNames = [...baseline.seeded.keys()];
  const checksums = await readChecksums(client, seededNames);
  if (seededNames.some((name, index) => checksums[index] !== baseline.seeded.get(name)!.checksum)) return false;
  const sequences = await readSequences(client);
  for (const [name, value] of sequences) {
    if (value !== (baseline.sequences.get(name) ?? null)) return false;
  }
  return sequences.size === baseline.sequences.size && await readCatalogMark(client) === catalogMark;
}
