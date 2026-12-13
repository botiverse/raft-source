import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { createSeed } from "../test/integration/seed";
import { createTestApp } from "../test/integration/app";
import { createJointRealPgPool, skipJointRealPg, withJointRealPgDatabase } from "../test/jointRealPgDatabase";
import { initDatabase, getDb, closeDatabase } from "../db";
import * as schema from "../db/schema";
import { primaryAvailabilityEnforced } from "../db/primaryAvailability";
import { accessTokenForTest } from "../test/integration/credentials";
import { historyReplicaMiddleware } from "../middleware/historyReplica";
import { runWithHistoryTransaction } from "../db/ambientTransaction";
import * as channelService from "../services/channelService";

import * as planService from "../services/planService";
import * as quoteService from "../services/quoteReplyService";
import * as personalHistory from "../services/personalMessageVisibility";
import { historyPrimaryBorrows } from "../db/historyReplicaMetrics";

test.skipIf(skipJointRealPg)("private channel history uses its own read-only checkout and fails closed", async () => {
  await withJointRealPgDatabase("history_replica", async url => {
    await initDatabase(url);
    const readonlyPool = createJointRealPgPool({ connectionString: url, max: 1, options: "-c default_transaction_read_only=on" });
    const db = drizzle(readonlyPool, { schema });
    const seed = createSeed(getDb());
    vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "true");
    let app: Awaited<ReturnType<typeof createTestApp>> | undefined;
    try {
      const viewer = await seed.human();
      const server = await seed.server({ owner: viewer });
      const channel = await seed.channel({ server, members: [viewer], visibility: "private" });
      const message = await seed.message({ channel, author: viewer, content: "private history fixture" });
      const token = await accessTokenForTest(viewer.id);
      const outsider = await seed.human();
      const refusedToken = await accessTokenForTest(outsider.id);

      let reads = 0;
      let eligible = true;
      const observed = vi.spyOn(historyPrimaryBorrows, "observe");
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const middleware = historyReplicaMiddleware({
        taskId: "test-task",
        primary: () => ({ fastFail: true, consecutiveProbeFailures: 3, firstFailedProbeAtMs: 1, lastProbeAtMs: Date.now() }),
        enforcementEnabled: primaryAvailabilityEnforced,
        fleet: async () => null,
        pool: {
          close: async () => {},
          read: async (_task, _primary, _fleet, read) => {
            if (!eligible) throw new Error("replica ineligible");
            reads++;
            return db.transaction(tx => runWithHistoryTransaction(tx, () => read(tx)), { accessMode: "read only" });
          },
        },
      });
      try {
        app = await createTestApp(0, { beforePrimaryRoutes: middleware });
        const path = `${app.baseUrl}/api/messages/channel/${channel.id}`;
        const get = () => fetch(path, { headers: { Authorization: `Bearer ${token}`, "X-Server-Id": server.id } });
        const first = await get();
        assert.equal(first.status, 200, await first.clone().text());
        assert.equal(first.headers.get("x-sync-horizon"), null);
        assert.equal((await first.json()).messages[0].id, message.id);
        for (const fail of [
          () => vi.spyOn(channelService, "canUserAccessChannel"),
          () => vi.spyOn(channelService, "getThreadSummaries"),
          () => vi.spyOn(planService, "getServerPlan"),
          () => vi.spyOn(quoteService, "attachResolvedInlineQuotesForViewer"),
          () => vi.spyOn(personalHistory, "personalTimelineWireRows"),
        ]) {
          const fault = fail().mockRejectedValueOnce(new Error("replica fault"));
          try {
            const failed = await get();
            assert.equal(failed.status, 503);
            assert.equal((await failed.json()).code, "primary_unavailable");
          } finally { fault.mockRestore(); }
        }
        const conflict = vi.spyOn(channelService, "getThreadSummaries")
          .mockRejectedValueOnce(Object.assign(new Error("recovery conflict"), { code: "40001" }));
        try {
          const refusal = await get();
          assert.equal(refusal.status, 503);
          assert.equal(refusal.headers.get("retry-after"), "1");
          assert.deepEqual(await refusal.json(), { code: "primary_unavailable",
            reason: "replica_conflict", error: "Channel history temporarily unavailable" });
        } finally { conflict.mockRestore(); }
        const credentialReads = reads;
        const agent = await fetch(path, { headers: { Authorization: "Bearer sk_agent_denied" } });
        assert.equal(agent.status, 503);
        assert.equal(reads, credentialReads, "agent credentials cannot enter the web history read");
        const unknownSession = await fetch(path, { headers: { Authorization: "Bearer invalid" } });
        assert.equal(unknownSession.status, 503);
        assert.equal((await fetch(path, { headers: { Authorization: `Bearer ${refusedToken}`, "X-Server-Id": server.id } })).status, 403);
        assert.equal((await fetch(path + "?token=" + encodeURIComponent(token), { headers: { Cookie: `token=${token}` } })).status, 503);
        eligible = false;
        assert.equal((await get()).status, 503);
        assert.deepEqual(observed.mock.calls, Array.from({ length: 12 }, () => [0]));
        const before = reads;
        vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "false");
        assert.equal((await get()).status, 200);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
        assert.equal(reads, before, "observe-only enforcement leaves history on its ordinary route");
      } finally {
        observed.mockRestore();
        process.off("unhandledRejection", onUnhandled);
      }
    } finally {
      await app?.close();
      await readonlyPool.end();
      await closeDatabase();
      vi.unstubAllEnvs();
    }
  });
}, 180_000);
