import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "vitest";

// Isolate the service singleton, the KMS stub, and the PostgreSQL session roles.
test("shadow writes preserve legacy sends, forwards and edits before the schema exists", async () => {
  const server = fileURLToPath(new URL("../../", import.meta.url));
  await promisify(execFile)(process.execPath, [
    "--import", "@oxc-node/core/register", "scripts/fixtures/message-shadow-write.mjs",
  ], { cwd: server, timeout: 45_000 });
}, 50_000);
