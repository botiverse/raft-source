import assert from "node:assert/strict";
import pg from "pg";
import { afterEach, test, vi } from "vitest";
import { closeDatabase, initDatabase, pingPrimaryAvailability } from "./index";

// #proj-deploy:#64: the availability ping behind /livez must not wait in the
// primary pool's queue. It runs on a one-connection pool of its own.
afterEach(async () => {
  vi.restoreAllMocks();
  await closeDatabase().catch(() => {});
});

test("the availability ping checks out from its own one-connection pool, not the primary pool", async () => {
  const pools: { max: number | undefined; min: number | undefined }[] = [];
  vi.spyOn(pg.Pool.prototype, "connect").mockImplementation(function (this: pg.Pool) {
    const options = (this as unknown as { options: { max?: number; min?: number } }).options;
    pools.push({ max: options.max, min: options.min });
    return Promise.resolve({ query: async () => ({ rows: [] }), release() {} } as unknown as pg.PoolClient) as never;
  });
  await initDatabase("postgres://user:pass@127.0.0.1:1/liveness_test", undefined, { log: () => {} });

  let checkedOut = false;
  await pingPrimaryAvailability(() => { checkedOut = true; });

  assert.equal(checkedOut, true);
  assert.deepEqual(pools, [{ max: 1, min: 1 }]);
});
