// #wg-apps-ux:#61 (Warden bf2b7542): `raft.mcp_account_unlink_only` makes deleting an MCP account keep its
// Connection (trigger managed_mcp_app_accounts_delete_credential). Only the backfill (and, in PR C, the
// old writes' mirror) may set it; anywhere else it would leave a secret behind its account. The escape
// goes when the old model's writes stop (#proj-apps:#142). Add a file here only with that review.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";

const SERVER_ROOT = path.resolve(__dirname, "../..");
const ALLOWED = new Set(["src/services/managedMcpAccountBackfill.ts"]);

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(full));
    else if (/\.(ts|js|mjs|sql)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("only the backfill sets raft.mcp_account_unlink_only", async () => {
  const setters: string[] = [];
  for (const dir of ["src", "scripts"]) {
    for (const file of await sourceFiles(path.join(SERVER_ROOT, dir))) {
      const text = await readFile(file, "utf8");
      if (/\bSET\b[^;\n]*mcp_account_unlink_only|set_config\([^)]*mcp_account_unlink_only/i.test(text)) {
        setters.push(path.relative(SERVER_ROOT, file));
      }
    }
  }
  assert.deepEqual(setters.sort(), [...ALLOWED].sort());
});
