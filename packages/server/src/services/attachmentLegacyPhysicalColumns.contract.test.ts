import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Scans the whole server tree, so a change anywhere can break it: the
// `.contract.test.ts` name makes it run on every PR. The database checks for
// storage step 2c stay in attachmentLegacyPhysicalColumns.test.ts.

// Storage step 2c dropped these legacy copies from `attachments`; the
// physical metadata lives only on attachment_objects.
const LEGACY_COLUMNS = ["mime_type", "size_bytes", "storage_key", "thumbnail_key", "content_hash", "width", "height"] as const;

// The drizzle model does not declare the legacy columns, so TypeScript
// rejects them in query-builder code. Raw SQL is not typed: this scan names
// any source that still reads or writes them through an alias of
// `attachments`, which now fails at runtime because the columns are dropped.
// Migrations and migration tests (historical schemas) are out of scope.
const SERVER_ROOT = path.resolve(import.meta.dirname, "../..");
const SCAN_ROOTS = ["src", "scripts"];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|mjs|js|sql)$/.test(entry.name) ? [full] : [];
  });
}

export function legacyAttachmentColumnReferences(source: string): string[] {
  const aliases = new Set<string>(["attachments", "\"attachments\""]);
  const aliasPattern = /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:public\.)?"?attachments"?(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/gi;
  for (const match of source.matchAll(aliasPattern)) {
    const alias = match[1];
    if (alias && !/^(where|on|set|values|join|inner|left|order|group|limit|for|using|select|returning)$/i.test(alias)) {
      aliases.add(alias);
    }
  }
  const hits: string[] = [];
  for (const alias of aliases) {
    const escaped = alias.replace(/"/g, "\"?");
    const pattern = new RegExp(`(?<![\\w.])${escaped}\\."?(${LEGACY_COLUMNS.join("|")})\\b`, "g");
    for (const match of source.matchAll(pattern)) hits.push(`${alias.replace(/"/g, "")}.${match[1]}`);
  }
  const insertPattern = /INSERT\s+INTO\s+"?attachments"?\s*\(([^)]*)\)/gi;
  for (const match of source.matchAll(insertPattern)) {
    const columns = match[1]!.split(",").map((column) => column.trim().replace(/"/g, ""));
    for (const column of columns) {
      if ((LEGACY_COLUMNS as readonly string[]).includes(column)) hits.push(`INSERT INTO attachments (... ${column} ...)`);
    }
  }
  const updatePattern = /UPDATE\s+(?:public\.)?"?attachments"?(?:\s+(?:AS\s+)?[a-z_][a-z0-9_]*)?\s+SET\s+([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|`|$)/gi;
  for (const match of source.matchAll(updatePattern)) {
    for (const column of LEGACY_COLUMNS) {
      if (new RegExp(`(?:^|[\\s,"])${column}"?\\s*=`).test(match[1]!)) hits.push(`UPDATE attachments SET ${column}`);
    }
  }
  return hits;
}

test("the legacy-column scan finds raw SQL through an alias and in an INSERT column list", () => {
  assert.deepEqual(legacyAttachmentColumnReferences("SELECT a.mime_type FROM attachments a"), ["a.mime_type"]);
  assert.deepEqual(legacyAttachmentColumnReferences("SELECT p.width FROM attachments AS p"), ["p.width"]);
  assert.deepEqual(legacyAttachmentColumnReferences(`UPDATE "attachments" SET x = 1 WHERE "attachments"."storage_key" = $1`), ["attachments.storage_key"]);
  assert.deepEqual(legacyAttachmentColumnReferences("INSERT INTO attachments (id, content_hash) VALUES ($1, $2)"), ["INSERT INTO attachments (... content_hash ...)"]);
  assert.deepEqual(legacyAttachmentColumnReferences("UPDATE attachments SET filename = $1, thumbnail_key = $2 WHERE id = $3"), ["UPDATE attachments SET thumbnail_key"]);
  assert.deepEqual(legacyAttachmentColumnReferences("UPDATE attachment_objects SET thumbnail_key = $1"), []);
  assert.deepEqual(legacyAttachmentColumnReferences("SELECT o.mime_type FROM attachments a JOIN attachment_objects o ON o.id = a.object_id"), []);
});

test("no server source reads or writes the legacy physical columns of attachments", () => {
  const offenders: string[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(path.join(SERVER_ROOT, root))) {
      const relative = path.relative(SERVER_ROOT, file);
      if (/Migration\.test\.ts$|migration\d+.*\.test\.ts$/i.test(relative)) continue;
      if (relative === path.join("src", "services", "attachmentLegacyPhysicalColumns.contract.test.ts")) continue;
      for (const hit of legacyAttachmentColumnReferences(readFileSync(file, "utf8"))) offenders.push(`${relative}: ${hit}`);
    }
  }
  assert.deepEqual(offenders, []);
});
