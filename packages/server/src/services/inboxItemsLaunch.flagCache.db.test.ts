/**
 * inboxItemsEnabled reads the inbox-items flag through the per-process flag
 * cache (R6-2, #proj-deploy:#41): every inbox call (`inbox check`, `read`,
 * `rows`, `dismiss`) asks it, so a cached answer saves its flag queries on
 * each one. A caller in its own transaction (`executor`) still reads it
 * uncached, and so do the wake paths that decide by it. Real rows (PGlite).
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, vi } from "vitest";
import { getDb } from "../db/index";
import { featureFlags } from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "./featureFlagService";
import { __setFlagReadCacheTtlForTests, forgetCachedFlags } from "./featureFlagReadCache";
import { INBOX_ITEMS_LAUNCH_AT_ENV, inboxItemsEnabled } from "./inboxItemsLaunch";

type PgliteLike = { query: (...args: unknown[]) => Promise<unknown> };

/** Runs `run` and returns its result with the SQL statements it sent. */
async function withQueries<T>(run: () => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const pg = (getDb() as unknown as { $client: PgliteLike }).$client;
  const originalQuery = pg.query.bind(pg);
  const sql: string[] = [];
  pg.query = ((...args: unknown[]) => {
    sql.push(String(args[0]));
    return originalQuery(...args);
  }) as PgliteLike["query"];
  try {
    return { result: await run(), sql };
  } finally {
    pg.query = originalQuery;
  }
}

beforeEach(() => {
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
  __setFlagReadCacheTtlForTests(30_000);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setFlagReadCacheTtlForTests(0);
});

test("the second inbox call within the TTL asks the database nothing for the flag", async ({ seed }) => {
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const server = await seed.server({ owner: await seed.human() });

  const first = await withQueries(() => inboxItemsEnabled(server.id));
  assert.equal(first.result, true);
  assert.ok(first.sql.length > 0, "the first call evaluates the flag");

  const second = await withQueries(() => inboxItemsEnabled(server.id));
  assert.equal(second.result, true);
  assert.deepEqual(second.sql, [], "cached: no flag query");
});

test("an answer is per server, and a forgotten flag is read again", async ({ seed }) => {
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const a = await seed.server({ owner: await seed.human() });
  const b = await seed.server({ owner: await seed.human() });
  await inboxItemsEnabled(a.id);

  const other = await withQueries(() => inboxItemsEnabled(b.id));
  assert.equal(other.result, true);
  assert.ok(other.sql.length > 0, "another server is its own answer");

  forgetCachedFlags([AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY]);
  const again = await withQueries(() => inboxItemsEnabled(a.id));
  assert.equal(again.result, true);
  assert.ok(again.sql.length > 0, "the change notifier's forget sends the next read to the database");
});

test("a caller in its own transaction reads the flag uncached", async ({ seed }) => {
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const server = await seed.server({ owner: await seed.human() });
  assert.equal(await inboxItemsEnabled(server.id), true, "cached on");

  // Turned off inside a transaction: that transaction's own read sees it; the cached answer does not.
  const seen = await getDb().transaction(async (tx) => {
    await tx.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY));
    return inboxItemsEnabled(server.id, tx);
  });
  assert.equal(seen, false, "evaluated inside the transaction, not from the cache");
  // Read paths may show the stale answer until the TTL or the change notifier's forget (intended).
  assert.equal(await inboxItemsEnabled(server.id), true, "the cache keeps its answer until the TTL or a forget");
});

test("off stays off, and without a launch time it is off whatever the cached flag says", async ({ seed }) => {
  const server = await seed.server({ owner: await seed.human() });
  assert.equal(await inboxItemsEnabled(server.id), false, "no flag: off");

  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  forgetCachedFlags([AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY]);
  assert.equal(await inboxItemsEnabled(server.id), true);
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "");
  assert.equal(await inboxItemsEnabled(server.id), false, "the launch time is read on every call, not cached");
});

test("a failed flag read reads as off and is not cached", async ({ seed }) => {
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const server = await seed.server({ owner: await seed.human() });
  const pg = (getDb() as unknown as { $client: PgliteLike }).$client;
  const originalQuery = pg.query.bind(pg);
  pg.query = (() => Promise.reject(new Error("database down"))) as PgliteLike["query"];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    assert.equal(await inboxItemsEnabled(server.id), false, "a failure reads as off");
  } finally {
    pg.query = originalQuery;
    vi.restoreAllMocks();
  }
  assert.equal(await inboxItemsEnabled(server.id), true, "the failure was not cached: the next call reads again");
});
