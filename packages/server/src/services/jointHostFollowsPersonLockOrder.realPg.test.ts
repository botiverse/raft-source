import { test } from "vitest";
import { getDb } from "../db";
import { openTestApp } from "../test/integration/app";
import { createSeed } from "../test/integration/seed";
import { installRisingWaveReadReferences } from "../test/risingWaveReadReference";
import { jointHostFollowsPersonConcurrency } from "../test/jointHostFollowsPersonConcurrency";
import { skipJointRealPg, withJointRealPgDatabase } from "../test/jointRealPgDatabase";

// PGlite cannot prove lock ordering. Runs in `test:joint-source-preview-real-pg`.
test.skipIf(skipJointRealPg)(
  "host authority from another server's copy serializes with the host's role change in both orders (#wg-rbac:#133)",
  async () => {
    await withJointRealPgDatabase("joint_host_follows", async (databaseUrl) => {
      installRisingWaveReadReferences();
      const app = await openTestApp(databaseUrl, 0);
      try {
        const db = getDb();
        await jointHostFollowsPersonConcurrency({ db, seed: createSeed(db) });
      } finally {
        await app.close();
      }
    });
  },
  90_000,
);
