import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "vitest";
import { RISINGWAVE_PUBLICATION_TABLES } from "../../../../scripts/dev/raftdev-risingwave-bootstrap";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// external_agent_card_origins and agent_credentials.delivered_to_agent_id
// (#raft-architecture:#64): a new, empty table and one nullable column with no
// default, behind a bounded lock wait; the header says how to reverse it.
const DRIZZLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");

test("external_agent_card_origins: waits at most 2 s for a lock, adds only an empty table and a nullable column, and names its reverse", async () => {
  const source = await readFile(path.join(DRIZZLE, "0904_external_agent_card_origins.sql"), "utf8");
  assert.match(source, /^-- Reverse: DROP TABLE "external_agent_card_origins";$/m);
  assert.match(source, /^--\s+ALTER TABLE "agent_credentials" DROP COLUMN "delivered_to_agent_id";$/m);
  const statements = source.replace(/^-- .*$/gm, "").split("--> statement-breakpoint").map((each) => each.trim()).filter(Boolean);
  assertBoundedLockTimeout(statements[0], "external_agent_card_origins", { maxMs: 2_000 });
  assert.match(statements[1]!, /^CREATE TABLE "external_agent_card_origins"/);
  // Last (Ray, #18647): its ACCESS EXCLUSIVE lock on agent_credentials is held only until the commit.
  assert.equal(statements.at(-1), 'ALTER TABLE "agent_credentials" ADD COLUMN "delivered_to_agent_id" uuid;', "nullable, no default, no foreign key: no rewrite, no scan; and last");
  // Nothing else touches an existing table but the new table's own foreign keys.
  for (const statement of statements.slice(2)) {
    assert.match(statement, /^(?:ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT|CREATE (?:UNIQUE )?INDEX "\w+" ON "external_agent_card_origins"|ALTER TABLE "agent_credentials" ADD COLUMN)/, statement);
  }
  assert.equal((RISINGWAVE_PUBLICATION_TABLES as readonly string[]).includes("external_agent_card_origins"), false);
});
