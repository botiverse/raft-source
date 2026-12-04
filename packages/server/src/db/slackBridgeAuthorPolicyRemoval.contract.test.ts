import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Whole-tree check split out of slackBridgeControlPlaneMigration.test.ts (a
// 13 s PGlite file) so it runs on every PR by name (#triage:#571).
const SERVER_SRC = fileURLToPath(new URL("../", import.meta.url));
// The migration test seeds a legacy `slack-bridge-render-snapshot.v2` row on
// purpose; this file names the patterns it looks for.
const ALLOWED = new Set([
  fileURLToPath(import.meta.url),
  fileURLToPath(new URL("./slackBridgeControlPlaneMigration.test.ts", import.meta.url)),
]);

async function typescriptFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) return typescriptFiles(target);
    return entry.isFile() && entry.name.endsWith(".ts") ? [target] : [];
  }));
  return nested.flat();
}

test("Slack runtime source has no per-author policy compatibility seam", async () => {
  const hits: string[] = [];
  for (const file of await typescriptFiles(SERVER_SRC)) {
    if (ALLOWED.has(file)) continue;
    const source = await readFile(file, "utf8");
    if (/externalAuthorPolicies|ExternalAuthorPolicy|authorPolicy|consentRevision|slack-bridge-render-snapshot\.v[12]/u.test(source)) {
      hits.push(path.relative(SERVER_SRC, file));
    }
  }
  assert.deepEqual(hits, []);
});
