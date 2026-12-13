// Server code never rewrites or erases an insert-only audit table
// (insertOnlyAuditTables.ts; migration audit_tables_insert_only).
//
// The grants guard (auditTablesInsertOnly.test.ts) proves slock_server_rw has
// no UPDATE, DELETE or TRUNCATE on these tables, but CI runs the database
// tests as the owner, so a code path that rewrites one would pass every test
// there and fail only in production, as the runtime role. This scan stands in
// for runtime-role coverage of the code: it fails when server source (src/,
// not tests) has, on a listed table,
//   - Drizzle `.update(<table>)` or `.delete(<table>)`,
//   - `.insert(<table>)...onConflictDoUpdate(...)` (an upsert rewrites),
//   - `.for("update" | "no key update" | "share" | "key share")` in a statement
//     that reads the table (row locks need UPDATE privilege),
//   - raw SQL `UPDATE`, `DELETE FROM`, `TRUNCATE` or `INSERT ... DO UPDATE`
//     naming it (by name or `${<table>}`).
// The runtime's own rewrites go through owner functions (`SELECT public.<fn>(...)`),
// which this does not match. A table named through `sql.identifier(...)` is
// not seen here; the closed-server purge, which does that, is exercised as the
// runtime in auditTablesInsertOnly.test.ts.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { is } from "drizzle-orm";
import { test } from "vitest";
import * as schema from "./schema";
import { INSERT_ONLY_AUDIT_TABLES, type InsertOnlyAuditTable } from "./insertOnlyAuditTables";

const SRC = path.resolve(__dirname, "..");

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...await sourceFiles(full));
    } else if (/\.(ts|mts|js|mjs)$/.test(entry.name) && !/\.test\.(ts|mts|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// Core does not import an app (scripts/ci/check-app-module-boundaries.ts), so
// app tables are named here and checked against the app's schema source text.
const APP_TABLE_EXPORTS: Partial<Record<InsertOnlyAuditTable, { file: string; exportName: string; declaration: RegExp }>> = {
  "app_artifacts.audit": {
    file: "apps/artifacts/schema.ts",
    exportName: "artifactAudit",
    declaration: /export const artifactAudit = appArtifacts\.table\(\s*"audit"/,
  },
};

/** The Drizzle export names of each listed table. */
async function drizzleNames(): Promise<Map<InsertOnlyAuditTable, string[]>> {
  const listed = new Set<string>(INSERT_ONLY_AUDIT_TABLES);
  const names = new Map<InsertOnlyAuditTable, string[]>();
  for (const [table, app] of Object.entries(APP_TABLE_EXPORTS) as [InsertOnlyAuditTable, NonNullable<(typeof APP_TABLE_EXPORTS)[InsertOnlyAuditTable]>][]) {
    const source = await readFile(path.join(SRC, app.file), "utf8");
    assert.match(source, app.declaration, `${table}: ${app.file} no longer declares ${app.exportName}`);
    names.set(table, [app.exportName]);
  }
  for (const module of [schema] as Record<string, unknown>[]) {
    for (const [exportName, value] of Object.entries(module)) {
      if (!is(value, PgTable)) continue;
      const config = getTableConfig(value);
      const qualified = `${config.schema ?? "public"}.${config.name}`;
      if (!listed.has(qualified)) continue;
      const table = qualified as InsertOnlyAuditTable;
      names.set(table, [...names.get(table) ?? [], exportName]);
    }
  }
  return names;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `name as alias` in this file's imports. */
function aliases(text: string, name: string): string[] {
  return [...text.matchAll(new RegExp(`\\b${escape(name)}\\s+as\\s+([A-Za-z_$][\\w$]*)`, "g"))].map((m) => m[1]!);
}

test("server source does not update, delete, upsert or row-lock an insert-only audit table", async () => {
  const names = await drizzleNames();
  for (const table of INSERT_ONLY_AUDIT_TABLES) {
    assert.ok(names.get(table)?.length, `${table} is listed but has no Drizzle table export in db/schema.ts or APP_TABLE_EXPORTS`);
  }

  const findings: string[] = [];
  for (const file of await sourceFiles(SRC)) {
    const text = await readFile(file, "utf8");
    const relative = path.relative(SRC, file);
    const statements = text.split(";");
    for (const table of INSERT_ONLY_AUDIT_TABLES) {
      const [tableSchema, tableName] = table.split(".") as [string, string];
      const vars = names.get(table)!.flatMap((name) => [name, ...aliases(text, name)]);
      // `foo`, `schema.foo`
      const ref = `(?:[A-Za-z_$][\\w$]*\\.)?(?:${vars.map(escape).join("|")})`;
      const sqlName = tableSchema === "public"
        ? `(?:"?public"?\\.)?"?${escape(tableName)}"?(?![\\w"])`
        : `"?${escape(tableSchema)}"?\\."?${escape(tableName)}"?(?![\\w"])`;
      const sqlTarget = `(?:${sqlName}|\\$\\{\\s*${ref}\\s*\\})`;
      const checks: Array<[string, RegExp]> = [
        ["Drizzle .update", new RegExp(`\\.update\\(\\s*${ref}\\s*\\)`)],
        ["Drizzle .delete", new RegExp(`\\.delete\\(\\s*${ref}\\s*\\)`)],
        ["raw UPDATE", new RegExp(`\\bUPDATE\\s+(?:ONLY\\s+)?${sqlTarget}`, "i")],
        ["raw DELETE FROM", new RegExp(`\\bDELETE\\s+FROM\\s+(?:ONLY\\s+)?${sqlTarget}`, "i")],
        ["raw TRUNCATE", new RegExp(`\\bTRUNCATE\\s+(?:TABLE\\s+)?(?:ONLY\\s+)?${sqlTarget}`, "i")],
      ];
      for (const [what, pattern] of checks) {
        if (pattern.test(text)) findings.push(`${relative}: ${what} on ${table}`);
      }
      const insert = new RegExp(`\\.insert\\(\\s*${ref}\\s*\\)`);
      const rawInsert = new RegExp(`\\bINSERT\\s+INTO\\s+${sqlTarget}`, "i");
      const reads = new RegExp(`\\.(?:from|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin)\\(\\s*${ref}\\s*[,)]`);
      for (const statement of statements) {
        if (insert.test(statement) && /\.onConflictDoUpdate\(/.test(statement)) findings.push(`${relative}: onConflictDoUpdate on ${table}`);
        if (rawInsert.test(statement) && /\bDO\s+UPDATE\b/i.test(statement)) findings.push(`${relative}: raw INSERT ... DO UPDATE on ${table}`);
        if (reads.test(statement) && /\.for\(\s*["'`](?:update|no key update|share|key share)["'`]/.test(statement)) {
          findings.push(`${relative}: row lock (.for) on a read of ${table}`);
        }
      }
    }
  }
  assert.deepEqual(findings, [],
    "insert-only audit tables (insertOnlyAuditTables.ts): the runtime role cannot rewrite, erase or lock their rows; use an owner SECURITY DEFINER function (docs/development/migration-numbering.md)");
});
