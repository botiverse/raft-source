import assert from "node:assert/strict";
import { test } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

// patches/drizzle-orm@0.45.2.patch: PgDatabase builds `query` (one
// RelationalQueryBuilder per schema table) on first use instead of in its
// constructor, which every db.transaction() runs (#proj-deploy:#85).

function fakePool() {
  const statements: string[] = [];
  const client = {
    query(config: string | { text: string }) {
      statements.push(typeof config === "string" ? config : config.text);
      return Promise.resolve({ rows: [], fields: [], rowCount: 0, command: "SELECT" });
    },
    release() {},
  };
  class FakePool {
    connect() { return Promise.resolve(client); }
    query(config: string | { text: string }) { return client.query(config); }
  }
  return { pool: new FakePool(), statements };
}

test("a transaction does not build the relational query builders until tx.query is read", async () => {
  const { pool } = fakePool();
  const db = drizzle(pool as never, { schema });
  await db.transaction(async (tx) => {
    assert.equal((tx as unknown as { _queryBuilders: unknown })._queryBuilders, undefined);
  });
});

test("tx.query still runs relational queries inside the transaction", async () => {
  const { pool, statements } = fakePool();
  const db = drizzle(pool as never, { schema });
  await db.transaction(async (tx) => {
    assert.equal(tx.query.agents, tx.query.agents, "built once per transaction");
    await tx.query.agents.findFirst({ where: eq(schema.agents.id, "a"), columns: { id: true } });
  });
  assert.equal(statements.length, 3);
  assert.equal(statements[0], "begin");
  assert.match(statements[1], /from "agents"/);
  assert.equal(statements[2], "commit");
  assert.equal(Object.keys(db.query).length, Object.keys(db._.schema ?? {}).length);
  assert.equal(typeof db.query.agentScopes.findFirst, "function");
});
