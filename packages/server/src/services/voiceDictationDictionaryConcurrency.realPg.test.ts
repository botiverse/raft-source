// Real multi-connection PostgreSQL concurrency proof for personal voice
// dictation dictionary 200-entry cap (#wg-live:#47).
//
// PGlite runs on a single connection and serializes transactions; this suite
// runs against a real multi-connection PostgreSQL instance to prove:
// 1. Two concurrent POST upserts racing for the 200th slot block on the user's
//    `user_voice_dictation_settings` row (`SELECT ... FOR UPDATE`), verified
//    directly via `pg_locks` (`NOT granted`), so strictly one wins (`created:
//    true`) and the other gets `dictionary_limit_reached` (DB count === 200).
// 2. Concurrent upserts of the same term (different casings) for a brand-new
//    user (no settings row yet) serialize cleanly with zero unique violations.
//
// Runs when VOICE_DICTATION_DICTIONARY_REAL_PG_URL (or
// CHANNEL_CONVERSION_REAL_PG_URL) is set, and fails without it when
// VOICE_DICTATION_DICTIONARY_REAL_PG_REQUIRED=1.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { closeDatabase, getDb, initDatabase } from "../db/index";
import { userVoiceDictationSettings, userVoiceDictationTerms, users } from "../db/schema";
import {
  getVoiceDictationDictionary,
  updateVoiceDictationDictionarySettings,
  upsertVoiceDictationDictionaryEntry,
} from "./voiceDictationDictionaryService";
import { fixturePasswordHash } from "../test/integration/credentials";
import { migrateRealPgTestDatabase } from "../test/integration/realPgMigrate";

const REAL_PG_URL =
  process.env.VOICE_DICTATION_DICTIONARY_REAL_PG_URL
  ?? process.env.CHANNEL_CONVERSION_REAL_PG_URL;
const REAL_PG_REQUIRED = process.env.VOICE_DICTATION_DICTIONARY_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitForLockWaiters(minCount: number): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const result = await getDb().execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
    if (Number((result.rows[0] as { n: number }).n) >= minCount) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`expected at least ${minCount} lock waiter(s) in pg_locks`);
}

test(
  "real PostgreSQL: concurrent dictionary upserts serialize on user_voice_dictation_settings FOR UPDATE and never exceed 200 entries",
  { skip: !(REAL_PG_URL || REAL_PG_REQUIRED), timeout: 120_000 },
  async () => {
    assert.ok(REAL_PG_URL, "VOICE_DICTATION_DICTIONARY_REAL_PG_URL (or CHANNEL_CONVERSION_REAL_PG_URL) is required");
    const databaseName = `slock_voice_dict_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);

    const dbUrl = new URL(REAL_PG_URL);
    dbUrl.pathname = `/${databaseName}`;

    try {
      const migrationClient = new pg.Client({ connectionString: dbUrl.toString() });
      await migrationClient.connect();
      try {
        await migrateRealPgTestDatabase(
          { client: migrationClient, connectionString: dbUrl.toString() },
          MIGRATIONS_FOLDER,
        );
      } finally {
        await migrationClient.end();
      }
      initDatabase(dbUrl.toString());
      const db = getDb();

      const passwordHash = await fixturePasswordHash("password123");
      const [userA] = await db.insert(users).values({
        email: `race-a-${randomUUID()}@raft.test`,
        name: `racea${randomUUID().slice(0, 8)}`,
        displayName: "Race A",
        passwordHash,
        emailVerified: true,
        profileSetupCompletedAt: new Date(),
      }).returning();

      const [userB] = await db.insert(users).values({
        email: `race-b-${randomUUID()}@raft.test`,
        name: `raceb${randomUUID().slice(0, 8)}`,
        displayName: "Race B",
        passwordHash,
        emailVerified: true,
        profileSetupCompletedAt: new Date(),
      }).returning();

      // 1. Pre-fill 199 entries for userA, then race 2 concurrent writers with an
      //    explicit barrier inside Tx 1 proving Tx 2 genuinely waits on FOR UPDATE.
      await db.insert(userVoiceDictationTerms).values(
        Array.from({ length: 199 }, (_, i) => ({
          id: randomUUID(),
          userId: userA!.id,
          term: `RealPgSeed_${String(i).padStart(3, "0")}`,
          normalizedTerm: `realpgseed_${String(i).padStart(3, "0")}`,
          source: "manual" as const,
        })),
      );

      const tx1Locked = deferred();
      const releaseTx1 = deferred();

      const tx1Promise = upsertVoiceDictationDictionaryEntry({
        userId: userA!.id,
        term: "ConcurrentWinner",
        afterLockAcquired: async () => {
          tx1Locked.resolve();
          await releaseTx1.promise;
        },
      });

      await tx1Locked.promise;

      const tx2Promise = upsertVoiceDictationDictionaryEntry({
        userId: userA!.id,
        term: "ConcurrentLoser",
      });

      // Prove Tx 2 is blocked waiting on Tx 1's per-user row lock in PostgreSQL.
      await waitForLockWaiters(1);
      releaseTx1.resolve();

      const [r1, r2] = await Promise.all([tx1Promise, tx2Promise]);
      assert.equal(r1.ok, true);
      if (r1.ok) assert.equal(r1.created, true);
      assert.deepEqual(r2, { ok: false, code: "dictionary_limit_reached", maxEntries: 200 });

      const userARows = await db
        .select({ id: userVoiceDictationTerms.id })
        .from(userVoiceDictationTerms)
        .where(eq(userVoiceDictationTerms.userId, userA!.id));
      assert.equal(userARows.length, 200);

      // 2. Brand-new userB (no settings row yet): 6 concurrent upserts of the same
      //    normalized term with different casings serialize cleanly with zero errors.
      const sameTermResults = await Promise.all([
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "ScopeDB" }),
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "scopedb" }),
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "SCOPEDB" }),
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "ScopeDb" }),
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "scopeDB" }),
        upsertVoiceDictationDictionaryEntry({ userId: userB!.id, term: "ScopeDB" }),
      ]);
      assert.equal(sameTermResults.filter((r) => r.ok && r.created).length, 1);
      assert.equal(sameTermResults.filter((r) => r.ok && !r.created).length, 5);

      const userBRows = await db
        .select({ id: userVoiceDictationTerms.id })
        .from(userVoiceDictationTerms)
        .where(eq(userVoiceDictationTerms.userId, userB!.id));
      assert.equal(userBRows.length, 1);

      // 3. Migration 0866 default (auto_learn_enabled = true) & server-side guard (#wg-live:#53):
      //    brand-new userC starts with { enabled: true, autoLearnEnabled: true }, accepts
      //    source='learned' (creating the settings row with DB default true), refuses
      //    source='learned' once turned off (both new and existing terms) while allowing
      //    manual writes, and accepts source='learned' again once re-enabled.
      const [userC] = await db.insert(users).values({
        email: `auto-learn-c-${randomUUID()}@raft.test`,
        name: `autolearnc${randomUUID().slice(0, 8)}`,
        displayName: "Auto Learn C",
        passwordHash,
        emailVerified: true,
        profileSetupCompletedAt: new Date(),
      }).returning();

      const freshDict = await getVoiceDictationDictionary(userC!.id);
      assert.deepEqual(freshDict.settings, { enabled: true, autoLearnEnabled: true });

      const learnedInitial = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "RealPgLearned",
        source: "learned",
      });
      assert.equal(learnedInitial.ok, true);
      if (learnedInitial.ok) {
        assert.equal(learnedInitial.created, true);
        assert.equal(learnedInitial.entry.source, "learned");
      }

      const [userCSettings] = await db
        .select()
        .from(userVoiceDictationSettings)
        .where(eq(userVoiceDictationSettings.userId, userC!.id));
      assert.ok(userCSettings, "settings row must be created with migration 0866 default");
      assert.equal(userCSettings.enabled, true);
      assert.equal(userCSettings.autoLearnEnabled, true);

      await updateVoiceDictationDictionarySettings({ userId: userC!.id, autoLearnEnabled: false });

      const learnedNewRefused = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "BlockedLearnedTerm",
        source: "learned",
      });
      assert.deepEqual(learnedNewRefused, { ok: false, code: "auto_learn_disabled" });

      const learnedUpdateRefused = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "REALPGLEARNED",
        source: "learned",
      });
      assert.deepEqual(learnedUpdateRefused, { ok: false, code: "auto_learn_disabled" });

      const manualWhileOff = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "ManualWhileOff",
        source: "manual",
      });
      assert.equal(manualWhileOff.ok, true);
      const omittedWhileOff = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "OmittedWhileOff",
      });
      assert.equal(omittedWhileOff.ok, true);

      const userCTermsWhileOff = await db
        .select()
        .from(userVoiceDictationTerms)
        .where(eq(userVoiceDictationTerms.userId, userC!.id));
      assert.equal(userCTermsWhileOff.length, 3);
      assert.equal(
        userCTermsWhileOff.find((r) => r.normalizedTerm === "realpglearned")?.term,
        "RealPgLearned",
        "blocked learned upsert must not mutate existing term casing",
      );

      await updateVoiceDictationDictionarySettings({ userId: userC!.id, autoLearnEnabled: true });
      const learnedReEnabled = await upsertVoiceDictationDictionaryEntry({
        userId: userC!.id,
        term: "ReEnabledLearned",
        source: "learned",
      });
      assert.equal(learnedReEnabled.ok, true);
      if (learnedReEnabled.ok) {
        assert.equal(learnedReEnabled.created, true);
        assert.equal(learnedReEnabled.entry.source, "learned");
      }
    } finally {
      await closeDatabase().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
      await admin.end().catch(() => {});
    }
  },
);
