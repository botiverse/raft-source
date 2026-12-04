import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "vitest";
import { RISINGWAVE_PUBLICATION_TABLES } from "../../../../scripts/dev/raftdev-risingwave-bootstrap";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// agent_worker_events (docs/contracts/worker-events.md): a new, empty table
// behind a bounded lock wait, and kept out of RisingWave CDC (design 12.3).
const DRIZZLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");

test("agent_worker_events: its migration waits at most 2 s for a lock and the table stays out of the RisingWave publication", async () => {
  const files = (await readdir(DRIZZLE)).filter((file) => file.endsWith(".sql"));
  const own = files.filter((file) => /^\d+_agent_worker_events\.sql$/.test(file));
  assert.equal(own.length, 1);
  const statements = (await readFile(path.join(DRIZZLE, own[0]!), "utf8")).replace(/^--.*$/gm, "").split("--> statement-breakpoint").map((each) => each.trim()).filter(Boolean);
  assertBoundedLockTimeout(statements[0], "agent_worker_events", { maxMs: 2_000 });
  assert.match(statements[1]!, /^CREATE TABLE "agent_worker_events"/);
  assert.equal((RISINGWAVE_PUBLICATION_TABLES as readonly string[]).includes("agent_worker_events"), false);
  for (const file of files) {
    const sql = (await readFile(path.join(DRIZZLE, file), "utf8")).replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(?:CREATE|ALTER)\s+PUBLICATION\b[^;]*agent_worker_events/i, `${file} must not publish agent_worker_events`);
  }
});
