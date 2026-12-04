import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Whole-tree check split out of deviceAuth.api.test.ts (a 132 s file) so it
// runs on every PR by name (#triage:#572).
test("only retire-session verifies a token without its expiry", () => {
  const src = join(import.meta.dirname, "..");
  const users = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .filter((f) => readFileSync(join(src, f), "utf8").includes("verifyTokenSignatureIgnoringExpiry"))
    .map((f) => f.split("\\").join("/"))
    .sort();
  assert.deepEqual(users, ["middleware/auth.ts", "routes/computerRetireSession.ts"]);
});
