import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  assertSafePlaintextRolePassword,
  buildDirectCdcDatabaseUrl,
  buildPaddedCreateCdcRoleStatement,
  type CdcRoleArmedProgressEvent,
  EXPECTED_PUBLICATION_MANIFESTS,
  expectedEcsTaskFamilyFor,
  parseCdcRoleArgs,
  PROD_CDC_SLOT_NAME,
  PROD_RW_SOURCE_NAME,
  PUBLICATION_NAME,
  type PgSession,
  type PublicationTableManifest,
  ROLE_DDL_ACTIVITY_PAD_COMMENT,
  STATS_SCRUB_VERIFIED_NOTE,
  STAGING_RW_SECRET_NAME,
  STAGING_RW_SOURCE_ID,
  STAGING_RW_SOURCE_NAME,
  type SsmParameterReadResult,
  type SsmPort,
  runCdcRoleOperation,
  verifyRoleAndColumnPrivileges,
} from "./recreate-rw-cdc-role";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_0844_SQL = readFileSync(
  resolve(__dirname, "./fixtures/historical-0844-message-owner-keys.sql"),
  "utf8",
);
const TEST_KMS_KEY_ARN = "arn:aws:kms:ap-southeast-1:123456789012:key/test-key";

async function createPgliteSession(db: PGlite, roleSwitch?: string): Promise<PgSession> {
  await db.query("RESET SESSION AUTHORIZATION");
  if (roleSwitch) {
    await db.query(`SET SESSION AUTHORIZATION "${roleSwitch}"`);
  }
  return {
    async query(text: string, values?: readonly unknown[]) {
      const res = await db.query(text, values ? [...values] : []);
      return { rows: res.rows as Record<string, unknown>[] };
    },
    async close() {
      await db.query("RESET SESSION AUTHORIZATION").catch(() => {});
    },
  };
}

function createInMemorySsm(initial: Record<string, SsmParameterReadResult> = {}): {
  ssm: SsmPort;
  store: Map<string, SsmParameterReadResult>;
} {
  const store = new Map<string, SsmParameterReadResult>(Object.entries(initial));
  const ssm: SsmPort = {
    async getParameterDecrypted(name: string) {
      return store.get(name) ?? null;
    },
    async putSecureParameter(name: string, value: string, keyId: string) {
      const prev = store.get(name);
      const nextVer = (prev?.version ?? 0) + 1;
      store.set(name, {
        value,
        version: nextVer,
        lastModifiedDate: "2026-12-01T02:05:00.000Z",
        keyId,
      });
      return { version: nextVer };
    },
    async getParameterMetadata(name: string) {
      const cur = store.get(name);
      if (!cur) throw new Error(`missing parameter ${name}`);
      return {
        version: cur.version,
        lastModifiedDate: cur.lastModifiedDate,
      };
    },
  };
  return { ssm, store };
}

async function seedCatalogInPglite(
  db: PGlite,
  manifest: readonly PublicationTableManifest[],
  options: { apply0844?: boolean } = {},
): Promise<string> {
  const curDbRes = await db.query<{ db: string }>("SELECT current_database() AS db");
  const curDb = curDbRes.rows[0].db;
  await db.exec(`
    CREATE ROLE cloud_admin SUPERUSER LOGIN;
    SET SESSION AUTHORIZATION cloud_admin;
    SET log_statement = 'none';
    SET log_min_error_statement = 'panic';
    SET log_min_duration_statement = -1;
    ALTER ROLE postgres NOLOGIN;
    CREATE ROLE neon_superuser NOLOGIN CREATEROLE CREATEDB REPLICATION BYPASSRLS;
    CREATE ROLE neondb_owner LOGIN CREATEROLE CREATEDB REPLICATION BYPASSRLS IN ROLE neon_superuser;
    ALTER DATABASE "${curDb}" OWNER TO neondb_owner;
    ALTER SCHEMA public OWNER TO neondb_owner;
    CREATE ROLE slock_server_rw LOGIN;
    GRANT slock_server_rw TO neondb_owner WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    SET SESSION AUTHORIZATION neondb_owner;
  `);

  for (const item of manifest) {
    if (!item.columnFiltered) {
      await db.exec(`CREATE TABLE public."${item.table}" (id uuid PRIMARY KEY, payload text);`);
    } else {
      const pubCols = item.columns ?? [];
      const colDefs = [
        ...pubCols.map((c, idx) => `"${c}" text${idx === 0 ? " PRIMARY KEY" : ""}`),
        `"unpublished_secret_col_a" text`,
        `"unpublished_secret_col_b" text`,
      ].join(", ");
      await db.exec(`CREATE TABLE public."${item.table}" (${colDefs});`);
    }
  }
  await db.exec(`CREATE TABLE public.inbox_notification_facts (id uuid PRIMARY KEY, note text);`);

  await db.exec(`CREATE PUBLICATION ${PUBLICATION_NAME};`);
  for (const item of manifest) {
    if (!item.columnFiltered) {
      await db.exec(`ALTER PUBLICATION ${PUBLICATION_NAME} ADD TABLE public."${item.table}";`);
    } else {
      const colList = (item.columns ?? []).map((c) => `"${c}"`).join(", ");
      await db.exec(
        `ALTER PUBLICATION ${PUBLICATION_NAME} ADD TABLE public."${item.table}" (${colList});`,
      );
    }
  }

  if (options.apply0844 ?? true) {
    for (const stmt of MIGRATION_0844_SQL.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) {
        await db.exec(trimmed);
      }
    }
  }

  return curDb;
}

describe("recreate-rw-cdc-role (#382)", () => {
  it("validates CLI arguments strictly and enforces wait-for-role-absent bounds", () => {
    expect(
      parseCdcRoleArgs([
        "--tier",
        "staging",
        "--mode",
        "recreate-and-grant",
        "--wait-for-role-absent-seconds",
        "600",
      ]),
    ).toEqual({
      tier: "staging",
      mode: "recreate-and-grant",
      role: "slock_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 600,
    });
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "staging-drop-sql-role"]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "sync-staging-rw-secret"]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "recreate-and-grant", "--probe-wal2json-slot"]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "recreate-and-grant",
        "--wait-for-role-absent-seconds",
        "601",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "preflight-audit",
        "--wait-for-role-absent-seconds",
        "10",
      ]),
    ).toThrow();
  });

  it("enforces sslmode=verify-full on direct CDC URLs and builds padded plaintext CREATE ROLE statements while rejecting pre-hashed verifiers", () => {
    const url = buildDirectCdcDatabaseUrl(
      "postgresql://neondb_owner:oldpw@ep-curly-glade-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
      "slock_rw_cdc",
      "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCD",
    );
    expect(url).toBe(
      "postgresql://slock_rw_cdc:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCD@ep-curly-glade.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full",
    );
    expect(Buffer.byteLength(ROLE_DDL_ACTIVITY_PAD_COMMENT, "utf8")).toBeGreaterThanOrEqual(1100);

    const ddl = buildPaddedCreateCdcRoleStatement("slock_rw_cdc", String.raw`O'Brien\Vault!Password2026`);
    expect(ddl.indexOf("CREATE ROLE")).toBeGreaterThan(1024);
    expect(ddl).toContain(String.raw`PASSWORD 'O''Brien\Vault!Password2026'`);
    expect(ddl).not.toContain("SCRAM-SHA-256$");

    expect(() =>
      assertSafePlaintextRolePassword(
        "SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVkS2V5:c2VydmVyS2V5",
      ),
    ).toThrow(/plaintext/);
    expect(() =>
      buildPaddedCreateCdcRoleStatement(
        "slock_rw_cdc",
        "SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVkS2V5:c2VydmVyS2V5",
      ),
    ).toThrow(/plaintext/);
    expect(() =>
      assertSafePlaintextRolePassword("md50123456789abcdef0123456789abcdef"),
    ).toThrow(/plaintext/);
    expect(() => assertSafePlaintextRolePassword("too-short")).toThrow();
    expect(() => assertSafePlaintextRolePassword("bad\nnewline-in-password-123456")).toThrow();
  });

  it("revokes legacy grants, polls until role deletion, recreates pure-SQL role, enforces per-column SELECT, reports refused wal2json probe without failing, and passes 0844 assert_owner_key_access", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);

      await db.exec(`
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_rw_cdc WITH LOGIN REPLICATION;
        GRANT ALL PRIVILEGES ON TABLE public.message_mentions TO slock_rw_cdc WITH GRANT OPTION;
        GRANT SELECT ON TABLE public.inbox_notification_facts TO slock_rw_cdc;
      `);

      const { ssm, store } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 4,
          lastModifiedDate: "2026-11-30T00:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      let simulatedNowMs = 1_000_000;
      let pollCount = 0;
      const deps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        nowMs: () => simulatedNowMs,
        async sleepMs(ms: number) {
          simulatedNowMs += ms;
          pollCount += 1;
          // Simulate Console/SQL role deletion occurring after the second poll tick (1,000 ms)
          if (pollCount === 2) {
            await db.exec(`
              RESET SESSION AUTHORIZATION;
              SET SESSION AUTHORIZATION neondb_owner;
              REVOKE ALL PRIVILEGES ON TABLE public.message_mentions FROM slock_rw_cdc;
              REVOKE ALL PRIVILEGES ON TABLE public.inbox_notification_facts FROM slock_rw_cdc;
              DROP ROLE slock_rw_cdc;
            `);
          }
        },
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          return createPgliteSession(db, parsed.username);
        },
      };

      const auditOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "preflight-audit"],
        deps,
      );
      expect(auditOut.ok).toBe(true);
      if (auditOut.ok) {
        expect(auditOut.ownedObjectCount).toBe(0);
        expect(auditOut.explicitGrantCount).toBeGreaterThan(0);
      }

      // Recreate with pre-warmed polling + wal2json probe (PGlite refuses wal2json plugin -> reports refused, ok: true!)
      const recreateOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "30",
          "--probe-wal2json-slot",
        ],
        deps,
      );
      expect(recreateOut).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_rw_cdc",
        manifestTableCount: 21,
        waitedForRoleAbsentMs: 1000,
        loginVerified: true,
        wal2jsonProbe: {
          result: "refused",
          slotAbsentVerified: true,
        },
        rolePosture: {
          exists: true,
          rolsuper: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolcanlogin: true,
          rolreplication: true,
          rolbypassrls: false,
          memberOfRoles: [],
        },
        privileges: {
          publishedTableCount: 21,
          unpublishedColumnDeniedCount: 10,
          ownerKeyAssertion: "passed",
        },
      });
      expect(store.get("/slock/aws-staging/SLOCK_RW_CDC_PASSWORD")?.version).toBe(1);

      // Verify-only passes after simulated compute restart
      const verifyOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only"],
        deps,
      );
      expect(verifyOut.ok).toBe(true);

      // Negative check: granting whole-table SELECT on column-filtered `messages` MUST fail per-column assertion!
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        GRANT SELECT ON TABLE public.messages TO slock_rw_cdc;
      `);
      const session = await createPgliteSession(db, "neondb_owner");
      await expect(
        verifyRoleAndColumnPrivileges(
          session,
          "staging",
          "slock_rw_cdc",
          EXPECTED_PUBLICATION_MANIFESTS.staging,
        ),
      ).rejects.toThrow(/Role posture or privilege assertion failed/);
      const overbroadVerify = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only"],
        deps,
      );
      expect(overbroadVerify).toMatchObject({
        ok: false,
        violationDetail:
          "unexpected_select_on_unpublished_column:public.messages.unpublished_secret_col_a",
      });
    } finally {
      await db.close();
    }
  });

  it("aborts and rolls back on unreviewed table OR schema-level pg_publication_namespace drift, and times out cleanly without SSM/PG changes if role is never deleted", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      const { ssm, store } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-11-30T00:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      // Case A: unreviewed table drift in pg_publication_rel
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE TABLE public.unreviewed_new_table (id uuid PRIMARY KEY);
        ALTER PUBLICATION ${PUBLICATION_NAME} ADD TABLE public.unreviewed_new_table;
      `);
      const tableDriftOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "recreate-and-grant"],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(tableDriftOut.ok).toBe(false);
      if (!tableDriftOut.ok) {
        expect(tableDriftOut.manifestDiff?.unexpectedTables).toEqual(["unreviewed_new_table"]);
      }
      expect(store.get("/slock/aws-staging/SLOCK_RW_CDC_PASSWORD")).toBeUndefined();

      // Case B: restore clean manifest and verify wait-for-role-absent timeout leaves zero SSM & PG mutations
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        ALTER PUBLICATION ${PUBLICATION_NAME} DROP TABLE public.unreviewed_new_table;
        DROP TABLE public.unreviewed_new_table;
        CREATE ROLE slock_rw_cdc WITH LOGIN REPLICATION;
      `);
      let nowMs = 5_000;
      const timeoutOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "2",
        ],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          nowMs: () => nowMs,
          async sleepMs(ms: number) {
            nowMs += ms;
          },
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(timeoutOut).toMatchObject({
        ok: false,
        step: "waitForRoleAbsent",
        violationDetail: "role_still_exists_timeout_no_changes",
      });
      expect(store.get("/slock/aws-staging/SLOCK_RW_CDC_PASSWORD")).toBeUndefined();

      // Case C: schema-level publication entry in pg_publication_namespace (`SET TABLES IN SCHEMA ...`)
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        DROP ROLE slock_rw_cdc;
        CREATE SCHEMA extra_pub_schema;
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        ALTER PUBLICATION ${PUBLICATION_NAME} SET TABLES IN SCHEMA extra_pub_schema;
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const schemaDriftOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "recreate-and-grant"],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(schemaDriftOut.ok).toBe(false);
      if (!schemaDriftOut.ok) {
        expect(schemaDriftOut.manifestDiff?.unexpectedPublishedSchemas).toEqual([
          "extra_pub_schema",
        ]);
      }
      expect(store.get("/slock/aws-staging/SLOCK_RW_CDC_PASSWORD")).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it("rolls back staging recreate when 0844 assert_owner_key_access(regrole) is absent, while prod preflight proves existing SSM password login and allows pre-0844 not_present", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.prod, {
        apply0844: false,
      });

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
      `);

      const { ssm, store } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-11-30T00:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD": {
          value: "WrongPasswordThatFailsLogin1234567890",
          version: 1,
          lastModifiedDate: "2026-11-30T00:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      // 1. Prod preflight-audit MUST fail if /raft/prod/SLOCK_DIST_RW_CDC_PASSWORD login fails!
      const badProdPreflight = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "preflight-audit"],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            if (
              parsed.username === "slock_dist_rw_cdc" &&
              decodeURIComponent(parsed.password) !== "ExactVaultRisingWavePassword!2026"
            ) {
              const authErr = Object.assign(new Error("password authentication failed"), {
                code: "28P01",
              });
              throw authErr;
            }
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(badProdPreflight).toMatchObject({
        ok: false,
        step: "verifyExistingProdCdcPassword",
        sqlstate: "28P01",
      });

      // 2. Fix SSM password to match RisingWave's Vault password -> prod preflight-audit passes!
      await ssm.putSecureParameter(
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
        "ExactVaultRisingWavePassword!2026",
        TEST_KMS_KEY_ARN,
      );
      const goodProdPreflight = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "preflight-audit"],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            if (
              parsed.username === "slock_dist_rw_cdc" &&
              decodeURIComponent(parsed.password) !== "ExactVaultRisingWavePassword!2026"
            ) {
              throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
            }
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(goodProdPreflight).toMatchObject({
        ok: true,
        tier: "prod",
        mode: "preflight-audit",
        existingPasswordLoginVerified: true,
      });

      // 3. Prod recreate-and-grant succeeds prior to 0844 with ownerKeyAssertion: "not_present"
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        DROP ROLE slock_dist_rw_cdc;
      `);
      const prodRecreate = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--expected-password-ssm-version",
          "2",
        ],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            if (
              parsed.username === "slock_dist_rw_cdc" &&
              decodeURIComponent(parsed.password) !== "ExactVaultRisingWavePassword!2026"
            ) {
              throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
            }
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(prodRecreate).toMatchObject({
        ok: true,
        tier: "prod",
        privileges: { ownerKeyAssertion: "not_present" },
      });

      // 4. Staging MUST fail & roll back if 0844 message_keys.assert_owner_key_access(regrole) is missing!
      const stagingMissing0844 = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            return createPgliteSession(db, parsed.username);
          },
        },
      );
      expect(stagingMissing0844).toMatchObject({
        ok: false,
        violationDetail: "missing_owner_key_assert_function",
      });
      expect(store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")?.version).toBe(1);
      const drillRoleAfterRollback = await db.query(
        "SELECT 1 FROM pg_roles WHERE rolname = 'slock_console_recreate_drill'",
      );
      expect(drillRoleAfterRollback.rows.length).toBe(0);
    } finally {
      await db.close();
    }
  });

  it("exempts whole extension-owned relations with PUBLIC SELECT (like Neon pg_stat_statements) while still catching ordinary PUBLIC table grants, explicit role grants on extension views, and write grants", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE VIEW public.pg_stat_statements AS SELECT 1::oid AS userid, 1::oid AS dbid, 1::bigint AS queryid, 'SELECT 1'::text AS query;
        CREATE VIEW public.pg_stat_statements_info AS SELECT 0::bigint AS dealloc;
        CREATE FUNCTION public.pg_stat_statements_reset(u oid, d oid, q bigint)
          RETURNS void
          LANGUAGE sql
          SECURITY DEFINER
        AS $$
          SELECT;
        $$;
        ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements;
        ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements_info;
        ALTER EXTENSION plpgsql ADD FUNCTION public.pg_stat_statements_reset(oid, oid, bigint);
        GRANT SELECT ON public.pg_stat_statements, public.pg_stat_statements_info TO PUBLIC;
        GRANT EXECUTE ON FUNCTION public.pg_stat_statements_reset(oid, oid, bigint) TO neondb_owner;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      const { ssm } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T03:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });
      const deps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          return createPgliteSession(db, parsed.username);
        },
      };

      // 1. Control drill role (`slock_console_recreate_drill`, 0 published grants) passes with extension PUBLIC SELECT
      const drillOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(drillOut).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        loginVerified: true,
      });

      // 2. Real CDC role (`slock_rw_cdc`, 21 published tables) also passes with extension PUBLIC SELECT
      const cdcOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "recreate-and-grant", "--role", "slock_rw_cdc"],
        deps,
      );
      expect(cdcOut).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_rw_cdc",
        manifestTableCount: 21,
        loginVerified: true,
      });

      // 3. Ordinary non-extension table granted SELECT to PUBLIC MUST still fail!
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        GRANT SELECT ON TABLE public.inbox_notification_facts TO PUBLIC;
      `);
      const accidentalPublicOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only", "--role", "slock_console_recreate_drill"],
        deps,
      );
      expect(accidentalPublicOut).toMatchObject({
        ok: false,
        violationDetail: "unexpected_select_on_non_published_table:public.inbox_notification_facts",
      });
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        REVOKE SELECT ON TABLE public.inbox_notification_facts FROM PUBLIC;
      `);

      // 4. Explicit role SELECT grant on an extension view MUST still fail!
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        GRANT SELECT ON public.pg_stat_statements TO slock_console_recreate_drill;
      `);
      const explicitExtGrantOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only", "--role", "slock_console_recreate_drill"],
        deps,
      );
      expect(explicitExtGrantOut).toMatchObject({
        ok: false,
        violationDetail: "unexpected_select_on_non_published_table:public.pg_stat_statements",
      });
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        REVOKE SELECT ON public.pg_stat_statements FROM slock_console_recreate_drill;
      `);

      // 5. Non-SELECT (write) privilege on an extension table MUST still fail!
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE TABLE public.ext_writable_config (k text PRIMARY KEY);
        ALTER EXTENSION plpgsql ADD TABLE public.ext_writable_config;
        GRANT SELECT, INSERT ON TABLE public.ext_writable_config TO PUBLIC;
      `);
      const extWriteOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only", "--role", "slock_console_recreate_drill"],
        deps,
      );
      expect(extWriteOut).toMatchObject({
        ok: false,
        violationDetail: "non_select_privileges_present:public.ext_writable_config",
      });
    } finally {
      await db.close();
    }
  });

  it("scrubs pg_stat_statements on both COMMIT failure and success, enforces standard_conforming_strings=on, and never leaks secrets echoed in nested control-plane JSON", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      // Install a mutable pg_stat_statements backing store + pg_stat_statements_reset(oid, oid, bigint)
      // attached to an extension (matching Neon's extension-owned pg_stat_statements).
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE SCHEMA pgss_internal;
        CREATE TABLE pgss_internal.entries (
          userid oid NOT NULL,
          dbid oid NOT NULL,
          queryid bigint NOT NULL,
          query text NOT NULL
        );
        CREATE TABLE pgss_internal.reset_calls (
          called_userid oid NOT NULL,
          called_dbid oid NOT NULL,
          called_queryid bigint NOT NULL
        );
        INSERT INTO pgss_internal.entries VALUES (10::oid, 16384::oid, 111::bigint, 'SELECT 1');
        CREATE VIEW public.pg_stat_statements AS
          SELECT userid, dbid, queryid, query FROM pgss_internal.entries;
        CREATE FUNCTION public.pg_stat_statements_reset(u oid, d oid, q bigint)
          RETURNS void
          LANGUAGE sql
          SECURITY DEFINER
        AS $$
          INSERT INTO pgss_internal.reset_calls VALUES (u, d, q);
          DELETE FROM pgss_internal.entries WHERE userid = u AND dbid = d AND queryid = q;
        $$;
        ALTER EXTENSION plpgsql ADD SCHEMA pgss_internal;
        ALTER EXTENSION plpgsql ADD TABLE pgss_internal.entries;
        ALTER EXTENSION plpgsql ADD TABLE pgss_internal.reset_calls;
        ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements;
        ALTER EXTENSION plpgsql ADD FUNCTION public.pg_stat_statements_reset(oid, oid, bigint);
        GRANT SELECT ON public.pg_stat_statements TO PUBLIC;
        GRANT EXECUTE ON FUNCTION public.pg_stat_statements_reset(oid, oid, bigint) TO neondb_owner;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      let pendingCreateRoleDdl: string | null = null;
      const persistSharedMemoryStatsRow = async (sqlText: string) => {
        await db.exec("RESET SESSION AUTHORIZATION; SET SESSION AUTHORIZATION cloud_admin;");
        await db.query(
          `INSERT INTO pgss_internal.entries (userid, dbid, queryid, query)
           VALUES (16385::oid, 16384::oid, 9001::bigint, $1)`,
          [sqlText],
        );
        await db.exec("SET SESSION AUTHORIZATION neondb_owner;");
      };

      const { ssm, store } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T10:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      const fakeEchoSecret = "FakeTopSecretPassword_99887766";
      let failCommitWithControlPlaneEcho = true;
      let forceNonConformingStrings = false;

      const deps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (forceNonConformingStrings && text.includes("standard_conforming_strings")) {
                const res = await inner.query(text, values);
                return {
                  rows: res.rows.map((r) => ({ ...r, standard_conforming_strings: "off" })),
                };
              }
              if (/create\s+role/i.test(text)) {
                pendingCreateRoleDdl = text;
                await persistSharedMemoryStatsRow(text);
              }
              if (text === "ROLLBACK" && pendingCreateRoleDdl !== null) {
                const res = await inner.query(text, values);
                // PostgreSQL's pg_stat_statements lives in non-transactional shared memory, so
                // statements executed inside an aborted transaction remain visible after ROLLBACK.
                const ddlToPersist = pendingCreateRoleDdl;
                pendingCreateRoleDdl = null;
                await persistSharedMemoryStatsRow(ddlToPersist);
                return res;
              }
              if (failCommitWithControlPlaneEcho && text === "COMMIT") {
                // PostgreSQL aborts the transaction when Neon's CommitTransaction hook raises XX000,
                // while pg_stat_statements retains statements executed prior to the failed COMMIT.
                await inner.query("ROLLBACK");
                if (pendingCreateRoleDdl !== null) {
                  const ddlToPersist = pendingCreateRoleDdl;
                  pendingCreateRoleDdl = null;
                  await persistSharedMemoryStatsRow(ddlToPersist);
                }
                const latestPw =
                  store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")?.value ?? "";
                const cpErr = new pg.DatabaseError(
                  `Received HTTP code 400 from control plane: {"message":"Neon only supports being given plaintext passwords","request":{"password":"${fakeEchoSecret}","generated":"${latestPw}"}}`,
                  0,
                  "error",
                );
                cpErr.code = "XX000";
                cpErr.detail = JSON.stringify({
                  nested: {
                    echoedSecret: fakeEchoSecret,
                    generatedSecret: latestPw,
                  },
                });
                throw cpErr;
              }
              if (text === "COMMIT") {
                pendingCreateRoleDdl = null;
              }
              return inner.query(text, values);
            },
            async close() {
              await inner.close();
            },
          };
        },
      };

      // 1. Session with standard_conforming_strings = off MUST fail closed before CREATE ROLE
      forceNonConformingStrings = true;
      const unsafeStringsOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(unsafeStringsOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      forceNonConformingStrings = false;

      // 2. Simulated Neon control-plane HTTP 400 at COMMIT:
      //    - Emits ONLY closed-set fields (no raw message/detail or echoed JSON secrets)
      //    - Scrubs the aborted transaction's CREATE ROLE entry from pg_stat_statements
      const failedCommitOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(failedCommitOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "commitRecreateTransaction",
        error: "DatabaseError",
        sqlstate: "XX000",
        controlPlaneHttpStatus: 400,
        diagnosticCategory: "neon_control_plane_plaintext_password_required",
        statsScrubbed: true,
        statsScrubStatus: "verified",
        statsScrubNote: STATS_SCRUB_VERIFIED_NOTE,
      });

      const serializedFailure = JSON.stringify(failedCommitOut);
      const generatedStagingPassword =
        store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")?.value ?? "";
      expect(generatedStagingPassword.length).toBeGreaterThanOrEqual(32);
      expect(serializedFailure).not.toContain(fakeEchoSecret);
      expect(serializedFailure).not.toContain(generatedStagingPassword);
      expect(serializedFailure).not.toContain("echoedSecret");

      await db.exec("RESET SESSION AUTHORIZATION; SET SESSION AUTHORIZATION cloud_admin;");
      const leakedAfterAbort = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM public.pg_stat_statements WHERE query ~* 'create\\s+role'",
      );
      expect(leakedAfterAbort.rows[0].cnt).toBe(0);
      const resetsAfterAbort = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM pgss_internal.reset_calls WHERE called_queryid = 9001",
      );
      expect(resetsAfterAbort.rows[0].cnt).toBe(1);
      const unrelatedAfterAbort = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM public.pg_stat_statements WHERE query = 'SELECT 1'",
      );
      expect(unrelatedAfterAbort.rows[0].cnt).toBe(1);
      const roleAfterAbort = await db.query(
        "SELECT 1 FROM pg_roles WHERE rolname = 'slock_console_recreate_drill'",
      );
      expect(roleAfterAbort.rows.length).toBe(0);

      // 3. Subsequent retry with plaintext PASSWORD commits cleanly and scrubs pg_stat_statements
      failCommitWithControlPlaneEcho = false;
      const retrySuccessOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(retrySuccessOut).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        statsScrubbed: true,
        statsScrubStatus: "verified",
        loginVerified: true,
      });
      await db.exec("RESET SESSION AUTHORIZATION; SET SESSION AUTHORIZATION cloud_admin;");
      const leakedAfterCommit = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM public.pg_stat_statements WHERE query ~* 'create\\s+role'",
      );
      expect(leakedAfterCommit.rows[0].cnt).toBe(0);
      const resetsAfterCommit = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM pgss_internal.reset_calls WHERE called_queryid = 9001",
      );
      expect(resetsAfterCommit.rows[0].cnt).toBe(2);
    } finally {
      await db.close();
    }
  });

  it("refuses unsafe log_min_error_statement, oversized track_activity_query_size, or unresettable pg_stat_statements BEFORE generating or writing passwords, and never sets statsScrubbed=true when reset function is absent", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      const { ssm, store } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T11:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      let generatePasswordCalls = 0;
      let ssmPutCalls = 0;
      let simulatedTrackActivitySetting: string | null = null;
      let failCommit = false;

      const trackedSsm: SsmPort = {
        getParameterDecrypted: (name) => ssm.getParameterDecrypted(name),
        async putSecureParameter(name, value, keyId) {
          ssmPutCalls += 1;
          return ssm.putSecureParameter(name, value, keyId);
        },
        getParameterMetadata: (name) => ssm.getParameterMetadata(name),
      };

      const deps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm: trackedSsm,
        generatePasswordBytes: () => {
          generatePasswordCalls += 1;
          return Buffer.from("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCD", "utf8");
        },
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (
                simulatedTrackActivitySetting !== null &&
                text.includes("track_activity_query_size")
              ) {
                const patchedSql = text.replace(
                  "current_setting('track_activity_query_size')",
                  `'${simulatedTrackActivitySetting}'`,
                );
                return inner.query(patchedSql, values);
              }
              if (failCommit && text === "COMMIT") {
                await inner.query("ROLLBACK");
                const err = new pg.DatabaseError(
                  "Received HTTP code 500 from control plane: upstream unavailable",
                  0,
                  "error",
                );
                err.code = "XX000";
                throw err;
              }
              return inner.query(text, values);
            },
            async close() {
              await inner.close();
            },
          };
        },
      };

      // 1. Reject log_min_error_statement = 'error' BEFORE password generation or SSM write
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET log_min_error_statement = 'error';
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const errorLoggingOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(errorLoggingOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      expect(generatePasswordCalls).toBe(0);
      expect(ssmPutCalls).toBe(0);
      expect(store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")).toBeUndefined();

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET log_min_error_statement = 'panic';
        SET log_transaction_sample_rate = 0.05;
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const txSampleOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(txSampleOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      expect(generatePasswordCalls).toBe(0);
      expect(ssmPutCalls).toBe(0);
      expect(store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")).toBeUndefined();

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET log_transaction_sample_rate = 0;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      // 2. Reject oversized track_activity_query_size ('4kB' = 4,096 bytes > 1,024-byte safe bound)
      //    BEFORE password generation or SSM write
      simulatedTrackActivitySetting = "4kB";
      const wideActivityOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(wideActivityOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      expect(generatePasswordCalls).toBe(0);
      expect(ssmPutCalls).toBe(0);
      expect(store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")).toBeUndefined();
      simulatedTrackActivitySetting = null;

      // 3. Reject pg_stat_statements view present WITHOUT executable public.pg_stat_statements_reset
      //    BEFORE password generation or SSM write
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE VIEW public.pg_stat_statements AS SELECT 1::oid AS userid, 1::oid AS dbid, 1::bigint AS queryid, 'SELECT 1'::text AS query;
        GRANT SELECT ON public.pg_stat_statements TO PUBLIC;
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const unresettableStatsOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(unresettableStatsOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      expect(generatePasswordCalls).toBe(0);
      expect(ssmPutCalls).toBe(0);
      expect(store.get("/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD")).toBeUndefined();

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        DROP VIEW public.pg_stat_statements;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      // 4. When neither pg_stat_statements nor pg_stat_statements_reset exists, missing reset
      //    function MUST report statsScrubbed: false and statsScrubStatus: "reset_function_not_found"
      failCommit = true;
      const missingResetFailureOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(missingResetFailureOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        step: "commitRecreateTransaction",
        error: "DatabaseError",
        sqlstate: "XX000",
        controlPlaneHttpStatus: 500,
        diagnosticCategory: "neon_control_plane_http_error",
        statsScrubbed: false,
        statsScrubStatus: "reset_function_not_found",
      });

      failCommit = false;
      const missingResetSuccessOut = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(missingResetSuccessOut).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        statsScrubbed: false,
        statsScrubStatus: "reset_function_not_found",
        loginVerified: true,
      });
    } finally {
      await db.close();
    }
  });

  it("supports PG17 pg_stat_statements 1.11 four-argument pg_stat_statements_reset(oid, oid, bigint, boolean DEFAULT false) across preflight and scrub", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE SCHEMA pgss_v11;
        CREATE TABLE pgss_v11.entries (
          userid oid NOT NULL,
          dbid oid NOT NULL,
          queryid bigint NOT NULL,
          query text NOT NULL
        );
        CREATE TABLE pgss_v11.reset_calls (
          called_userid oid NOT NULL,
          called_dbid oid NOT NULL,
          called_queryid bigint NOT NULL,
          called_minmax_only boolean NOT NULL
        );
        CREATE VIEW public.pg_stat_statements AS
          SELECT userid, dbid, queryid, query FROM pgss_v11.entries;
        CREATE FUNCTION public.pg_stat_statements_reset(
          userid oid DEFAULT 0,
          dbid oid DEFAULT 0,
          queryid bigint DEFAULT 0,
          minmax_only boolean DEFAULT false
        )
          RETURNS timestamp with time zone
          LANGUAGE sql
          SECURITY DEFINER
        AS $$
          INSERT INTO pgss_v11.reset_calls VALUES (userid, dbid, queryid, minmax_only);
          DELETE FROM pgss_v11.entries e
           WHERE e.userid = pg_stat_statements_reset.userid
             AND e.dbid = pg_stat_statements_reset.dbid
             AND e.queryid = pg_stat_statements_reset.queryid
             AND NOT pg_stat_statements_reset.minmax_only;
          SELECT now();
        $$;
        ALTER EXTENSION plpgsql ADD SCHEMA pgss_v11;
        ALTER EXTENSION plpgsql ADD TABLE pgss_v11.entries;
        ALTER EXTENSION plpgsql ADD TABLE pgss_v11.reset_calls;
        ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements;
        ALTER EXTENSION plpgsql ADD FUNCTION public.pg_stat_statements_reset(oid, oid, bigint, boolean);
        GRANT SELECT ON public.pg_stat_statements TO PUBLIC;
        GRANT EXECUTE ON FUNCTION public.pg_stat_statements_reset(oid, oid, bigint, boolean) TO neondb_owner;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      // Sanity check: 3-arg to_regprocedure is NULL while 4-arg is present, matching PG17 1.11!
      const sigRes = await db.query<{ sig3: string | null; sig4: string | null }>(
        `SELECT
           to_regprocedure('public.pg_stat_statements_reset(pg_catalog.oid, pg_catalog.oid, pg_catalog.int8)')::text AS sig3,
           to_regprocedure('public.pg_stat_statements_reset(pg_catalog.oid, pg_catalog.oid, pg_catalog.int8, pg_catalog.bool)')::text AS sig4`,
      );
      expect(sigRes.rows[0].sig3).toBeNull();
      expect(sigRes.rows[0].sig4).not.toBeNull();

      const { ssm } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T11:20:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      const out = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "recreate-and-grant",
          "--role",
          "slock_console_recreate_drill",
        ],
        {
          migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          expectedSessionOwner: "neondb_owner",
          expectedDatabaseName: dbName,
          ssm,
          async connectPg(connStr: string): Promise<PgSession> {
            const parsed = new URL(connStr);
            const inner = await createPgliteSession(db, parsed.username);
            return {
              async query(text: string, values?: readonly unknown[]) {
                if (/create\s+role/i.test(text)) {
                  await db.exec("RESET SESSION AUTHORIZATION; SET SESSION AUTHORIZATION cloud_admin;");
                  await db.query(
                    `INSERT INTO pgss_v11.entries VALUES (16385::oid, 16384::oid, 9017::bigint, $1)`,
                    [text],
                  );
                  await db.exec("SET SESSION AUTHORIZATION neondb_owner;");
                }
                return inner.query(text, values);
              },
              async close() {
                await inner.close();
              },
            };
          },
        },
      );

      expect(out).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "recreate-and-grant",
        role: "slock_console_recreate_drill",
        statsScrubbed: true,
        statsScrubStatus: "verified",
        loginVerified: true,
      });

      await db.exec("RESET SESSION AUTHORIZATION; SET SESSION AUTHORIZATION cloud_admin;");
      const remaining = await db.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM public.pg_stat_statements WHERE query ~* 'create\\s+role'",
      );
      expect(remaining.rows[0].cnt).toBe(0);
      const calls = await db.query<{ cnt: number; minmax: boolean }>(
        "SELECT count(*)::int AS cnt, bool_or(called_minmax_only) AS minmax FROM pgss_v11.reset_calls WHERE called_queryid = 9017",
      );
      expect(calls.rows[0]).toEqual({ cnt: 1, minmax: false });
    } finally {
      await db.close();
    }
  });

  it("enforces recreate logging and reset prerequisites in preflight-audit, revoke-grants, and staging-drop-sql-role BEFORE revoking grants or dropping the CDC role", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_rw_cdc WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
        GRANT USAGE ON SCHEMA public TO slock_rw_cdc;
        GRANT SELECT ON TABLE public.channels TO slock_rw_cdc;
      `);

      const { ssm } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T11:35:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      const deps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          return createPgliteSession(db, parsed.username);
        },
      };

      // Configure unsafe error-statement logging (`log_min_error_statement = 'error'`).
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET log_min_error_statement = 'error';
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      // 1. Read-only preflight-audit MUST reject unsafe recreate posture up front
      const badPreflight = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "preflight-audit"],
        deps,
      );
      expect(badPreflight).toEqual({
        ok: false,
        tier: "staging",
        mode: "preflight-audit",
        role: "slock_rw_cdc",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });

      // 2. revoke-grants MUST also reject before stripping grants
      const badRevoke = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "revoke-grants"],
        deps,
      );
      expect(badRevoke).toEqual({
        ok: false,
        tier: "staging",
        mode: "revoke-grants",
        role: "slock_rw_cdc",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });

      // 3. staging-drop-sql-role MUST reject before revoking grants or executing DROP ROLE
      const badDrop = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "staging-drop-sql-role"],
        deps,
      );
      expect(badDrop).toEqual({
        ok: false,
        tier: "staging",
        mode: "staging-drop-sql-role",
        role: "slock_rw_cdc",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });

      // Verify slock_rw_cdc and its grants on public.channels are completely intact!
      const intactCheck = await db.query<{
        role_exists: boolean;
        schema_usage: boolean;
        channels_select: boolean;
      }>(`
        SELECT
          EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slock_rw_cdc') AS role_exists,
          has_schema_privilege('slock_rw_cdc', 'public', 'USAGE') AS schema_usage,
          has_table_privilege('slock_rw_cdc', 'public.channels', 'SELECT') AS channels_select
      `);
      expect(intactCheck.rows[0]).toEqual({
        role_exists: true,
        schema_usage: true,
        channels_select: true,
      });

      // 4. Once safe logging posture is restored, preflight-audit reports recreatePrerequisitesVerified=true
      //    with explicitGrantCount > 0, and staging-drop-sql-role drops the role cleanly.
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET log_min_error_statement = 'panic';
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const goodPreflight = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "preflight-audit"],
        deps,
      );
      expect(goodPreflight).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "preflight-audit",
        role: "slock_rw_cdc",
        recreatePrerequisitesVerified: true,
      });
      if (goodPreflight.ok) {
        expect(goodPreflight.explicitGrantCount).toBeGreaterThan(0);
      }

      const goodDrop = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "staging-drop-sql-role"],
        deps,
      );
      expect(goodDrop).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "staging-drop-sql-role",
        role: "slock_rw_cdc",
        ownedObjectCount: 0,
        explicitGrantCount: 0,
      });

      // 5. Regression: preflight-audit on slock_console_recreate_drill STILL verifies the actual
      //    publication manifest (manifestTableCount = 21) and fails closed on publication drift.
      const goodDrillPreflight = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "preflight-audit",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(goodDrillPreflight).toMatchObject({
        ok: true,
        tier: "staging",
        mode: "preflight-audit",
        role: "slock_console_recreate_drill",
        manifestTableCount: 21,
        recreatePrerequisitesVerified: true,
      });

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE TABLE public.unreviewed_drill_drift (id uuid PRIMARY KEY);
        ALTER PUBLICATION ${PUBLICATION_NAME} ADD TABLE public.unreviewed_drill_drift;
      `);
      const driftedDrillPreflight = await runCdcRoleOperation(
        [
          "--tier",
          "staging",
          "--mode",
          "preflight-audit",
          "--role",
          "slock_console_recreate_drill",
        ],
        deps,
      );
      expect(driftedDrillPreflight).toMatchObject({
        ok: false,
        tier: "staging",
        mode: "preflight-audit",
        role: "slock_console_recreate_drill",
        step: "verifyManifest",
        error: "PublicationManifestDriftError",
        manifestDiff: {
          unexpectedTables: ["unreviewed_drill_drift"],
        },
      });
    } finally {
      await db.close();
    }
  });

  it("refuses revoke-grants BEFORE stripping privileges when prod SSM holds a SCRAM verifier, staging SSM lacks KMS keyId, or pgaudit/debug_print_parse is enabled, preserving existing grants", async () => {
    // Part A: Production revoke-grants with SCRAM-SHA-256$ string in SSM
    const prodDb = new PGlite();
    try {
      const prodDbName = await seedCatalogInPglite(prodDb, EXPECTED_PUBLICATION_MANIFESTS.prod, {
        apply0844: false,
      });
      await prodDb.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
        GRANT USAGE ON SCHEMA public TO slock_dist_rw_cdc;
        GRANT SELECT ON TABLE public.channels TO slock_dist_rw_cdc;
      `);

      const { ssm: prodSsm } = createInMemorySsm({
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD": {
          value: "SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVkS2V5:c2VydmVyS2V5",
          version: 2,
          lastModifiedDate: "2026-12-01T11:50:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      let simulatedPgauditLog: string | null = null;
      const prodDeps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${prodDbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: prodDbName,
        ssm: prodSsm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          const inner = await createPgliteSession(prodDb, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (simulatedPgauditLog !== null && text.includes("pgaudit.log")) {
                const res = await inner.query(text, values);
                return {
                  rows: res.rows.map((r) => ({ ...r, pgaudit_log: simulatedPgauditLog })),
                };
              }
              return inner.query(text, values);
            },
            async close() {
              await inner.close();
            },
          };
        },
      };

      // 1. Prod revoke-grants MUST fail before revoking when SSM holds a SCRAM verifier
      const scramRevokeOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--expected-password-ssm-version", "2"],
        prodDeps,
      );
      expect(scramRevokeOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_dist_rw_cdc",
        step: "precheckSsmAndManifest",
        error: "ConfigValidationError",
      });

      const prodGrantsAfterScramReject = await prodDb.query<{
        schema_usage: boolean;
        channels_select: boolean;
      }>(`
        SELECT
          has_schema_privilege('slock_dist_rw_cdc', 'public', 'USAGE') AS schema_usage,
          has_table_privilege('slock_dist_rw_cdc', 'public.channels', 'SELECT') AS channels_select
      `);
      expect(prodGrantsAfterScramReject.rows[0]).toEqual({
        schema_usage: true,
        channels_select: true,
      });

      // 2. Fix SSM to valid plaintext, then verify pgaudit.log='read, role' and debug_print_parse=on also block
      await prodSsm.putSecureParameter(
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
        "ExactVaultRisingWavePassword!2026",
        TEST_KMS_KEY_ARN,
      );

      simulatedPgauditLog = "read, role";
      const pgauditRejectOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--expected-password-ssm-version", "3"],
        prodDeps,
      );
      expect(pgauditRejectOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_dist_rw_cdc",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      simulatedPgauditLog = null;

      await prodDb.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET debug_print_parse = on;
        SET SESSION AUTHORIZATION neondb_owner;
      `);
      const debugParseRejectOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--expected-password-ssm-version", "3"],
        prodDeps,
      );
      expect(debugParseRejectOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_dist_rw_cdc",
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      await prodDb.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        SET debug_print_parse = off;
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      const prodGrantsStillIntact = await prodDb.query<{
        schema_usage: boolean;
        channels_select: boolean;
      }>(`
        SELECT
          has_schema_privilege('slock_dist_rw_cdc', 'public', 'USAGE') AS schema_usage,
          has_table_privilege('slock_dist_rw_cdc', 'public.channels', 'SELECT') AS channels_select
      `);
      expect(prodGrantsStillIntact.rows[0]).toEqual({
        schema_usage: true,
        channels_select: true,
      });

      // Now prod revoke-grants succeeds cleanly
      const goodProdRevoke = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--expected-password-ssm-version", "3"],
        prodDeps,
      );
      expect(goodProdRevoke).toEqual({
        ok: true,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_dist_rw_cdc",
        ownedObjectCount: 0,
        explicitGrantCount: 0,
      });
    } finally {
      await prodDb.close();
    }

    // Part B: Staging revoke-grants when MIGRATION_DATABASE_URL lacks KMS keyId
    const stgDb = new PGlite();
    try {
      const stgDbName = await seedCatalogInPglite(stgDb, EXPECTED_PUBLICATION_MANIFESTS.staging);
      await stgDb.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_rw_cdc WITH LOGIN REPLICATION;
        GRANT USAGE ON SCHEMA public TO slock_rw_cdc;
        GRANT SELECT ON TABLE public.channels TO slock_rw_cdc;
      `);

      const { ssm: stgSsm } = createInMemorySsm({
        "/slock/aws-staging/MIGRATION_DATABASE_URL": {
          value: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${stgDbName}`,
          version: 1,
          lastModifiedDate: "2026-12-01T11:50:00.000Z",
          keyId: "",
        },
      });
      const stgDeps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${stgDbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: stgDbName,
        ssm: stgSsm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          return createPgliteSession(stgDb, parsed.username);
        },
      };

      const missingKmsRevokeOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "revoke-grants"],
        stgDeps,
      );
      expect(missingKmsRevokeOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "revoke-grants",
        role: "slock_rw_cdc",
        step: "precheckSsmAndManifest",
        error: "ConfigValidationError",
      });

      const stgGrantsAfterKmsReject = await stgDb.query<{
        schema_usage: boolean;
        channels_select: boolean;
      }>(`
        SELECT
          has_schema_privilege('slock_rw_cdc', 'public', 'USAGE') AS schema_usage,
          has_table_privilege('slock_rw_cdc', 'public.channels', 'SELECT') AS channels_select
      `);
      expect(stgGrantsAfterKmsReject.rows[0]).toEqual({
        schema_usage: true,
        channels_select: true,
      });

      // Restore valid KMS keyId -> staging revoke-grants succeeds
      await stgSsm.putSecureParameter(
        "/slock/aws-staging/MIGRATION_DATABASE_URL",
        `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${stgDbName}`,
        TEST_KMS_KEY_ARN,
      );
      const goodStgRevoke = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "revoke-grants"],
        stgDeps,
      );
      expect(goodStgRevoke).toEqual({
        ok: true,
        tier: "staging",
        mode: "revoke-grants",
        role: "slock_rw_cdc",
        ownedObjectCount: 0,
        explicitGrantCount: 0,
      });
    } finally {
      await stgDb.close();
    }
  });

  it("reconnect-staging-rw-source verifies source 1680 + password secret binding and issues schema-qualified ALTER SOURCE without reading CDC password", async () => {
    expect(
      parseCdcRoleArgs(["--tier", "staging", "--mode", "reconnect-staging-rw-source"]),
    ).toEqual({
      tier: "staging",
      mode: "reconnect-staging-rw-source",
      role: "slock_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 0,
    });
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "reconnect-staging-rw-source"]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "staging",
        "--mode",
        "reconnect-staging-rw-source",
        "--role",
        "slock_console_recreate_drill",
      ]),
    ).toThrow();

    const rwDb = new PGlite();
    try {
      await rwDb.exec(`
        CREATE SCHEMA rw_catalog;
        CREATE TABLE rw_catalog.rw_schemas (
          id integer PRIMARY KEY,
          name text NOT NULL
        );
        CREATE TABLE rw_catalog.rw_secrets_raw (
          id integer PRIMARY KEY,
          schema_id integer NOT NULL,
          name text NOT NULL,
          visible_to_caller boolean NOT NULL DEFAULT true
        );
        CREATE VIEW rw_catalog.rw_secrets AS
          SELECT id, schema_id, name
            FROM rw_catalog.rw_secrets_raw
           WHERE visible_to_caller;
        CREATE TABLE rw_catalog.rw_depend (
          objid integer NOT NULL,
          refobjid integer NOT NULL,
          PRIMARY KEY (objid, refobjid)
        );
        CREATE TABLE rw_catalog.rw_sources (
          id integer PRIMARY KEY,
          schema_id integer NOT NULL,
          name text NOT NULL,
          connector text NOT NULL,
          associated_table_id integer,
          connection_id integer,
          connector_props jsonb NOT NULL,
          format_encode_options jsonb NOT NULL DEFAULT '{}'::jsonb
        );
        INSERT INTO rw_catalog.rw_schemas VALUES (1, 'public'), (2, 'other_schema');
        INSERT INTO rw_catalog.rw_secrets_raw VALUES (10, 1, '${STAGING_RW_SECRET_NAME}', true);
      `);

      const issuedSelectStatements: string[] = [];
      const issuedAlterStatements: string[] = [];
      const ssmReadNames: string[] = [];
      const baseSsm: SsmPort = {
        async getParameterDecrypted(name: string) {
          ssmReadNames.push(name);
          if (name === "/slock/aws-staging/RISINGWAVE_DATABASE_URL") {
            return {
              value: "postgresql://rw_admin:rwpw@staging.rw.internal:4566/dev",
              version: 3,
              lastModifiedDate: "2026-12-02T03:00:00.000Z",
              keyId: TEST_KMS_KEY_ARN,
            };
          }
          throw new Error(`unexpected SSM read: ${name}`);
        },
        async putSecureParameter() {
          throw new Error("unexpected SSM write");
        },
        async getParameterMetadata() {
          throw new Error("unexpected SSM metadata read");
        },
      };

      let failOnSelectOrdinal: number | null = null;
      const makeRwDeps = (): Parameters<typeof runCdcRoleOperation>[1] => ({
        migrationDatabaseUrl: undefined,
        ssm: baseSsm,
        async connectPg() {
          let selectOrdinal = 0;
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (text.trimStart().startsWith("ALTER SOURCE ")) {
                issuedAlterStatements.push(text);
                return { rows: [] };
              }
              selectOrdinal += 1;
              issuedSelectStatements.push(text);
              if (failOnSelectOrdinal === selectOrdinal) {
                const pgErr = Object.assign(
                  new Error(
                    "Failed to prepare the statement: sql parser error: sensitive_internal_detail",
                  ),
                  { name: "DatabaseError", code: "XX000" },
                );
                throw pgErr;
              }
              const res = await rwDb.query(text, values ? [...values] : []);
              return { rows: res.rows as Record<string, unknown>[] };
            },
            async close() {},
          };
        },
      });

      // 1. Missing source -> refuses without ALTER SOURCE
      const missingOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(missingOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "missing_rw_source",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 2. Wrong source ID -> refuses without ALTER SOURCE
      await rwDb.query(
        `INSERT INTO rw_catalog.rw_sources VALUES ($1, 1, $2, 'POSTGRES-CDC', NULL, NULL, $3::jsonb)`,
        [
          9999,
          STAGING_RW_SOURCE_NAME,
          JSON.stringify({
            password: { type: "secret", value: { value: STAGING_RW_SECRET_NAME } },
          }),
        ],
      );
      const wrongIdOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(wrongIdOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "unexpected_rw_source_id:9999",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 3. Password not bound to expected secret (e.g. plaintext or other secret) -> refuses
      await rwDb.exec("DELETE FROM rw_catalog.rw_sources");
      await rwDb.query(
        `INSERT INTO rw_catalog.rw_sources VALUES ($1, 1, $2, 'POSTGRES-CDC', NULL, NULL, $3::jsonb)`,
        [
          STAGING_RW_SOURCE_ID,
          STAGING_RW_SOURCE_NAME,
          JSON.stringify({
            password: { type: "plaintext", value: STAGING_RW_SECRET_NAME },
          }),
        ],
      );
      const plaintextPwOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(plaintextPwOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "rw_source_password_not_bound_to_expected_secret",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 4. Exact expected source 1680 + secret binding, but duplicate visible secret name in another schema -> refuses
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET connector_props = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({
            password: { type: "secret", value: { value: STAGING_RW_SECRET_NAME } },
          }),
          STAGING_RW_SOURCE_ID,
        ],
      );
      await rwDb.exec(
        `INSERT INTO rw_catalog.rw_secrets_raw VALUES (11, 2, '${STAGING_RW_SECRET_NAME}', true)`,
      );
      const dupSecretOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(dupSecretOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSecret",
        error: "RoleValidationError",
        violationDetail: "ambiguous_or_cross_schema_rw_secret",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 5. Same-name secret in another schema (id=11) is originally bound on source 1680 in rw_depend
      //    but INVISIBLE to caller in ACL-filtered rw_secrets, while public secret (id=10) IS visible -> refuses!
      await rwDb.exec(`
        UPDATE rw_catalog.rw_secrets_raw SET visible_to_caller = false WHERE id = 11;
        DELETE FROM rw_catalog.rw_depend;
        INSERT INTO rw_catalog.rw_depend VALUES (${STAGING_RW_SOURCE_ID}, 11);
      `);
      const hiddenBoundSecretOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(hiddenBoundSecretOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSecretDepend",
        error: "RoleValidationError",
        violationDetail: "rw_source_secret_dependency_mismatch",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 6. Another connector/format_encode property references the same bare secret name -> refuses at verifyRisingWaveSecretProps
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET format_encode_options = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({
            extra_token: { type: "secret", value: { value: STAGING_RW_SECRET_NAME } },
          }),
          STAGING_RW_SOURCE_ID,
        ],
      );
      const dupPropOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(dupPropOut).toEqual({
        ok: false,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        step: "verifyRisingWaveSecretProps",
        error: "RoleValidationError",
        violationDetail: "unexpected_duplicate_secret_name_prop_on_source",
      });
      expect(issuedAlterStatements).toEqual([]);

      // 7. Restore clean catalog and verify per-SELECT SQLSTATE pinpointing across all 4 preflight steps
      await rwDb.exec(`
        UPDATE rw_catalog.rw_sources SET format_encode_options = '{}'::jsonb WHERE id = ${STAGING_RW_SOURCE_ID};
        DELETE FROM rw_catalog.rw_depend;
        DELETE FROM rw_catalog.rw_secrets_raw WHERE id = 11;
        INSERT INTO rw_catalog.rw_depend VALUES (${STAGING_RW_SOURCE_ID}, 10);
      `);
      const expectedPreflightSteps = [
        "verifyRisingWaveSource",
        "verifyRisingWaveSecret",
        "verifyRisingWaveSecretProps",
        "verifyRisingWaveSecretDepend",
      ] as const;
      for (let i = 0; i < expectedPreflightSteps.length; i += 1) {
        failOnSelectOrdinal = i + 1;
        const stepErrOut = await runCdcRoleOperation(
          ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
          makeRwDeps(),
        );
        expect(stepErrOut).toEqual({
          ok: false,
          tier: "staging",
          mode: "reconnect-staging-rw-source",
          role: "slock_rw_cdc",
          step: expectedPreflightSteps[i],
          error: "DatabaseError",
          sqlstate: "XX000",
        });
        expect(JSON.stringify(stepErrOut)).not.toContain("sensitive_internal_detail");
        expect(issuedAlterStatements).toEqual([]);
      }
      failOnSelectOrdinal = null;

      // 8. Clean catalog where rw_depend proves source 1680 depends on visible public secret (id=10)
      //    -> issues schema-qualified ALTER SOURCE once, never reads CDC password, and every emitted
      //       SQL statement conforms to RisingWave 3.0.3 SQL parser syntax (no bare function after LATERAL).
      const assertRisingWave303SqlCompatible = (sql: string) => {
        // RisingWave v3.0.3 sqlparser rejects `LATERAL <func>(...)` with:
        // `sql parser error: expected subquery after LATERAL, found: <func>`
        if (/\bLATERAL\s+(?!\()/i.test(sql)) {
          throw new Error(`RisingWave 3.0.3 incompatible LATERAL table-function join: ${sql}`);
        }
      };
      expect(() =>
        assertRisingWave303SqlCompatible(
          "SELECT k FROM rw_catalog.rw_sources s CROSS JOIN LATERAL jsonb_object_keys(s.connector_props) AS k",
        ),
      ).toThrow(/expected|incompatible LATERAL/i);

      ssmReadNames.length = 0;
      issuedSelectStatements.length = 0;
      const okOut = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "reconnect-staging-rw-source"],
        makeRwDeps(),
      );
      expect(okOut).toEqual({
        ok: true,
        tier: "staging",
        mode: "reconnect-staging-rw-source",
        role: "slock_rw_cdc",
        rwSourceReconnected: {
          schemaName: "public",
          sourceName: STAGING_RW_SOURCE_NAME,
          sourceId: STAGING_RW_SOURCE_ID,
          secretName: STAGING_RW_SECRET_NAME,
        },
      });
      expect(ssmReadNames).toEqual(["/slock/aws-staging/RISINGWAVE_DATABASE_URL"]);
      expect(issuedSelectStatements).toHaveLength(4);
      for (const sql of [...issuedSelectStatements, ...issuedAlterStatements]) {
        assertRisingWave303SqlCompatible(sql);
        expect(sql).not.toMatch(/\bLATERAL\b/i);
      }
      expect(issuedSelectStatements[2]).toContain(
        "CROSS JOIN jsonb_object_keys(s.connector_props) AS k",
      );
      expect(issuedSelectStatements[2]).toContain(
        "CROSS JOIN jsonb_object_keys(s.format_encode_options) AS k",
      );
      expect(issuedAlterStatements).toEqual([
        `ALTER SOURCE "public"."${STAGING_RW_SOURCE_NAME}" CONNECTOR WITH (password = SECRET "public"."${STAGING_RW_SECRET_NAME}")`,
      ]);
    } finally {
      await rwDb.close();
    }
  });

  it("includes confirmedFlushLsn in verify-only slot summaries and rejects malformed LSN values", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.staging);
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_console_recreate_drill WITH LOGIN REPLICATION;
      `);
      let fakeConfirmedFlushLsn: string | null = "0/1A2B3C4D";
      const { ssm } = createInMemorySsm({});
      const makeVerifyDeps = (): Parameters<typeof runCdcRoleOperation>[1] => ({
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-staging-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (text.includes("FROM pg_replication_slots")) {
                return {
                  rows: [
                    {
                      slot_name: "slock_rw_staging_cdc_v3_slot",
                      slot_type: "logical",
                      plugin: "pgoutput",
                      active: true,
                      wal_status: "reserved",
                      confirmed_flush_lsn: fakeConfirmedFlushLsn,
                    },
                  ],
                };
              }
              return inner.query(text, values);
            },
            async close() {
              await inner.close();
            },
          };
        },
      });

      const okVerify = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only", "--role", "slock_console_recreate_drill"],
        makeVerifyDeps(),
      );
      expect(okVerify).toMatchObject({
        ok: true,
        slots: [
          {
            slotName: "slock_rw_staging_cdc_v3_slot",
            slotType: "logical",
            plugin: "pgoutput",
            active: true,
            walStatus: "reserved",
            confirmedFlushLsn: "0/1A2B3C4D",
          },
        ],
      });

      fakeConfirmedFlushLsn = "not-an-lsn-secret";
      const badLsnVerify = await runCdcRoleOperation(
        ["--tier", "staging", "--mode", "verify-only", "--role", "slock_console_recreate_drill"],
        makeVerifyDeps(),
      );
      expect(badLsnVerify).toEqual({
        ok: false,
        tier: "staging",
        mode: "verify-only",
        role: "slock_console_recreate_drill",
        step: "verifyRoleAndPrivileges",
        error: "ConfigValidationError",
      });
    } finally {
      await db.close();
    }
  });

  it("enforces --expected-password-ssm-version pre-wait and mid-wait on prod recreate/revoke, and supports Phase 2 legacy prod slock_rw_cdc revoke-grants without reading SSM password", async () => {
    expect(
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "recreate-and-grant",
        "--wait-for-role-absent-seconds",
        "600",
        "--expected-password-ssm-version",
        "5",
      ]),
    ).toEqual({
      tier: "prod",
      mode: "recreate-and-grant",
      role: "slock_dist_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 600,
      expectedPasswordSsmVersion: 5,
    });
    expect(
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "revoke-grants",
        "--expected-password-ssm-version",
        "5",
      ]),
    ).toEqual({
      tier: "prod",
      mode: "revoke-grants",
      role: "slock_dist_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 0,
      expectedPasswordSsmVersion: 5,
    });
    expect(
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "terminate-cdc-walsender",
        "--expected-stale-role-oid",
        "49152",
      ]),
    ).toEqual({
      tier: "prod",
      mode: "terminate-cdc-walsender",
      role: "slock_dist_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 0,
      expectedStaleRoleOid: 49152,
    });
    expect(parseCdcRoleArgs(["--tier", "prod", "--mode", "check-prod-rw-source"])).toEqual({
      tier: "prod",
      mode: "check-prod-rw-source",
      role: "slock_dist_rw_cdc",
      probeWal2jsonSlot: false,
      waitForRoleAbsentSeconds: 0,
    });

    // Reject missing --expected-password-ssm-version on prod recreate-and-grant / revoke-grants
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "recreate-and-grant"]),
    ).toThrow();
    expect(() => parseCdcRoleArgs(["--tier", "prod", "--mode", "revoke-grants"])).toThrow();
    // Reject missing or misplaced --expected-stale-role-oid
    expect(() =>
      parseCdcRoleArgs(["--tier", "prod", "--mode", "terminate-cdc-walsender"]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "verify-only",
        "--expected-stale-role-oid",
        "49152",
      ]),
    ).toThrow();

    // Reject invalid flag combinations
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "staging",
        "--mode",
        "recreate-and-grant",
        "--expected-password-ssm-version",
        "1",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "preflight-audit",
        "--expected-password-ssm-version",
        "1",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "revoke-grants",
        "--role",
        "slock_rw_cdc",
        "--expected-password-ssm-version",
        "1",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "recreate-and-grant",
        "--expected-password-ssm-version",
        "0",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "staging",
        "--mode",
        "terminate-cdc-walsender",
        "--expected-stale-role-oid",
        "49152",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs([
        "--tier",
        "prod",
        "--mode",
        "terminate-cdc-walsender",
        "--role",
        "slock_rw_cdc",
        "--expected-stale-role-oid",
        "49152",
      ]),
    ).toThrow();
    expect(() =>
      parseCdcRoleArgs(["--tier", "staging", "--mode", "check-prod-rw-source"]),
    ).toThrow();

    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.prod, {
        apply0844: false,
      });
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        GRANT pg_monitor, pg_signal_backend TO neon_superuser;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
        GRANT USAGE ON SCHEMA public TO slock_dist_rw_cdc;
        GRANT SELECT ON TABLE public.channels TO slock_dist_rw_cdc;
        CREATE ROLE slock_rw_cdc WITH LOGIN REPLICATION;
        GRANT USAGE ON SCHEMA public TO slock_rw_cdc;
        GRANT SELECT ON TABLE public.servers TO slock_rw_cdc;
      `);

      const ssmReadNames: string[] = [];
      const { ssm: baseSsm } = createInMemorySsm({
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD": {
          value: "ExactVaultRisingWavePassword!2026",
          version: 2,
          lastModifiedDate: "2026-12-02T10:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });
      const trackedSsm: SsmPort = {
        async getParameterDecrypted(name) {
          ssmReadNames.push(name);
          return baseSsm.getParameterDecrypted(name);
        },
        putSecureParameter: (name, value, keyId) => baseSsm.putSecureParameter(name, value, keyId),
        getParameterMetadata: (name) => baseSsm.getParameterMetadata(name),
      };

      let simulatedNowMs = 10_000;
      let swapSsmDuringWait = false;
      let simulatedLegacySessions = 0;

      const makeDeps = (): Parameters<typeof runCdcRoleOperation>[1] => ({
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm: trackedSsm,
        nowMs: () => simulatedNowMs,
        async sleepMs(ms) {
          simulatedNowMs += ms;
          await db.exec(`
            RESET SESSION AUTHORIZATION;
            SET SESSION AUTHORIZATION neondb_owner;
            REVOKE ALL PRIVILEGES ON TABLE public.channels FROM slock_dist_rw_cdc;
            REVOKE ALL PRIVILEGES ON SCHEMA public FROM slock_dist_rw_cdc;
            DROP ROLE IF EXISTS slock_dist_rw_cdc;
          `);
          if (swapSsmDuringWait) {
            await baseSsm.putSecureParameter(
              "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
              "UnexpectedRotatedPassword!2026",
              TEST_KMS_KEY_ARN,
            );
          }
        },
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          if (
            parsed.username === "slock_dist_rw_cdc" &&
            decodeURIComponent(parsed.password) !== "ExactVaultRisingWavePassword!2026"
          ) {
            throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
          }
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (
                simulatedLegacySessions > 0 &&
                text.includes("FROM pg_stat_activity") &&
                values?.[0] === "slock_rw_cdc"
              ) {
                return { rows: [{ cnt: simulatedLegacySessions }] };
              }
              return inner.query(text, values);
            },
            async close() {
              await inner.close();
            },
          };
        },
      });

      // 0. Missing --expected-password-ssm-version on prod recreate/revoke fails closed at config
      const missingPinRecreate = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "recreate-and-grant"],
        makeDeps(),
      );
      expect(missingPinRecreate).toEqual({
        ok: false,
        step: "config",
        error: "ConfigValidationError",
      });
      const missingPinRevoke = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants"],
        makeDeps(),
      );
      expect(missingPinRevoke).toEqual({
        ok: false,
        step: "config",
        error: "ConfigValidationError",
      });

      // 1. Pre-wait version mismatch on revoke-grants -> exits before stripping grants
      const badRevokeVer = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--expected-password-ssm-version", "3"],
        makeDeps(),
      );
      expect(badRevokeVer).toEqual({
        ok: false,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_dist_rw_cdc",
        step: "precheckSsmAndManifest",
        error: "RoleValidationError",
        violationDetail: "unexpected_ssm_password_version:2!=3",
      });
      const stillGranted = await db.query<{ has_sel: boolean }>(
        "SELECT has_table_privilege('slock_dist_rw_cdc', 'public.channels', 'SELECT') AS has_sel",
      );
      expect(stillGranted.rows[0].has_sel).toBe(true);

      // 2. Pre-wait version mismatch on recreate-and-grant -> exits before entering waitForRoleAbsent
      const badRecreateVer = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "30",
          "--expected-password-ssm-version",
          "3",
        ],
        makeDeps(),
      );
      expect(badRecreateVer).toEqual({
        ok: false,
        tier: "prod",
        mode: "recreate-and-grant",
        role: "slock_dist_rw_cdc",
        step: "precheckSsmAndManifest",
        error: "RoleValidationError",
        violationDetail: "unexpected_ssm_password_version:2!=3",
      });

      // 3. Mid-wait SSM version swap -> caught immediately after waitForRoleAbsent before CREATE ROLE!
      swapSsmDuringWait = true;
      const swappedDuringWaitOut = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "30",
          "--expected-password-ssm-version",
          "2",
        ],
        makeDeps(),
      );
      expect(swappedDuringWaitOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "recreate-and-grant",
        role: "slock_dist_rw_cdc",
        step: "preparePasswordAndSsm",
        error: "RoleValidationError",
        violationDetail: "ssm_password_version_changed_during_wait:3!=2",
      });
      swapSsmDuringWait = false;

      // 4. Matching pinned version (now 4 after restoring expected password) -> recreates cleanly
      await baseSsm.putSecureParameter(
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
        "ExactVaultRisingWavePassword!2026",
        TEST_KMS_KEY_ARN,
      );
      const pinnedRecreateOk = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--expected-password-ssm-version",
          "4",
        ],
        makeDeps(),
      );
      expect(pinnedRecreateOk).toMatchObject({
        ok: true,
        tier: "prod",
        mode: "recreate-and-grant",
        role: "slock_dist_rw_cdc",
        ssmPasswordReceipt: {
          name: "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
          before: { version: 4 },
        },
        loginVerified: true,
      });

      // 5. Phase 2 legacy prod `slock_rw_cdc` revoke-grants:
      //    - Reads ZERO SSM parameters (`MIGRATION_URL` only)
      //    - Refuses when active sessions > 0, then revokes cleanly when 0
      ssmReadNames.length = 0;
      simulatedLegacySessions = 2;
      const busyLegacyRevoke = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--role", "slock_rw_cdc"],
        makeDeps(),
      );
      expect(busyLegacyRevoke).toEqual({
        ok: false,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_rw_cdc",
        step: "beginRevoke",
        error: "RoleValidationError",
        violationDetail: "role_has_active_sessions:2",
      });
      expect(ssmReadNames).toEqual([]);
      const legacyStillGranted = await db.query<{ has_sel: boolean }>(
        "SELECT has_table_privilege('slock_rw_cdc', 'public.servers', 'SELECT') AS has_sel",
      );
      expect(legacyStillGranted.rows[0].has_sel).toBe(true);

      simulatedLegacySessions = 0;
      const cleanLegacyRevoke = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "revoke-grants", "--role", "slock_rw_cdc"],
        makeDeps(),
      );
      expect(cleanLegacyRevoke).toEqual({
        ok: true,
        tier: "prod",
        mode: "revoke-grants",
        role: "slock_rw_cdc",
        ownedObjectCount: 0,
        explicitGrantCount: 0,
      });
      expect(ssmReadNames).toEqual([]);
      const legacyAfterRevoke = await db.query<{ has_sel: boolean }>(
        "SELECT has_table_privilege('slock_rw_cdc', 'public.servers', 'SELECT') AS has_sel",
      );
      expect(legacyAfterRevoke.rows[0].has_sel).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("executes real PGlite SQL for walsender OID proof + single-transaction terminate-cdc-walsender, enforcing pre-recreation OID, backend_start, non-existent role, and non-CDC slot tolerance", async () => {
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.prod, {
        apply0844: false,
      });
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        GRANT pg_monitor, pg_signal_backend TO neon_superuser;
        CREATE ROLE other_replication_user WITH LOGIN REPLICATION;
        CREATE ROLE "Neon-Wal-Proposer" WITH LOGIN REPLICATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
      `);

      const { ssm } = createInMemorySsm({
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD": {
          value: "ExactVaultRisingWavePassword!2026",
          version: 1,
          lastModifiedDate: "2026-12-02T11:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      const baseDeps = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm,
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          return createPgliteSession(db, parsed.username);
        },
      };

      // Preflight-audit records the pre-delete `roleOid` of `slock_dist_rw_cdc`, then human drops it
      const preflightBeforeDelete = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "preflight-audit"],
        baseDeps,
      );
      expect(preflightBeforeDelete).toMatchObject({
        ok: true,
        canReadAllStats: true,
        canSignalBackend: true,
        activeSessionCount: 0,
      });
      if (!preflightBeforeDelete.ok || preflightBeforeDelete.roleOid === undefined) {
        throw new Error("expected roleOid in preflight-audit");
      }
      const staleDeletedRoleOid = preflightBeforeDelete.roleOid;
      expect(preflightBeforeDelete.currentWalLsn).toMatch(/^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/);

      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        DROP ROLE slock_dist_rw_cdc;
      `);

      const recreateOut = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--expected-password-ssm-version",
          "1",
        ],
        baseDeps,
      );
      expect(recreateOut.ok).toBe(true);

      const oidRes = await db.query<{ new_oid: string; other_oid: string; proposer_oid: string }>(`
        SELECT
          (SELECT oid::text FROM pg_roles WHERE rolname = 'slock_dist_rw_cdc') AS new_oid,
          (SELECT oid::text FROM pg_roles WHERE rolname = 'other_replication_user') AS other_oid,
          (SELECT oid::text FROM pg_roles WHERE rolname = 'Neon-Wal-Proposer') AS proposer_oid
      `);
      const recreatedRoleOid = Number(oidRes.rows[0].new_oid);
      const otherLiveRoleOid = Number(oidRes.rows[0].other_oid);
      const proposerRoleOid = Number(oidRes.rows[0].proposer_oid);
      expect(recreatedRoleOid).not.toBe(staleDeletedRoleOid);

      // Install real PostgreSQL temporary views (`pg_temp` precedes `pg_catalog` for unqualified
      // relation lookups while `verifyRoleAndColumnPrivileges` ignores `^pg_(toast|temp)`), so
      // every `listReplicationSlots`, `verifyStaleWalsender`, and `terminateStaleWalsender` query
      // executes 100% inside PGlite's real PostgreSQL SQL engine without JS query stubbing!
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION cloud_admin;
        CREATE TEMP TABLE mock_slot_state (
          slot_name text PRIMARY KEY,
          slot_type text NOT NULL,
          plugin text,
          active boolean NOT NULL,
          active_pid integer,
          wal_status text,
          confirmed_flush_lsn pg_lsn,
          usesysid oid,
          usename text,
          backend_start timestamptz
        );
        CREATE TEMP VIEW pg_replication_slots AS
          SELECT slot_name, slot_type, plugin, active, active_pid, wal_status, confirmed_flush_lsn
            FROM mock_slot_state;
        CREATE TEMP VIEW pg_stat_replication AS
          SELECT active_pid AS pid, usesysid, usename, backend_start
            FROM mock_slot_state
           WHERE active AND usesysid IS NOT NULL;
        GRANT ALL ON mock_slot_state TO neondb_owner;
        GRANT SELECT ON mock_slot_state, pg_replication_slots, pg_stat_replication TO PUBLIC;
        INSERT INTO mock_slot_state VALUES
          ('${PROD_CDC_SLOT_NAME}', 'logical', 'pgoutput', false, NULL, 'reserved', '0/100'::pg_lsn, NULL, NULL, NULL),
          ('wal_proposer_slot', 'physical', NULL, true, 501, 'reserved', NULL, ${proposerRoleOid}::oid, 'Neon-Wal-Proposer', '2026-12-03T00:00:00.000000Z'::timestamptz);
        SET SESSION AUTHORIZATION neondb_owner;
      `);

      let forceMissingSignalCap = false;
      let mutateBeforeTerminateSql: string | null = null;
      let injectBadTimestampOnCdcSlot: string | null = null;
      let failPostTerminateSlotRead = false;
      const terminatedPids: number[] = [];
      const ssmReadsInVerifyOrTerminate: string[] = [];

      const slotDeps: Parameters<typeof runCdcRoleOperation>[1] = {
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm: {
          async getParameterDecrypted(name) {
            ssmReadsInVerifyOrTerminate.push(name);
            return null;
          },
          async putSecureParameter() {
            throw new Error("unexpected SSM write");
          },
          async getParameterMetadata() {
            throw new Error("unexpected SSM metadata read");
          },
        },
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (forceMissingSignalCap && text.includes("can_signal_backend")) {
                return { rows: [{ can_read_all_stats: true, can_signal_backend: false }] };
              }
              if (
                failPostTerminateSlotRead &&
                text.includes("pg_current_wal_lsn()::text AS current_wal_lsn")
              ) {
                failPostTerminateSlotRead = false;
                return { rows: [{ current_wal_lsn: "invalid-post-terminate-lsn" }] };
              }
              if (text.includes("pg_terminate_backend(s.active_pid)")) {
                if (mutateBeforeTerminateSql !== null) {
                  const mutation = mutateBeforeTerminateSql;
                  mutateBeforeTerminateSql = null;
                  await db.exec(mutation);
                }
                // Execute the exact unmodified SQL query inside PGlite's PostgreSQL engine!
                // If any JOIN/WHERE predicate fails, PostgreSQL returns `rows: []` (0 rows).
                // If all 5 predicates match (`rows.length === 1`), PGlite's single-process WASM
                // backend returns `{ terminated: false }` for synthetic PID 7701, so we record
                // the signal and clear the slot row.
                const realRes = await inner.query(text, values);
                if (realRes.rows.length === 1) {
                  const targetPid = Number(values?.[1]);
                  terminatedPids.push(targetPid);
                  await db.exec(`
                    UPDATE pg_temp.mock_slot_state
                       SET active = false, active_pid = NULL, usesysid = NULL, usename = NULL, backend_start = NULL
                     WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
                  `);
                  return { rows: [{ terminated: true }] };
                }
                return realRes;
              }
              const res = await inner.query(text, values);
              if (
                injectBadTimestampOnCdcSlot !== null &&
                text.includes("walsender_backend_start")
              ) {
                return {
                  rows: res.rows.map((r) =>
                    r.slot_name === PROD_CDC_SLOT_NAME
                      ? { ...r, walsender_backend_start: injectBadTimestampOnCdcSlot }
                      : r,
                  ),
                };
              }
              return res;
            },
            async close() {
              await inner.close();
            },
          };
        },
      };

      const termArgs = [
        "--tier",
        "prod",
        "--mode",
        "terminate-cdc-walsender",
        "--expected-stale-role-oid",
        String(staleDeletedRoleOid),
      ];

      // 1. Inactive slot -> terminate-cdc-walsender refuses without calling pg_terminate_backend
      const inactiveTermOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(inactiveTermOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_slot_not_active",
      });
      expect(terminatedPids).toEqual([]);

      // 2. Active walsender under deleted Console role's stale OID (`usename = null`), alongside
      //    physical `wal_proposer_slot` running under uppercase+hyphen role `"Neon-Wal-Proposer"`!
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET active = true,
               active_pid = 7701,
               usesysid = ${staleDeletedRoleOid}::oid,
               usename = NULL,
               backend_start = '2026-12-03T10:14:00.123456Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);
      const staleVerifyOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "verify-only"],
        slotDeps,
      );
      expect(staleVerifyOut).toMatchObject({
        ok: true,
        tier: "prod",
        mode: "verify-only",
        role: "slock_dist_rw_cdc",
        slots: [
          {
            slotName: PROD_CDC_SLOT_NAME,
            active: true,
            activePid: 7701,
            walsenderUsesysid: staleDeletedRoleOid,
            walsenderUsename: null,
            walsenderIsTargetRole: false,
            walsenderIsNewRole: false,
            walsenderBackendStart: "2026-12-03T10:14:00.123456Z",
          },
          {
            slotName: "wal_proposer_slot",
            active: true,
            activePid: 501,
            walsenderUsesysid: proposerRoleOid,
            walsenderUsename: null,
            walsenderIsTargetRole: false,
            walsenderIsNewRole: false,
          },
        ],
      });
      if (staleVerifyOut.ok && staleVerifyOut.slots) {
        expect(typeof staleVerifyOut.slots[0].lagBytes).toBe("number");
      }

      // 2b. Escaped SAFE_PG_TIMESTAMP_RE rejects '=' / uppercase junk that unescaped `[+-Z]` would allow
      injectBadTimestampOnCdcSlot = "2026-12-03T10:14:00=BADZ";
      const badTsVerifyOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "verify-only"],
        slotDeps,
      );
      expect(badTsVerifyOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "verify-only",
        role: "slock_dist_rw_cdc",
        step: "verifyRoleAndPrivileges",
        error: "ConfigValidationError",
      });
      injectBadTimestampOnCdcSlot = null;

      // 3. Refuses if caller lacks pg_signal_backend
      forceMissingSignalCap = true;
      const missingSignalOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(missingSignalOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyBackendSignalCapabilities",
        error: "RoleValidationError",
        violationDetail: "missing_pg_signal_backend",
      });
      forceMissingSignalCap = false;

      // 4. Refuses when an unrelated live replication role (`other_replication_user`) occupies the slot!
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${otherLiveRoleOid}::oid,
               usename = 'other_replication_user'
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);
      const otherRoleOnSlotOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(otherRoleOnSlotOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_role_still_exists_in_pg_roles",
      });
      // Even if someone passes `otherLiveRoleOid` as `--expected-stale-role-oid`, refuses because that OID still exists in `pg_roles`!
      const liveOidPassedOut = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "terminate-cdc-walsender",
          "--expected-stale-role-oid",
          String(otherLiveRoleOid),
        ],
        slotDeps,
      );
      expect(liveOidPassedOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "expected_stale_role_oid_still_exists_in_pg_roles",
      });
      // And if a different deleted OID (`staleDeletedRoleOid + 999`) occupies the slot, refuses on OID mismatch!
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${staleDeletedRoleOid + 999}::oid,
               usename = NULL
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);
      const wrongStaleOidOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(wrongStaleOidOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyStaleWalsender",
        error: "RoleValidationError",
        violationDetail: `prod_cdc_walsender_unexpected_role_oid:${staleDeletedRoleOid + 999}!=${staleDeletedRoleOid}`,
      });
      expect(terminatedPids).toEqual([]);

      // Restore exact pre-delete stale OID on PID 7701
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${staleDeletedRoleOid}::oid,
               usename = NULL,
               backend_start = '2026-12-03T10:14:00.123456Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);

      // 5. Race between inspection and signal: connection swaps `backend_start` (or `usesysid`) right
      //    before `pg_terminate_backend` -> real PGlite SQL predicate rejects with 0 rows, NO signal sent!
      mutateBeforeTerminateSql = `
        UPDATE pg_temp.mock_slot_state
           SET backend_start = '2026-12-03T10:19:59.999999Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `;
      const racedBackendStartOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(racedBackendStartOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "terminateStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_terminate_not_applied",
      });
      expect(terminatedPids).toEqual([]);

      mutateBeforeTerminateSql = `
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${recreatedRoleOid}::oid,
               usename = 'slock_dist_rw_cdc'
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `;
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${staleDeletedRoleOid}::oid,
               usename = NULL,
               backend_start = '2026-12-03T10:14:00.123456Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);
      const racedRoleSwapOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(racedRoleSwapOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "terminateStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_terminate_not_applied",
      });
      expect(terminatedPids).toEqual([]);

      // Restore exact pre-delete stale OID on PID 7701
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET usesysid = ${staleDeletedRoleOid}::oid,
               usename = NULL,
               backend_start = '2026-12-03T10:14:00.123456Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);

      // 5c. Replacement role disappears right before signal (under READ COMMITTED) -> real PGlite
      //     `EXISTS (SELECT 1 FROM pg_roles nr WHERE nr.rolname = $4 AND nr.oid = $5::oid ...)`
      //     returns false -> 0 rows, ZERO signals sent!
      mutateBeforeTerminateSql = `
        ALTER ROLE slock_dist_rw_cdc RENAME TO slock_dist_rw_cdc_vanished;
      `;
      const vanishedReplacementOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(vanishedReplacementOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "terminateStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_terminate_not_applied",
      });
      expect(terminatedPids).toEqual([]);

      // 5d. Replacement role is swapped under the same name with a different OID right before signal
      //     -> `nr.oid = $5::oid` returns false -> 0 rows, ZERO signals sent!
      mutateBeforeTerminateSql = `
        ALTER ROLE slock_dist_rw_cdc RENAME TO slock_dist_rw_cdc_prior_verified;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
      `;
      const replacedSameNameOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(replacedSameNameOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "terminateStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_terminate_not_applied",
      });
      expect(terminatedPids).toEqual([]);

      // 6. Refuses if recreated role posture/privileges are not clean
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        GRANT SELECT ON TABLE public.inbox_notification_facts TO slock_dist_rw_cdc;
      `);
      const dirtyRoleTermOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(dirtyRoleTermOut).toMatchObject({
        ok: false,
        step: "verifyRoleAndPrivileges",
        violationDetail: "unexpected_select_on_non_published_table:public.inbox_notification_facts",
      });
      expect(terminatedPids).toEqual([]);
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        REVOKE SELECT ON TABLE public.inbox_notification_facts FROM slock_dist_rw_cdc;
      `);

      // 7a. If post-signal slot readback fails AFTER `pg_terminate_backend` already fired, failure
      //     output MUST report `step: "postTerminateReport"` AND `terminatedBackends: 1`!
      failPostTerminateSlotRead = true;
      const postSignalErrOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(postSignalErrOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "postTerminateReport",
        error: "ConfigValidationError",
        terminatedBackends: 1,
        terminatedWalsender: {
          slotName: PROD_CDC_SLOT_NAME,
          pid: 7701,
          previousUsesysid: staleDeletedRoleOid,
          previousUsename: null,
          previousBackendStart: "2026-12-03T10:14:00.123456Z",
        },
      });
      expect(terminatedPids).toEqual([7701]);
      terminatedPids.length = 0;

      // Re-arm PID 7701 to verify normal end-to-end success path
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET active = true,
               active_pid = 7701,
               usesysid = ${staleDeletedRoleOid}::oid,
               usename = NULL,
               backend_start = '2026-12-03T10:14:00.123456Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);

      // 7b. Clean role + exact pre-recreation stale OID + matching backend_start -> terminates ONLY PID 7701
      const okTermOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(okTermOut).toMatchObject({
        ok: true,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        terminatedBackends: 1,
        terminatedWalsender: {
          slotName: PROD_CDC_SLOT_NAME,
          pid: 7701,
          previousUsesysid: staleDeletedRoleOid,
          previousUsename: null,
          previousBackendStart: "2026-12-03T10:14:00.123456Z",
        },
      });
      expect(terminatedPids).toEqual([7701]);
      expect(ssmReadsInVerifyOrTerminate).toEqual([]);

      // 8. RisingWave reconnects on PID 7702 as recreated slock_dist_rw_cdc -> verify-only proves
      //    walsenderIsNewRole=true and terminate-cdc-walsender refuses to kill the new walsender!
      await db.exec(`
        UPDATE pg_temp.mock_slot_state
           SET active = true,
               active_pid = 7702,
               usesysid = ${recreatedRoleOid}::oid,
               usename = 'slock_dist_rw_cdc',
               backend_start = '2026-12-03T10:21:05.654321Z'::timestamptz
         WHERE slot_name = '${PROD_CDC_SLOT_NAME}'
      `);
      const newVerifyOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "verify-only"],
        slotDeps,
      );
      expect(newVerifyOut).toMatchObject({
        ok: true,
        slots: [
          {
            slotName: PROD_CDC_SLOT_NAME,
            active: true,
            activePid: 7702,
            walsenderUsesysid: recreatedRoleOid,
            walsenderUsename: "slock_dist_rw_cdc",
            walsenderIsTargetRole: true,
            walsenderIsNewRole: true,
            walsenderBackendStart: "2026-12-03T10:21:05.654321Z",
          },
          {
            slotName: "wal_proposer_slot",
            active: true,
            activePid: 501,
            walsenderUsesysid: proposerRoleOid,
            walsenderUsename: null,
          },
        ],
      });

      const alreadyNewTermOut = await runCdcRoleOperation(termArgs, slotDeps);
      expect(alreadyNewTermOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "terminate-cdc-walsender",
        role: "slock_dist_rw_cdc",
        step: "verifyStaleWalsender",
        error: "RoleValidationError",
        violationDetail: "prod_cdc_walsender_already_new_role",
      });
      expect(terminatedPids).toEqual([7701]);
    } finally {
      await db.close();
    }
  });

  it("check-prod-rw-source runs inside START TRANSACTION READ ONLY without LATERAL, enforces username=slock_dist_rw_cdc & slot.name=slock_dist_cdc_slot, and handles ACL-filtered vs visible secrets", async () => {
    const rwDb = new PGlite();
    try {
      await rwDb.exec(`
        CREATE ROLE rw_admin LOGIN;
        CREATE ROLE slock_app_rw LOGIN;
        CREATE SCHEMA rw_catalog;
        CREATE TABLE rw_catalog.rw_users (
          id integer PRIMARY KEY,
          name text NOT NULL
        );
        CREATE TABLE rw_catalog.rw_schemas (
          id integer PRIMARY KEY,
          name text NOT NULL
        );
        CREATE TABLE rw_catalog.rw_secrets_raw (
          id integer PRIMARY KEY,
          schema_id integer NOT NULL,
          name text NOT NULL,
          visible_to_caller boolean NOT NULL DEFAULT false
        );
        CREATE VIEW rw_catalog.rw_secrets AS
          SELECT id, schema_id, name
            FROM rw_catalog.rw_secrets_raw
           WHERE visible_to_caller;
        CREATE TABLE rw_catalog.rw_depend (
          objid integer NOT NULL,
          refobjid integer NOT NULL,
          PRIMARY KEY (objid, refobjid)
        );
        CREATE TABLE rw_catalog.rw_sources (
          id integer PRIMARY KEY,
          schema_id integer NOT NULL,
          owner integer NOT NULL,
          name text NOT NULL,
          connector text NOT NULL,
          associated_table_id integer,
          connection_id integer,
          connector_props jsonb NOT NULL,
          format_encode_options jsonb NOT NULL DEFAULT '{}'::jsonb
        );
        GRANT USAGE ON SCHEMA rw_catalog TO rw_admin, slock_app_rw;
        GRANT SELECT ON ALL TABLES IN SCHEMA rw_catalog TO rw_admin, slock_app_rw;
        INSERT INTO rw_catalog.rw_users VALUES (1, 'rw_admin'), (2, 'slock_app_rw');
        INSERT INTO rw_catalog.rw_schemas VALUES (1, 'public');
        INSERT INTO rw_catalog.rw_secrets_raw VALUES (42, 1, 'prod_slock_dist_cdc_secret', false);
        INSERT INTO rw_catalog.rw_depend VALUES (2048, 42);
      `);
      await rwDb.query(
        `INSERT INTO rw_catalog.rw_sources
         VALUES (2048, 1, 1, $1, 'POSTGRES-CDC', NULL, NULL, $2::jsonb)`,
        [
          PROD_RW_SOURCE_NAME,
          JSON.stringify({
            "slot.name": { type: "plaintext", value: PROD_CDC_SLOT_NAME },
            username: { type: "plaintext", value: "slock_dist_rw_cdc" },
            password: { type: "secret", value: { value: "prod_slock_dist_cdc_secret" } },
          }),
        ],
      );

      const ssmReadNames: string[] = [];
      const issuedStatements: string[] = [];
      let loginAsRole = "slock_app_rw";

      const makeCheckDeps = (): Parameters<typeof runCdcRoleOperation>[1] => ({
        migrationDatabaseUrl: undefined,
        ssm: {
          async getParameterDecrypted(name) {
            ssmReadNames.push(name);
            if (name === "/raft/prod/RISINGWAVE_DATABASE_URL") {
              return {
                value: `postgresql://${loginAsRole}:rwpw@prod.rw.internal:4566/dev`,
                version: 3,
                lastModifiedDate: "2026-12-02T12:00:00.000Z",
                keyId: TEST_KMS_KEY_ARN,
              };
            }
            throw new Error(`unexpected SSM read: ${name}`);
          },
          async putSecureParameter() {
            throw new Error("unexpected SSM write");
          },
          async getParameterMetadata() {
            throw new Error("unexpected SSM metadata read");
          },
        },
        async connectPg(connStr) {
          const parsed = new URL(connStr);
          await rwDb.query("RESET ROLE");
          await rwDb.query(`SET ROLE "${parsed.username}"`);
          return {
            async query(text: string, values?: readonly unknown[]) {
              issuedStatements.push(text);
              const res = await rwDb.query(text, values ? [...values] : []);
              if (text.includes("version() AS rw_version")) {
                return {
                  rows: (res.rows as Record<string, unknown>[]).map((r) => ({
                    ...r,
                    rw_version: "PostgreSQL 13.14.0-RisingWave-3.1.0 (abcd1234)",
                  })),
                };
              }
              return { rows: res.rows as Record<string, unknown>[] };
            },
            async close() {
              await rwDb.query("RESET ROLE").catch(() => {});
            },
          };
        },
      });

      // 1. Serving role (`slock_app_rw`): secret is ACL-hidden in rw_secrets, still succeeds inside START TRANSACTION READ ONLY
      const appCheckOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(appCheckOut).toEqual({
        ok: true,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        rwSourceChecked: {
          risingwaveVersion: "3.1.0",
          schemaName: "public",
          sourceName: PROD_RW_SOURCE_NAME,
          sourceId: 2048,
          connector: "POSTGRES-CDC",
          slotName: PROD_CDC_SLOT_NAME,
          databaseUser: "slock_dist_rw_cdc",
          secretName: "prod_slock_dist_cdc_secret",
          currentUser: "slock_app_rw",
          sourceOwnerMatchesCurrentUser: false,
          secretVisibleInCatalog: false,
          secretId: null,
          secretDependencyMatched: false,
          dependencyRefIds: [42],
        },
      });
      expect(ssmReadNames).toEqual(["/raft/prod/RISINGWAVE_DATABASE_URL"]);
      expect(issuedStatements[0]).toBe("START TRANSACTION READ ONLY");
      expect(issuedStatements[issuedStatements.length - 1]).toBe("ROLLBACK");
      expect(issuedStatements).toHaveLength(6);
      for (const sql of issuedStatements.slice(1, -1)) {
        expect(sql.trimStart()).toMatch(/^SELECT\b/i);
        expect(sql).not.toMatch(/\bLATERAL\b/i);
        expect(sql).not.toMatch(/\b(ALTER|CREATE|DROP|INSERT|UPDATE|DELETE)\b/i);
      }

      // 2. Missing `username` (e.g. wrong `database.user` key) -> fails closed!
      await rwDb.exec("RESET ROLE;");
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET connector_props = $1::jsonb WHERE id = 2048`,
        [
          JSON.stringify({
            "slot.name": { type: "plaintext", value: PROD_CDC_SLOT_NAME },
            "database.user": { type: "plaintext", value: "slock_dist_rw_cdc" },
            password: { type: "secret", value: { value: "prod_slock_dist_cdc_secret" } },
          }),
        ],
      );
      const missingUsernameOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(missingUsernameOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "unexpected_rw_source_username:missing",
      });

      // 3. Mismatched `username` -> fails closed!
      await rwDb.exec("RESET ROLE;");
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET connector_props = $1::jsonb WHERE id = 2048`,
        [
          JSON.stringify({
            "slot.name": { type: "plaintext", value: PROD_CDC_SLOT_NAME },
            username: { type: "plaintext", value: "slock_rw_cdc" },
            password: { type: "secret", value: { value: "prod_slock_dist_cdc_secret" } },
          }),
        ],
      );
      const wrongUsernameOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(wrongUsernameOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "unexpected_rw_source_username:slock_rw_cdc",
      });

      // 4. Mismatched `slot.name` -> fails closed!
      await rwDb.exec("RESET ROLE;");
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET connector_props = $1::jsonb WHERE id = 2048`,
        [
          JSON.stringify({
            "slot.name": { type: "plaintext", value: "wrong_slot_name" },
            username: { type: "plaintext", value: "slock_dist_rw_cdc" },
            password: { type: "secret", value: { value: "prod_slock_dist_cdc_secret" } },
          }),
        ],
      );
      const wrongSlotOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(wrongSlotOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        step: "verifyRisingWaveSource",
        error: "RoleValidationError",
        violationDetail: "unexpected_rw_source_slot_name:wrong_slot_name",
      });

      // 5. Restore valid `username` & `slot.name`, test owner role (`rw_admin`) with visible secret in rw_secrets -> proves dependency match
      await rwDb.exec("RESET ROLE;");
      await rwDb.query(
        `UPDATE rw_catalog.rw_sources SET connector_props = $1::jsonb WHERE id = 2048`,
        [
          JSON.stringify({
            "slot.name": { type: "plaintext", value: PROD_CDC_SLOT_NAME },
            username: { type: "plaintext", value: "slock_dist_rw_cdc" },
            password: { type: "secret", value: { value: "prod_slock_dist_cdc_secret" } },
          }),
        ],
      );
      await rwDb.exec(
        "RESET ROLE; UPDATE rw_catalog.rw_secrets_raw SET visible_to_caller = true WHERE id = 42;",
      );
      loginAsRole = "rw_admin";
      const ownerCheckOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(ownerCheckOut).toEqual({
        ok: true,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        rwSourceChecked: {
          risingwaveVersion: "3.1.0",
          schemaName: "public",
          sourceName: PROD_RW_SOURCE_NAME,
          sourceId: 2048,
          connector: "POSTGRES-CDC",
          slotName: PROD_CDC_SLOT_NAME,
          databaseUser: "slock_dist_rw_cdc",
          secretName: "prod_slock_dist_cdc_secret",
          currentUser: "rw_admin",
          sourceOwnerMatchesCurrentUser: true,
          secretVisibleInCatalog: true,
          secretId: 42,
          secretDependencyMatched: true,
          dependencyRefIds: [42],
        },
      });

      // 6. Visible secret whose ID does NOT match rw_depend -> fails closed
      await rwDb.exec("RESET ROLE; DELETE FROM rw_catalog.rw_depend;");
      const mismatchOut = await runCdcRoleOperation(
        ["--tier", "prod", "--mode", "check-prod-rw-source"],
        makeCheckDeps(),
      );
      expect(mismatchOut).toEqual({
        ok: false,
        tier: "prod",
        mode: "check-prod-rw-source",
        role: "slock_dist_rw_cdc",
        step: "verifyRisingWaveSecretDepend",
        error: "RoleValidationError",
        violationDetail: "rw_source_secret_dependency_mismatch",
      });
    } finally {
      await rwDb.close();
    }
  });

  it("emits value-free waiting_for_role_absent progress only after prechecks pass with role present, and enforces ECS task family binding", async () => {
    // 1. ECS task family guard refuses command-override mismatch or missing metadata BEFORE any SSM or PG call!
    let ssmCalls = 0;
    let pgConnectCalls = 0;
    const guardDeps = {
      migrationDatabaseUrl: "postgresql://neondb_owner:pw@ep-prod.ap-southeast-1.aws.neon.tech/neondb",
      ssm: {
        async getParameterDecrypted(): Promise<SsmParameterReadResult | null> {
          ssmCalls += 1;
          return null;
        },
        async putSecureParameter() {
          ssmCalls += 1;
          return { version: 1 };
        },
        async getParameterMetadata() {
          ssmCalls += 1;
          return { version: 1, lastModifiedDate: "2026-12-02T00:00:00.000Z" };
        },
      },
      async connectPg(): Promise<PgSession> {
        pgConnectCalls += 1;
        throw new Error("should not connect");
      },
    };

    expect(expectedEcsTaskFamilyFor("prod", "preflight-audit", "slock_dist_rw_cdc")).toBe(
      "slock-prod-cdc-382-prod-preflight",
    );
    expect(expectedEcsTaskFamilyFor("prod", "recreate-and-grant", "slock_dist_rw_cdc")).toBe(
      "slock-prod-cdc-382-prod-recreate",
    );
    expect(expectedEcsTaskFamilyFor("prod", "revoke-grants", "slock_rw_cdc")).toBe(
      "slock-prod-cdc-382-legacy-revoke",
    );

    const familyMismatchOut = await runCdcRoleOperation(
      [
        "--tier",
        "prod",
        "--mode",
        "recreate-and-grant",
        "--expected-password-ssm-version",
        "2",
      ],
      {
        ...guardDeps,
        requireEcsTaskFamily: true,
        readEcsTaskFamily: async () => "slock-prod-cdc-382-prod-preflight",
      },
    );
    expect(familyMismatchOut).toEqual({
      ok: false,
      tier: "prod",
      mode: "recreate-and-grant",
      role: "slock_dist_rw_cdc",
      step: "verifyEcsTaskFamily",
      error: "RoleValidationError",
      violationDetail: "unexpected_ecs_task_family:slock-prod-cdc-382-prod-preflight",
    });

    const legacyOverrideOut = await runCdcRoleOperation(
      ["--tier", "prod", "--mode", "revoke-grants", "--role", "slock_rw_cdc"],
      {
        ...guardDeps,
        requireEcsTaskFamily: true,
        readEcsTaskFamily: async () => "slock-prod-cdc-382-legacy-preflight",
      },
    );
    expect(legacyOverrideOut).toEqual({
      ok: false,
      tier: "prod",
      mode: "revoke-grants",
      role: "slock_rw_cdc",
      step: "verifyEcsTaskFamily",
      error: "RoleValidationError",
      violationDetail: "unexpected_ecs_task_family:slock-prod-cdc-382-legacy-preflight",
    });

    const missingMetadataOut = await runCdcRoleOperation(
      ["--tier", "prod", "--mode", "preflight-audit"],
      {
        ...guardDeps,
        requireEcsTaskFamily: true,
        readEcsTaskFamily: async () => null,
      },
    );
    expect(missingMetadataOut).toEqual({
      ok: false,
      tier: "prod",
      mode: "preflight-audit",
      role: "slock_dist_rw_cdc",
      step: "verifyEcsTaskFamily",
      error: "RoleValidationError",
      violationDetail: "missing_ecs_task_family_metadata",
    });
    expect(ssmCalls).toBe(0);
    expect(pgConnectCalls).toBe(0);

    // 2. S2 armed progress event ordering and single-emission test on real PGlite:
    const db = new PGlite();
    try {
      const dbName = await seedCatalogInPglite(db, EXPECTED_PUBLICATION_MANIFESTS.prod, {
        apply0844: false,
      });
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        CREATE ROLE slock_dist_rw_cdc WITH LOGIN REPLICATION;
      `);

      const { ssm } = createInMemorySsm({
        "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD": {
          value: "ExactVaultRisingWavePassword!2026",
          version: 2,
          lastModifiedDate: "2026-12-02T10:00:00.000Z",
          keyId: TEST_KMS_KEY_ARN,
        },
      });

      const events: CdcRoleArmedProgressEvent[] = [];
      const traceOrder: string[] = [];
      let nowMs = Date.parse("2026-12-04T10:15:00.000Z");
      let sleepCalls = 0;

      const makeArmedDeps = () => ({
        migrationDatabaseUrl: `postgresql://neondb_owner:ownerpw@ep-prod-pooler.ap-southeast-1.aws.neon.tech/${dbName}`,
        expectedSessionOwner: "neondb_owner",
        expectedDatabaseName: dbName,
        ssm: {
          async getParameterDecrypted(name: string) {
            traceOrder.push("ssm_read");
            return ssm.getParameterDecrypted(name);
          },
          putSecureParameter: (name: string, value: string, keyId: string) =>
            ssm.putSecureParameter(name, value, keyId),
          getParameterMetadata: (name: string) => ssm.getParameterMetadata(name),
        },
        nowMs: () => nowMs,
        requireEcsTaskFamily: true,
        readEcsTaskFamily: async () => "slock-prod-cdc-382-prod-recreate",
        onProgress(ev: CdcRoleArmedProgressEvent) {
          traceOrder.push("armed_progress");
          events.push(ev);
        },
        async sleepMs(ms: number) {
          sleepCalls += 1;
          nowMs += ms;
          if (sleepCalls === 3) {
            await db.exec(`
              RESET SESSION AUTHORIZATION;
              SET SESSION AUTHORIZATION neondb_owner;
              DROP ROLE slock_dist_rw_cdc;
            `);
          }
        },
        async connectPg(connStr: string): Promise<PgSession> {
          const parsed = new URL(connStr);
          if (
            parsed.username === "slock_dist_rw_cdc" &&
            decodeURIComponent(parsed.password) !== "ExactVaultRisingWavePassword!2026"
          ) {
            throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
          }
          const inner = await createPgliteSession(db, parsed.username);
          return {
            async query(text: string, values?: readonly unknown[]) {
              if (text.includes("FROM pg_publication p")) {
                traceOrder.push("manifest_check");
              }
              return inner.query(text, values);
            },
            close: () => inner.close(),
          };
        },
      });

      // Precheck failure (wrong SSM version) emits ZERO armed events:
      const failedPrecheck = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "600",
          "--expected-password-ssm-version",
          "9",
        ],
        makeArmedDeps(),
      );
      expect(failedPrecheck.ok).toBe(false);
      expect(events).toHaveLength(0);

      // Valid armed run polls 3 times before role deletion -> emits waiting_for_role_absent ONCE, strictly AFTER ssm_read & pre-wait manifest_check!
      traceOrder.length = 0;
      const armedSuccess = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "600",
          "--expected-password-ssm-version",
          "2",
        ],
        makeArmedDeps(),
      );
      expect(armedSuccess.ok).toBe(true);
      expect(sleepCalls).toBe(3);
      expect(events).toEqual([
        {
          event: "waiting_for_role_absent",
          tier: "prod",
          mode: "recreate-and-grant",
          role: "slock_dist_rw_cdc",
          armedAt: "2026-12-04T10:15:00.000Z",
          deadlineAt: "2026-12-04T10:25:00.000Z",
          waitForRoleAbsentSeconds: 600,
        },
      ]);
      const firstArmedIdx = traceOrder.indexOf("armed_progress");
      expect(firstArmedIdx).toBeGreaterThan(traceOrder.indexOf("ssm_read"));
      expect(firstArmedIdx).toBeGreaterThan(traceOrder.indexOf("manifest_check"));

      // Role already absent on first poll -> emits ZERO armed events:
      events.length = 0;
      await db.exec(`
        RESET SESSION AUTHORIZATION;
        SET SESSION AUTHORIZATION neondb_owner;
        REVOKE ALL PRIVILEGES ON SCHEMA public FROM slock_dist_rw_cdc;
      `);
      for (const m of EXPECTED_PUBLICATION_MANIFESTS.prod) {
        await db.exec(`REVOKE ALL PRIVILEGES ON TABLE public."${m.table}" FROM slock_dist_rw_cdc;`);
      }
      await db.exec(`
        REVOKE ALL PRIVILEGES ON DATABASE "${dbName}" FROM slock_dist_rw_cdc;
        DROP ROLE slock_dist_rw_cdc;
      `);
      const alreadyAbsentOut = await runCdcRoleOperation(
        [
          "--tier",
          "prod",
          "--mode",
          "recreate-and-grant",
          "--wait-for-role-absent-seconds",
          "600",
          "--expected-password-ssm-version",
          "2",
        ],
        makeArmedDeps(),
      );
      expect(alreadyAbsentOut.ok).toBe(true);
      expect(events).toHaveLength(0);
    } finally {
      await db.close();
    }
  });
});
