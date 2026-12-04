import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import type { RuntimeConfig } from "@botiverse/raft-shared";
import {
  AGENT_SECRET_KEY_ENV,
  openAgentRuntimeConfig,
  sealAgentRuntimeConfig,
} from "../src/services/agentSecretCrypto";
import {
  DEFAULT_BATCH_OPTIONS,
  REVERT_PRE_PHASE_3_REFUSAL,
  parseArgs,
  runBackfill,
  verify,
  type BatchOptions,
  type Queryable,
} from "./backfill-pi-to-pi-sdk";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

interface AgentRow {
  id: string;
  runtime: string;
  runtime_config: Record<string, unknown> | null;
  config_revision: number;
  deleted_at: Date | null;
  updated_at: Date;
}

async function setUp(): Promise<PGlite> {
  const client = new PGlite();
  await client.exec(`
    CREATE TABLE "agents" (
      "id" uuid PRIMARY KEY NOT NULL,
      "runtime" text NOT NULL DEFAULT 'claude',
      "runtime_config" jsonb,
      "config_revision" bigint NOT NULL DEFAULT 0,
      "deleted_at" timestamptz,
      "updated_at" timestamptz NOT NULL DEFAULT '2026-10-01T00:00:00Z'
    );
    CREATE TABLE "agent_migration_hosted_targets" (
      "migration_id" uuid PRIMARY KEY NOT NULL,
      "runtime_snapshot" jsonb
    );
  `);
  return client;
}

function opts(overrides: Partial<BatchOptions> = {}): BatchOptions {
  return {
    ...DEFAULT_BATCH_OPTIONS,
    log: () => undefined,
    ...overrides,
  };
}

async function loadAgents(client: PGlite): Promise<Map<string, AgentRow>> {
  const { rows } = await client.query<AgentRow>(
    `SELECT id::text, runtime, runtime_config, config_revision::int AS config_revision, deleted_at, updated_at
     FROM agents ORDER BY id`,
  );
  return new Map(rows.map((r) => [r.id, r]));
}

test("dry-run counts active, soft-deleted, and config-only pi rows without mutating data", async () => {
  const client = await setUp();
  const db = client as unknown as Queryable;
  const activePi = id(1);
  const activePiNullCfg = id(2);
  const deletedPi = id(3);
  const configOnlyAlreadyPiSdk = id(4);
  const configOnlyClaude = id(5);
  const builtin = id(6);
  const claude = id(7);

  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config, config_revision, deleted_at) VALUES
       ($1, 'pi', $8::jsonb, 3, NULL),
       ($2, 'pi', NULL, 1, NULL),
       ($3, 'pi', $9::jsonb, 2, '2026-11-01T00:00:00Z'),
       ($4, 'pi-sdk', $10::jsonb, 4, NULL),
       ($5, 'claude', $11::jsonb, 5, NULL),
       ($6, 'builtin', $12::jsonb, 6, NULL),
       ($7, 'claude', $13::jsonb, 7, NULL)`,
    [
      activePi,
      activePiNullCfg,
      deletedPi,
      configOnlyAlreadyPiSdk,
      configOnlyClaude,
      builtin,
      claude,
      JSON.stringify({ runtime: "pi", provider: { kind: "pi-builtin", providerId: "anthropic" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "builtin", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "claude" }),
    ],
  );

  const before = await loadAgents(client);
  const dry = await runBackfill(db, opts({ write: false, batchSize: 2 }));
  assert.equal(dry.direction, "forward");
  assert.equal(dry.completed, true);
  assert.equal(dry.scanned, 7);
  assert.deepEqual(dry.counts, {
    total: 5,
    activeRuntime: 2,
    deletedRuntime: 1,
    configOnly: 2,
  });

  const after = await loadAgents(client);
  assert.deepEqual(after, before);

  const preVerify = await verify(db);
  assert.deepEqual(
    preVerify.map((r) => [r.count, r.ok]),
    [[3, false], [4, false], [0, true]],
  );

  await client.close();
});

test("apply migrates legacy pi rows, preserves encrypted secrets byte-for-byte, bumps config_revision, and is idempotent", async () => {
  const client = await setUp();
  const db = client as unknown as Queryable;
  const cryptoEnv = { [AGENT_SECRET_KEY_ENV]: randomBytes(32).toString("base64") };

  const activePiSecretId = id(0x10);
  const activePiNullCfgId = id(0x11);
  const deletedPiId = id(0x12);
  const mismatchedPiSdkId = id(0x13);
  const mismatchedClaudeId = id(0x14);
  const builtinId = id(0x15);
  const alreadyPiSdkId = id(0x16);

  const plaintextPiConfig = {
    runtime: "pi",
    provider: {
      kind: "pi-builtin",
      providerId: "anthropic",
      apiKey: "sk-ant-live-secret-api-key-12345",
    },
    model: { kind: "preset", id: "claude-sonnet-4-5" },
    envVars: {
      EXTRA_TOKEN: "tok-secret-98765",
      PUBLIC_FLAG: "1",
    },
  } as unknown as RuntimeConfig;

  const sealedPiConfig = sealAgentRuntimeConfig(activePiSecretId, plaintextPiConfig, cryptoEnv);
  assert.ok(sealedPiConfig);
  const sealedApiKeyBefore = (sealedPiConfig as { provider?: { apiKey?: string } }).provider?.apiKey;
  const sealedExtraTokenBefore = (sealedPiConfig as { envVars?: Record<string, string> }).envVars?.EXTRA_TOKEN;
  assert.ok(sealedApiKeyBefore && sealedApiKeyBefore !== "sk-ant-live-secret-api-key-12345");
  assert.ok(sealedExtraTokenBefore && sealedExtraTokenBefore !== "tok-secret-98765");

  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config, config_revision, deleted_at, updated_at) VALUES
       ($1, 'pi', $8::jsonb, 10, NULL, '2026-10-05T12:00:00Z'),
       ($2, 'pi', NULL, 0, NULL, '2026-10-05T12:00:00Z'),
       ($3, 'pi', $9::jsonb, 4, '2026-11-10T00:00:00Z', '2026-10-05T12:00:00Z'),
       ($4, 'pi-sdk', $10::jsonb, 7, NULL, '2026-10-05T12:00:00Z'),
       ($5, 'claude', $11::jsonb, 2, NULL, '2026-10-05T12:00:00Z'),
       ($6, 'builtin', $12::jsonb, 9, NULL, '2026-10-05T12:00:00Z'),
       ($7, 'pi-sdk', $13::jsonb, 12, NULL, '2026-10-05T12:00:00Z')`,
    [
      activePiSecretId,
      activePiNullCfgId,
      deletedPiId,
      mismatchedPiSdkId,
      mismatchedClaudeId,
      builtinId,
      alreadyPiSdkId,
      JSON.stringify(sealedPiConfig),
      JSON.stringify({ runtime: "pi", provider: { kind: "pi-builtin", providerId: "google" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "builtin", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi-sdk", provider: { kind: "default" } }),
    ],
  );

  const first = await runBackfill(db, opts({ write: true, batchSize: 3 }));
  assert.equal(first.completed, true);
  assert.equal(first.scanned, 7);
  assert.deepEqual(first.counts, {
    total: 5,
    activeRuntime: 2,
    deletedRuntime: 1,
    configOnly: 2,
  });

  const rows = await loadAgents(client);

  // 1. Active Pi agent with encrypted secrets: runtime & runtime_config.runtime migrated,
  //    ciphertexts preserved byte-for-byte, still decryptable, config_revision +1, updated_at untouched.
  const migratedSecretRow = rows.get(activePiSecretId)!;
  assert.equal(migratedSecretRow.runtime, "pi-sdk");
  assert.equal(migratedSecretRow.runtime_config?.runtime, "pi-sdk");
  assert.equal(migratedSecretRow.config_revision, 11);
  assert.equal(migratedSecretRow.updated_at.toISOString(), "2026-10-05T12:00:00.000Z");
  const migratedProvider = migratedSecretRow.runtime_config?.provider as { apiKey?: string; providerId?: string };
  const migratedEnvVars = migratedSecretRow.runtime_config?.envVars as Record<string, string>;
  assert.equal(migratedProvider.apiKey, sealedApiKeyBefore);
  assert.equal(migratedEnvVars.EXTRA_TOKEN, sealedExtraTokenBefore);
  assert.equal(migratedProvider.providerId, "anthropic");

  const opened = openAgentRuntimeConfig(
    activePiSecretId,
    migratedSecretRow.runtime_config as unknown as RuntimeConfig,
    cryptoEnv,
  ) as { runtime?: string; provider?: { apiKey?: string }; envVars?: Record<string, string> };
  assert.equal(opened.runtime, "pi-sdk");
  assert.equal(opened.provider?.apiKey, "sk-ant-live-secret-api-key-12345");
  assert.equal(opened.envVars?.EXTRA_TOKEN, "tok-secret-98765");
  assert.equal(opened.envVars?.PUBLIC_FLAG, "1");

  // 2. Active Pi agent with NULL runtime_config: runtime migrated, runtime_config stays NULL.
  const nullCfgRow = rows.get(activePiNullCfgId)!;
  assert.equal(nullCfgRow.runtime, "pi-sdk");
  assert.equal(nullCfgRow.runtime_config, null);
  assert.equal(nullCfgRow.config_revision, 1);

  // 3. Soft-deleted Pi agent: also migrated so verify reports 0 legacy rows.
  const deletedRow = rows.get(deletedPiId)!;
  assert.equal(deletedRow.runtime, "pi-sdk");
  assert.equal(deletedRow.runtime_config?.runtime, "pi-sdk");
  assert.equal(deletedRow.config_revision, 5);
  assert.ok(deletedRow.deleted_at !== null);

  // 4. Mismatched pi-sdk + runtime_config.runtime='pi': runtime stays pi-sdk, config fixed.
  const mismatchedPiSdkRow = rows.get(mismatchedPiSdkId)!;
  assert.equal(mismatchedPiSdkRow.runtime, "pi-sdk");
  assert.equal(mismatchedPiSdkRow.runtime_config?.runtime, "pi-sdk");
  assert.equal(mismatchedPiSdkRow.config_revision, 8);

  // 5. Mismatched claude + stale runtime_config.runtime='pi': runtime stays claude (NOT clobbered!),
  //    stale runtime_config.runtime rewritten to pi-sdk.
  const mismatchedClaudeRow = rows.get(mismatchedClaudeId)!;
  assert.equal(mismatchedClaudeRow.runtime, "claude");
  assert.equal(mismatchedClaudeRow.runtime_config?.runtime, "pi-sdk");
  assert.equal(mismatchedClaudeRow.config_revision, 3);

  // 6. Untouched non-pi and already-migrated pi-sdk rows keep their exact config_revision.
  assert.equal(rows.get(builtinId)!.runtime, "builtin");
  assert.equal(rows.get(builtinId)!.config_revision, 9);
  assert.equal(rows.get(alreadyPiSdkId)!.runtime, "pi-sdk");
  assert.equal(rows.get(alreadyPiSdkId)!.config_revision, 12);

  // Verification passes (all 0).
  const postVerify = await verify(db);
  assert.deepEqual(
    postVerify.map((r) => [r.count, r.ok]),
    [[0, true], [0, true], [0, true]],
  );

  // Re-running --apply is a strict no-op and does not bump config_revision again.
  const second = await runBackfill(db, opts({ write: true, batchSize: 3 }));
  assert.equal(second.completed, true);
  assert.deepEqual(second.counts, {
    total: 0,
    activeRuntime: 0,
    deletedRuntime: 0,
    configOnly: 0,
  });
  const afterSecond = await loadAgents(client);
  assert.deepEqual(afterSecond, rows);

  await client.close();
});

test("revert flips pi-sdk back to pi with dry-run, apply, verify, ciphertext preservation, untouched runtime_snapshot, and idempotency", async () => {
  const client = await setUp();
  const db = client as unknown as Queryable;
  const cryptoEnv = { [AGENT_SECRET_KEY_ENV]: randomBytes(32).toString("base64") };

  const activePiSdkId = id(0x20);
  const activePiSdkNullCfgId = id(0x21);
  const deletedPiSdkId = id(0x22);
  const configOnlyClaudeId = id(0x23);
  const alreadyPiId = id(0x24);
  const builtinId = id(0x25);

  const sealedPiSdkConfig = sealAgentRuntimeConfig(
    activePiSdkId,
    {
      runtime: "pi-sdk",
      provider: {
        kind: "pi-builtin",
        providerId: "openai",
        apiKey: "sk-proj-revert-secret-999",
      },
      envVars: { SECRET_KEY: "secret-val-abc" },
    } as unknown as RuntimeConfig,
    cryptoEnv,
  );
  assert.ok(sealedPiSdkConfig);
  const sealedApiKeyBefore = (sealedPiSdkConfig as { provider?: { apiKey?: string } }).provider?.apiKey;
  const sealedEnvBefore = (sealedPiSdkConfig as { envVars?: Record<string, string> }).envVars?.SECRET_KEY;

  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config, config_revision, deleted_at, updated_at) VALUES
       ($1, 'pi-sdk', $7::jsonb, 11, NULL, '2026-10-06T00:00:00Z'),
       ($2, 'pi-sdk', NULL, 2, NULL, '2026-10-06T00:00:00Z'),
       ($3, 'pi-sdk', $8::jsonb, 5, '2026-11-12T00:00:00Z', '2026-10-06T00:00:00Z'),
       ($4, 'claude', $9::jsonb, 3, NULL, '2026-10-06T00:00:00Z'),
       ($5, 'pi', $10::jsonb, 4, NULL, '2026-10-06T00:00:00Z'),
       ($6, 'builtin', $11::jsonb, 6, NULL, '2026-10-06T00:00:00Z')`,
    [
      activePiSdkId,
      activePiSdkNullCfgId,
      deletedPiSdkId,
      configOnlyClaudeId,
      alreadyPiId,
      builtinId,
      JSON.stringify(sealedPiSdkConfig),
      JSON.stringify({ runtime: "pi-sdk", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi-sdk", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "pi", provider: { kind: "default" } }),
      JSON.stringify({ runtime: "builtin", provider: { kind: "default" } }),
    ],
  );

  // In-flight hosted migration snapshot with pi-sdk must NEVER be mutated by revert,
  // and must be flagged by revert verify.
  await client.query(
    `INSERT INTO agent_migration_hosted_targets (migration_id, runtime_snapshot) VALUES
       ($1, '{"runtime":"pi-sdk","model":"default"}'::jsonb)`,
    [id(0x910)],
  );

  // 1. Revert dry-run counts without mutating.
  const before = await loadAgents(client);
  const dry = await runBackfill(db, opts({ direction: "revert", write: false, batchSize: 2 }));
  assert.equal(dry.direction, "revert");
  assert.equal(dry.completed, true);
  assert.equal(dry.scanned, 6);
  assert.deepEqual(dry.counts, {
    total: 4,
    activeRuntime: 2,
    deletedRuntime: 1,
    configOnly: 1,
  });
  assert.deepEqual(await loadAgents(client), before);

  // 2. Revert apply flips pi-sdk -> pi, bumps config_revision, preserves secrets & updated_at, leaves runtime_snapshot alone.
  const applied = await runBackfill(db, opts({ direction: "revert", write: true, batchSize: 2 }));
  assert.equal(applied.direction, "revert");
  assert.equal(applied.completed, true);
  assert.deepEqual(applied.counts, {
    total: 4,
    activeRuntime: 2,
    deletedRuntime: 1,
    configOnly: 1,
  });

  const rows = await loadAgents(client);
  const revertedSecret = rows.get(activePiSdkId)!;
  assert.equal(revertedSecret.runtime, "pi");
  assert.equal(revertedSecret.runtime_config?.runtime, "pi");
  assert.equal(revertedSecret.config_revision, 12);
  assert.equal(revertedSecret.updated_at.toISOString(), "2026-10-06T00:00:00.000Z");
  assert.equal((revertedSecret.runtime_config?.provider as { apiKey?: string }).apiKey, sealedApiKeyBefore);
  assert.equal((revertedSecret.runtime_config?.envVars as Record<string, string>).SECRET_KEY, sealedEnvBefore);

  const opened = openAgentRuntimeConfig(
    activePiSdkId,
    revertedSecret.runtime_config as unknown as RuntimeConfig,
    cryptoEnv,
  ) as { runtime?: string; provider?: { apiKey?: string }; envVars?: Record<string, string> };
  assert.equal(opened.runtime, "pi");
  assert.equal(opened.provider?.apiKey, "sk-proj-revert-secret-999");
  assert.equal(opened.envVars?.SECRET_KEY, "secret-val-abc");

  assert.equal(rows.get(activePiSdkNullCfgId)!.runtime, "pi");
  assert.equal(rows.get(activePiSdkNullCfgId)!.runtime_config, null);
  assert.equal(rows.get(activePiSdkNullCfgId)!.config_revision, 3);

  assert.equal(rows.get(deletedPiSdkId)!.runtime, "pi");
  assert.equal(rows.get(deletedPiSdkId)!.runtime_config?.runtime, "pi");
  assert.equal(rows.get(deletedPiSdkId)!.config_revision, 6);

  assert.equal(rows.get(configOnlyClaudeId)!.runtime, "claude");
  assert.equal(rows.get(configOnlyClaudeId)!.runtime_config?.runtime, "pi");
  assert.equal(rows.get(configOnlyClaudeId)!.config_revision, 4);

  assert.equal(rows.get(alreadyPiId)!.config_revision, 4);
  assert.equal(rows.get(builtinId)!.config_revision, 6);

  // runtime_snapshot untouched and flagged by revert verify (check c).
  const snapBefore = await client.query<{ runtime_snapshot: { runtime: string } }>(
    `SELECT runtime_snapshot FROM agent_migration_hosted_targets WHERE migration_id = $1`,
    [id(0x910)],
  );
  assert.equal(snapBefore.rows[0]!.runtime_snapshot.runtime, "pi-sdk");

  const verifyWithSnap = await verify(db, undefined, "revert");
  assert.deepEqual(
    verifyWithSnap.map((r) => [r.count, r.ok]),
    [[0, true], [0, true], [1, false]],
  );

  // Once snapshot clears, revert verify passes completely.
  await client.query(`UPDATE agent_migration_hosted_targets SET runtime_snapshot = NULL WHERE migration_id = $1`, [id(0x910)]);
  const verifyClean = await verify(db, undefined, "revert");
  assert.deepEqual(
    verifyClean.map((r) => [r.count, r.ok]),
    [[0, true], [0, true], [0, true]],
  );

  // Re-running revert apply is idempotent (0 updates, no config_revision bump).
  const again = await runBackfill(db, opts({ direction: "revert", write: true, batchSize: 2 }));
  assert.equal(again.counts.total, 0);
  assert.deepEqual(await loadAgents(client), rows);

  await client.close();
});

test("handles edge runtime_config shapes, empty table, exact batch multiple, and hosted migration revert snapshot verify", async () => {
  const client = await setUp();
  const db = client as unknown as Queryable;

  // Empty table completes cleanly.
  const empty = await runBackfill(db, opts({ write: true, batchSize: 2 }));
  assert.equal(empty.completed, true);
  assert.equal(empty.batches, 0);
  assert.equal(empty.scanned, 0);
  assert.equal(empty.lastId, null);

  // Exact multiple of batchSize (6 rows, batchSize 2) + edge runtime_config shapes.
  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config, config_revision) VALUES
       ($1, 'pi', 'null'::jsonb, 1),
       ($2, 'pi', '["unexpected"]'::jsonb, 2),
       ($3, 'pi', '{}'::jsonb, 3),
       ($4, 'pi', '{"runtime":null}'::jsonb, 4),
       ($5, 'pi', '{"runtime":"claude"}'::jsonb, 5),
       ($6, 'pi', '{"runtime":"pi"}'::jsonb, 6)`,
    [id(1), id(2), id(3), id(4), id(5), id(6)],
  );

  // In-flight hosted migration whose revert snapshot still records runtime='pi'.
  await client.query(
    `INSERT INTO agent_migration_hosted_targets (migration_id, runtime_snapshot) VALUES
       ($1, '{"runtime":"pi","model":"default"}'::jsonb),
       ($2, NULL),
       ($3, '{"runtime":"pi-sdk","model":"default"}'::jsonb)`,
    [id(0x901), id(0x902), id(0x903)],
  );

  const res = await runBackfill(db, opts({ write: true, batchSize: 2 }));
  assert.equal(res.completed, true);
  assert.equal(res.batches, 3);
  assert.equal(res.scanned, 6);
  assert.equal(res.counts.total, 6);

  const rows = await loadAgents(client);
  assert.equal(rows.get(id(1))!.runtime, "pi-sdk");
  assert.equal(rows.get(id(2))!.runtime, "pi-sdk");
  assert.deepEqual(rows.get(id(2))!.runtime_config, ["unexpected"]);
  assert.equal(rows.get(id(3))!.runtime, "pi-sdk");
  assert.deepEqual(rows.get(id(3))!.runtime_config, {});
  assert.equal(rows.get(id(4))!.runtime, "pi-sdk");
  assert.deepEqual(rows.get(id(4))!.runtime_config, { runtime: null });
  assert.equal(rows.get(id(5))!.runtime, "pi-sdk");
  assert.deepEqual(rows.get(id(5))!.runtime_config, { runtime: "claude" });
  assert.equal(rows.get(id(6))!.runtime, "pi-sdk");
  assert.deepEqual(rows.get(id(6))!.runtime_config, { runtime: "pi-sdk" });

  // verify() flags the in-flight hosted migration snapshot with runtime='pi'.
  const verifyWithSnapshot = await verify(db);
  assert.deepEqual(
    verifyWithSnapshot.map((r) => [r.count, r.ok]),
    [[0, true], [0, true], [1, false]],
  );

  // Once the hosted migration completes and clears runtime_snapshot, verify() passes.
  await client.query(`UPDATE agent_migration_hosted_targets SET runtime_snapshot = NULL WHERE migration_id = $1`, [id(0x901)]);
  const verifyClean = await verify(db);
  assert.deepEqual(
    verifyClean.map((r) => [r.count, r.ok]),
    [[0, true], [0, true], [0, true]],
  );

  await client.close();
});

test("supports resumable passes via --max-batches, --start-after, and mid-run shouldStop() (including revert resume hint)", async () => {
  const client = await setUp();
  const db = client as unknown as Queryable;

  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config) VALUES
       ($1, 'pi', '{"runtime":"pi"}'::jsonb),
       ($2, 'pi', '{"runtime":"pi"}'::jsonb),
       ($3, 'pi', '{"runtime":"pi"}'::jsonb),
       ($4, 'claude', '{"runtime":"claude"}'::jsonb),
       ($5, 'pi', '{"runtime":"pi"}'::jsonb)`,
    [id(1), id(2), id(3), id(4), id(5)],
  );

  const logs: string[] = [];
  const firstPass = await runBackfill(
    db,
    opts({
      write: true,
      batchSize: 2,
      maxBatches: 1,
      log: (line) => logs.push(line),
    }),
  );
  assert.equal(firstPass.completed, false);
  assert.equal(firstPass.batches, 1);
  assert.equal(firstPass.lastId, id(2));
  assert.ok(logs.some((l) => l.includes(`[PI_TO_PI_SDK_BACKFILL_RESUME] --apply --start-after ${id(2)}`)));

  // Resume and trigger shouldStop() after 1 batch.
  let seenBatches = 0;
  const stopLogs: string[] = [];
  const secondPass = await runBackfill(
    db,
    opts({
      write: true,
      batchSize: 1,
      startAfter: firstPass.lastId,
      shouldStop: () => seenBatches >= 1,
      log: (line) => {
        stopLogs.push(line);
        if (line.includes("PI_TO_PI_SDK_BACKFILL_PROGRESS")) seenBatches += 1;
      },
      progressEvery: 1,
    }),
  );
  assert.equal(secondPass.completed, false);
  assert.equal(secondPass.batches, 1);
  assert.equal(secondPass.lastId, id(3));
  assert.ok(stopLogs.some((l) => l.includes(`[PI_TO_PI_SDK_BACKFILL_RESUME] --apply --start-after ${id(3)}`)));

  // Final pass finishes the remaining rows.
  const thirdPass = await runBackfill(
    db,
    opts({
      write: true,
      batchSize: 2,
      startAfter: secondPass.lastId,
    }),
  );
  assert.equal(thirdPass.completed, true);
  assert.equal(thirdPass.scanned, 2);
  assert.equal(thirdPass.counts.total, 1);

  const verified = await verify(db);
  assert.equal(verified.every((r) => r.ok), true);

  // Partial revert pass emits a revert-qualified resume hint so operators cannot accidentally resume in forward mode.
  const revertLogs: string[] = [];
  const partialRevert = await runBackfill(
    db,
    opts({
      direction: "revert",
      write: true,
      batchSize: 2,
      maxBatches: 1,
      log: (line) => revertLogs.push(line),
    }),
  );
  assert.equal(partialRevert.completed, false);
  assert.ok(
    revertLogs.some((l) =>
      l.includes(`[PI_SDK_TO_PI_REVERT_BACKFILL_RESUME] --revert --apply --confirm-before-phase-3 --start-after ${id(2)}`),
    ),
  );

  await client.close();
});

test("retries retryable PostgreSQL errors, throws on exhaustion, and fails fast on non-retryable errors", async () => {
  const client = await setUp();
  const baseDb = client as unknown as Queryable;
  await client.query(
    `INSERT INTO agents (id, runtime, runtime_config) VALUES
       ($1, 'pi', '{"runtime":"pi"}'::jsonb),
       ($2, 'pi', '{"runtime":"pi"}'::jsonb)`,
    [id(1), id(2)],
  );

  // 1. Transient 55P03 succeeds on retry.
  let injected = false;
  const flakyDb: Queryable = {
    async query(text, params) {
      if (!injected && text.includes("FOR UPDATE")) {
        injected = true;
        throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
      }
      return baseDb.query(text, params);
    },
  };
  const retryLogs: string[] = [];
  const res = await runBackfill(
    flakyDb,
    opts({ write: true, batchSize: 1, maxBatches: 1, log: (l) => retryLogs.push(l) }),
  );
  assert.equal(res.completed, false);
  assert.equal(res.lastId, id(1));
  assert.ok(retryLogs.some((l) => l.includes("[PI_TO_PI_SDK_BACKFILL_RETRY]")));

  // 2. Non-retryable error fails immediately without retry and logs resume point.
  let nonRetryableCalls = 0;
  const brokenDb: Queryable = {
    async query(text, params) {
      if (text.includes("FOR UPDATE")) {
        nonRetryableCalls += 1;
        throw Object.assign(new Error("permission denied for table agents"), { code: "42501" });
      }
      return baseDb.query(text, params);
    },
  };
  const errLogs: string[] = [];
  await assert.rejects(
    runBackfill(
      brokenDb,
      opts({ write: true, batchSize: 1, startAfter: id(1), maxAttempts: 3, log: (l) => errLogs.push(l) }),
    ),
    /permission denied/,
  );
  assert.equal(nonRetryableCalls, 1);
  assert.ok(errLogs.some((l) => l.includes(`[PI_TO_PI_SDK_BACKFILL_RESUME] --apply --start-after ${id(1)}`)));

  // 3. Exhausted retries throw.
  let exhaustedCalls = 0;
  const alwaysLockedDb: Queryable = {
    async query(text, params) {
      if (text.includes("FOR UPDATE")) {
        exhaustedCalls += 1;
        throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      }
      return baseDb.query(text, params);
    },
  };
  await assert.rejects(
    runBackfill(alwaysLockedDb, opts({ write: true, batchSize: 1, startAfter: id(1), maxAttempts: 1 })),
    /lock timeout/,
  );
  assert.equal(exhaustedCalls, 1);

  await client.close();
});

test("parseArgs validates forward/revert modes, pre-Phase-3 refusal gate, pnpm separator, strict integers, bounds, and rejects conflicts", () => {
  assert.deepEqual(parseArgs([]), {
    direction: "forward",
    mode: "dry-run",
    confirmBeforePhase3: false,
    batchSize: 500,
    sleepMs: 0,
    startAfter: null,
    maxBatches: null,
    progressEvery: 20,
  });

  assert.deepEqual(
    parseArgs(["--", "--apply", "--batch", "200", "--sleep-ms", "25", "--start-after", id(9), "--max-batches", "3", "--progress-every", "5"]),
    {
      direction: "forward",
      mode: "apply",
      confirmBeforePhase3: false,
      batchSize: 200,
      sleepMs: 25,
      startAfter: id(9),
      maxBatches: 3,
      progressEvery: 5,
    },
  );

  // Revert dry-run and verify are read-only and do not require --confirm-before-phase-3.
  assert.deepEqual(parseArgs(["--revert"]), {
    direction: "revert",
    mode: "dry-run",
    confirmBeforePhase3: false,
    batchSize: 500,
    sleepMs: 0,
    startAfter: null,
    maxBatches: null,
    progressEvery: 20,
  });
  assert.equal(parseArgs(["--revert", "--verify"]).mode, "verify");
  assert.equal(parseArgs(["--revert", "--verify"]).direction, "revert");

  // Revert --apply refuses without --confirm-before-phase-3 with explicit pre-Phase-3 refusal text.
  assert.throws(
    () => parseArgs(["--revert", "--apply"]),
    (err: unknown) => err instanceof Error && err.message === REVERT_PRE_PHASE_3_REFUSAL,
  );
  assert.deepEqual(parseArgs(["--revert", "--apply", "--confirm-before-phase-3", "--sleep-ms", "20"]), {
    direction: "revert",
    mode: "apply",
    confirmBeforePhase3: true,
    batchSize: 500,
    sleepMs: 20,
    startAfter: null,
    maxBatches: null,
    progressEvery: 20,
  });

  // --confirm-before-phase-3 is rejected without --revert.
  assert.throws(() => parseArgs(["--apply", "--confirm-before-phase-3"]), /only valid with --revert/);

  assert.equal(parseArgs(["--verify"]).mode, "verify");
  assert.throws(() => parseArgs(["--dry-run", "--apply"]), /Conflicting mode flags/);
  assert.throws(() => parseArgs(["--apply", "--verify"]), /Conflicting mode flags/);
  assert.throws(() => parseArgs(["--batch"]), /--batch requires a value/);
  assert.throws(() => parseArgs(["--batch", ""]), /--batch must be 1..10000/);
  assert.throws(() => parseArgs(["--batch", "0"]), /--batch must be 1..10000/);
  assert.throws(() => parseArgs(["--sleep-ms", ""]), /--sleep-ms must be 0..60000/);
  assert.throws(() => parseArgs(["--sleep-ms", "-1"]), /--sleep-ms must be 0..60000/);
  assert.throws(() => parseArgs(["--start-after", "not-a-uuid"]), /--start-after must be an agent id/);
  assert.throws(() => parseArgs(["--max-batches", "0"]), /--max-batches must be a positive integer/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});
