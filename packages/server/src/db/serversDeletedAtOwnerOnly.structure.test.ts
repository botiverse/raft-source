// Server code never writes servers.deleted_at itself: closing a server is
// close_server(id), an owner function that sets it to the database clock
// (migration close_server_owner_function). The trigger that refuses the
// runtime role is proved in serversDeletedAtOwnerOnly.test.ts, but CI runs the
// database tests as the owner, so a code path that wrote the column would
// pass every test there and fail only in production, as slock_server_rw.
// This scan stands in for runtime-role coverage of the code: it fails when
// server source (src/, not tests) has
//   - a `deletedAt` key (or shorthand) in the `.set(...)` or `.values(...)` of a Drizzle
//     `.update(servers)` / `.insert(servers)` statement (onConflictDoUpdate's
//     `set` included),
//   - raw SQL `UPDATE servers` or `INSERT INTO servers` whose statement names
//     `deleted_at`.
// A values object built elsewhere and passed by name is not seen here.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";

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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `servers as alias` in this file's imports. */
const aliases = (text: string) => [...text.matchAll(/\bservers\s+as\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]!);

/**
 * The parts of a Drizzle statement that write values: from each `.set(` /
 * `.values(` / `.onConflictDoUpdate(` to the next `.where(` / `.returning(` /
 * `.onConflict…(`.
 */
function writtenParts(statement: string): string[] {
  const parts: string[] = [];
  for (const start of statement.matchAll(/\.(?:set|values|onConflictDoUpdate)\(/g)) {
    const rest = statement.slice(start.index! + start[0].length);
    const end = rest.search(/\.(?:where|returning|onConflict\w*)\(/);
    parts.push(end < 0 ? rest : rest.slice(0, end));
  }
  return parts;
}

test("server source does not write servers.deleted_at except through close_server", async () => {
  const findings: string[] = [];
  for (const file of await sourceFiles(SRC)) {
    const text = await readFile(file, "utf8");
    const relative = path.relative(SRC, file);
    const ref = `(?:[A-Za-z_$][\\w$]*\\.)?(?:${["servers", ...aliases(text)].map(escape).join("|")})`;
    const drizzleWrite = new RegExp(`\\.(?:update|insert)\\(\\s*${ref}\\s*\\)`);
    const rawWrite = /\b(?:UPDATE\s+(?:ONLY\s+)?|INSERT\s+INTO\s+)(?:"?public"?\.)?"?servers"?(?![\w"])|\b(?:UPDATE\s+(?:ONLY\s+)?|INSERT\s+INTO\s+)\$\{\s*(?:[A-Za-z_$][\w$]*\.)?servers\s*\}/i;
    for (const statement of text.split(";")) {
      if (drizzleWrite.test(statement) && writtenParts(statement).some((part) => /(?<![\w$.])deletedAt\s*[:,}]/.test(part))) {
        findings.push(`${relative}: Drizzle write of servers.deletedAt`);
      }
      if (rawWrite.test(statement) && /\bdeleted_at\b/.test(statement)) findings.push(`${relative}: raw SQL write naming servers.deleted_at`);
    }
  }
  assert.deepEqual(findings, [],
    "only the owner function close_server sets servers.deleted_at (migration close_server_owner_function); call it as softDeleteServerInTransaction does");
});
