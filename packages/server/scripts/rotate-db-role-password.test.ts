import { createHash } from "node:crypto";
import { SSMServiceException } from "@aws-sdk/client-ssm";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  ALTER_ROLE_ACTIVITY_PAD_COMMENT,
  ALTER_ROLE_MIN_COMMENT_BYTES,
  SSM_PUT_MAX_ATTEMPTS,
  buildDirectMonitorDatabaseUrl,
  buildPaddedAlterRoleStatement,
  generateUrlSafePasswordBytes,
  parseRotationArgs,
  rewriteDatabaseUrlCredentials,
  runRolePasswordRotation,
  sanitizeXx000ServerMessage,
  type PgSession,
  type QueryResultRow,
  type SsmPort,
} from "./rotate-db-role-password";

interface SsmRecord {
  value: string;
  version: number;
  lastModifiedDate: string;
  keyId: string;
}

function computeSigned64QueryId(text: string): string {
  const digest = createHash("sha256").update(text, "utf8").digest();
  return digest.readBigInt64BE(0).toString();
}

async function setupNeonLikePgEnv(
  db: PGlite,
  options: {
    safeLogging?: boolean;
    brokenStatsReset?: boolean;
  } = {},
): Promise<void> {
  const safeLogging = options.safeLogging ?? true;
  if (safeLogging) {
    await db.exec(`
      SET log_statement = 'none';
      SET log_min_error_statement = 'panic';
      SET log_min_duration_statement = -1;
    `);
  }

  await db.exec(`
    CREATE TABLE public.pg_stat_statements (
      userid oid NOT NULL,
      dbid oid NOT NULL,
      toplevel boolean NOT NULL DEFAULT true,
      queryid bigint NOT NULL,
      query text NOT NULL,
      calls bigint NOT NULL DEFAULT 1,
      PRIMARY KEY (userid, dbid, toplevel, queryid)
    );
    GRANT SELECT ON public.pg_stat_statements TO PUBLIC;
  `);

  if (options.brokenStatsReset) {
    // No-op reset to simulate a leftover pg_stat_statements entry after reset.
    await db.exec(`
      CREATE FUNCTION public.pg_stat_statements_reset(
        p_userid oid DEFAULT 0,
        p_dbid oid DEFAULT 0,
        p_queryid bigint DEFAULT 0
      ) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
        SELECT;
      $$;
    `);
  } else {
    await db.exec(`
      CREATE FUNCTION public.pg_stat_statements_reset(
        p_userid oid DEFAULT 0,
        p_dbid oid DEFAULT 0,
        p_queryid bigint DEFAULT 0
      ) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
        DELETE FROM public.pg_stat_statements
         WHERE (p_userid = 0 OR userid = p_userid)
           AND (p_dbid = 0 OR dbid = p_dbid)
           AND (p_queryid = 0 OR queryid = p_queryid);
      $$;
    `);
  }

  await db.exec(`
    CREATE ROLE neondb_owner LOGIN CREATEROLE;
    GRANT pg_monitor TO neondb_owner WITH ADMIN OPTION;
    GRANT EXECUTE ON FUNCTION public.pg_stat_statements_reset(oid, oid, bigint) TO neondb_owner;
  `);
}

async function recordPgStatStatement(db: PGlite, roleName: string, sqlText: string): Promise<void> {
  // Match PostgreSQL pg_stat_statements: bind parameters stay `$1`..`$N`, while utility
  // statements such as `ALTER ROLE` store their literal text (even when execution fails).
  if (sqlText.includes("pg_stat_statements_reset")) {
    return;
  }
  const queryid = computeSigned64QueryId(sqlText);
  await db.query(
    `INSERT INTO public.pg_stat_statements (userid, dbid, toplevel, queryid, query, calls)
     VALUES ($1::regrole::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), true, $2::bigint, $3, 1)
     ON CONFLICT (userid, dbid, toplevel, queryid)
     DO UPDATE SET calls = public.pg_stat_statements.calls + 1, query = EXCLUDED.query`,
    [roleName, queryid, sqlText],
  );
}

function wrapPgliteSession(
  db: PGlite,
  options: {
    setRole?: string;
    currentUserOverride?: string;
    failAlterWith?: () => Error;
  } = {},
): PgSession {
  return {
    async query(text: string, values?: readonly unknown[]) {
      if (options.setRole) {
        await recordPgStatStatement(db, options.setRole, text);
        await db.exec(`SET ROLE "${options.setRole}"`);
      }
      try {
        if (options.failAlterWith && /\bALTER\s+ROLE\b/i.test(text) && !/\bNOLOGIN\b/i.test(text)) {
          throw options.failAlterWith();
        }
        if (options.currentUserOverride && text.trim() === "SELECT current_user AS current_user") {
          return { rows: [{ current_user: options.currentUserOverride }] };
        }
        if (options.currentUserOverride === "slock_monitor" && text.includes("pg_is_in_recovery()")) {
          const res = await db.query(
            `SELECT NOT pg_is_in_recovery()
               AND pg_has_role('slock_monitor', 'pg_read_all_stats', 'USAGE') AS ok`,
          );
          return { rows: res.rows as QueryResultRow[] };
        }
        const res = await db.query(text, values ? [...values] : undefined);
        return { rows: res.rows as QueryResultRow[] };
      } finally {
        if (options.setRole) {
          await db.exec("RESET ROLE");
        }
      }
    },
    async close() {
      // Shared in-memory PGlite instance closed by test caller.
    },
  };
}

describe("rotate-db-role-password", () => {
  it("pads ALTER ROLE with >= 1,100-byte leading comment so password sits past pg_stat_activity's 1,024-byte window", () => {
    expect(Buffer.byteLength(ALTER_ROLE_ACTIVITY_PAD_COMMENT, "utf8")).toBeGreaterThanOrEqual(
      ALTER_ROLE_MIN_COMMENT_BYTES,
    );
    const pw = Buffer.from("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDE", "utf8");
    for (const role of ["slock_monitor", "slock_server_rw", "neondb_owner"] as const) {
      const stmt = buildPaddedAlterRoleStatement(role, pw);
      const activityWindow = Buffer.from(stmt, "utf8").subarray(0, 1024).toString("utf8");
      expect(activityWindow).not.toContain("ALTER");
      expect(activityWindow).not.toContain("PASSWORD");
      expect(activityWindow).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDE");
    }
  });

  it("sanitizes XX000 server messages to <= 200 chars with SQL quoted literals and secrets stripped while keeping Neon's control-plane reason", () => {
    expect(
      sanitizeXx000ServerMessage(
        'Received HTTP code 400 from control plane: "Neon only supports being given plaintext passwords"',
      ),
    ).toBe(
      'Received HTTP code 400 from control plane: "Neon only supports being given plaintext passwords"',
    );

    expect(
      sanitizeXx000ServerMessage(
        `Received HTTP code 400 from control plane: rejected password 'superSecretLiteral123' and token rawSecretToken999 at postgresql://u:pw@ep-host.neon.tech/neondb`,
        ["rawSecretToken999"],
      ),
    ).toBe("Received HTTP code 400 from control plane: rejected password and token at");

    const longMsg = `Control plane failure: ${"x".repeat(300)} 'quotedSecret'`;
    const truncated = sanitizeXx000ServerMessage(longMsg);
    expect(truncated).toBeDefined();
    expect(truncated!.length).toBe(200);
    expect(truncated).not.toContain("quotedSecret");
  });

  it("maps closed (--tier, --mode) flags to exact role & SSM parameter plans (including /raft/prod/MONITOR_DATABASE_URL)", () => {
    expect(parseRotationArgs(["--tier", "staging", "--mode", "monitor"])).toEqual({
      mode: "monitor",
      tier: "staging",
      role: "slock_monitor",
      parameters: ["/slock/aws-staging/MONITOR_DATABASE_URL"],
      primaryTemplateParameter: "/slock/aws-staging/DATABASE_URL",
    });

    expect(parseRotationArgs(["--tier", "prod", "--mode", "monitor"])).toEqual({
      mode: "monitor",
      tier: "prod",
      role: "slock_monitor",
      parameters: ["/raft/prod/MONITOR_DATABASE_URL"],
      primaryTemplateParameter: "/raft/prod/DATABASE_URL",
    });

    expect(
      parseRotationArgs(["--tier", "prod", "--mode", "server-rw", "--include-read-replica"]),
    ).toEqual({
      mode: "server-rw",
      tier: "prod",
      role: "slock_server_rw",
      parameters: ["/raft/prod/DATABASE_URL", "/raft/prod/DATABASE_URL_READ_REPLICA"],
    });

    expect(parseRotationArgs(["--tier", "staging", "--mode", "migration-owner"])).toEqual({
      mode: "migration-owner",
      tier: "staging",
      role: "neondb_owner",
      parameters: ["/slock/aws-staging/MIGRATION_DATABASE_URL"],
    });

    expect(() =>
      parseRotationArgs(["--tier", "staging", "--mode", "server-rw", "--include-read-replica"]),
    ).toThrow();
    expect(() =>
      parseRotationArgs(["--tier", "prod", "--mode", "monitor", "--include-read-replica"]),
    ).toThrow();
    expect(() =>
      parseRotationArgs(["--tier", "staging", "--mode", "server-rw", "--password", "nope"]),
    ).toThrow();
  });

  it("preserves pooler/replica host on server-rw and strips -pooler + enforces sslmode=require on monitor", () => {
    const pw = Buffer.from("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDE", "utf8");
    const rewritten = rewriteDatabaseUrlCredentials(
      "postgresql://neondb_owner:oldSecret%21@ep-cool-pooler.ap-southeast-1.aws.neon.tech:5432/neondb?sslmode=require&options=-c%20statement_timeout%3D30000",
      "slock_server_rw",
      pw,
    );
    const parsed = new URL(rewritten);
    expect(parsed.username).toBe("slock_server_rw");
    expect(parsed.password).toBe("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDE");
    expect(parsed.hostname).toBe("ep-cool-pooler.ap-southeast-1.aws.neon.tech");
    expect(parsed.port).toBe("5432");
    expect(parsed.pathname).toBe("/neondb");
    expect(parsed.search).toBe("?sslmode=require&options=-c%20statement_timeout%3D30000");

    const monitorUrl = buildDirectMonitorDatabaseUrl(
      "postgresql://neondb_owner:oldSecret@ep-cool-pooler.ap-southeast-1.aws.neon.tech:5432/neondb?options=-c%20statement_timeout%3D30000",
      pw,
    );
    const monParsed = new URL(monitorUrl);
    expect(monParsed.username).toBe("slock_monitor");
    expect(monParsed.password).toBe("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDE");
    expect(monParsed.hostname).toBe("ep-cool.ap-southeast-1.aws.neon.tech");
    expect(monParsed.port).toBe("5432");
    expect(monParsed.pathname).toBe("/neondb");
    expect(monParsed.search).toBe("?sslmode=require");
  });

  it("refuses at loggingCheck before ALTER ROLE when session logging settings are unsafe", async () => {
    const db = new PGlite();
    try {
      // Default PGlite has `log_min_error_statement = 'error'` (!== 'panic').
      await setupNeonLikePgEnv(db, { safeLogging: false });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_monitor NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        GRANT pg_monitor TO slock_monitor;
        RESET ROLE;
      `);

      let putCalled = false;
      const executedQueries: string[] = [];
      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          if (name.endsWith("MONITOR_DATABASE_URL")) return null;
          return {
            value:
              "postgresql://neondb_owner:secret@ep-stg-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            version: 1,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter() {
          putCalled = true;
          return { version: 2 };
        },
        async getParameterMetadata() {
          return { version: 1, lastModifiedDate: "2026-11-01T00:00:00.000Z" };
        },
      };

      const res = await runRolePasswordRotation(["--tier", "staging", "--mode", "monitor"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        async connectPg() {
          const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
          return {
            async query(text, values) {
              executedQueries.push(text);
              return base.query(text, values);
            },
            close: base.close,
          };
        },
      });

      expect(res).toEqual({
        ok: false,
        step: "loggingCheck",
        error: "UnsafeLoggingConfigurationError",
      });
      expect(putCalled).toBe(false);
      expect(executedQueries.some((q) => q.includes("ALTER ROLE"))).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("creates MONITOR_DATABASE_URL with padded plaintext ALTER ROLE and scrubs both old and new pg_stat_statements entries", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_monitor NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        GRANT pg_monitor TO slock_monitor;
        RESET ROLE;
      `);

      // Seed the leftover unpadded pg_stat_statements entry from the prior failed run (negative 64-bit queryid).
      await db.query(
        `INSERT INTO public.pg_stat_statements (userid, dbid, toplevel, queryid, query, calls)
         VALUES ('neondb_owner'::regrole::oid, (SELECT oid FROM pg_database WHERE datname = current_database()), true, -7123456789012345678::bigint, $1, 1)`,
        [`ALTER ROLE "slock_monitor" LOGIN PASSWORD 'SCRAM-SHA-256$4096:oldSalt$oldKey:oldSrv'`],
      );

      const customKeyArn = "arn:aws:kms:ap-southeast-1:123456789012:key/11111111-2222-3333-4444-555555555555";
      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/DATABASE_URL",
          {
            value:
              "postgresql://neondb_owner:legacyOwnerSecret@ep-stg-primary-pooler.ap-southeast-1.aws.neon.tech:5432/neondb",
            version: 1,
            lastModifiedDate: "2026-10-01T00:00:00.000Z",
            keyId: customKeyArn,
          },
        ],
      ]);

      const putCalls: Array<{ name: string; keyId: string }> = [];
      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          putCalls.push({ name, keyId });
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate: "2026-11-28T18:05:00.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const result = await runRolePasswordRotation(["--tier", "staging", "--mode", "monitor"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migrationSecret@ep-stg-primary.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        generatePasswordBytes: () => fixedPassword,
        async connectPg(connectionString) {
          const u = new URL(connectionString);
          if (u.username === "neondb_owner") {
            return wrapPgliteSession(db, { setRole: "neondb_owner" });
          }
          expect(u.hostname).toBe("ep-stg-primary.ap-southeast-1.aws.neon.tech");
          expect(u.port).toBe("5432");
          expect(u.pathname).toBe("/neondb");
          expect(u.search).toBe("?sslmode=require");
          expect(u.username).toBe("slock_monitor");
          expect(u.password).toBe(rawPasswordCopy);
          return wrapPgliteSession(db, { currentUserOverride: "slock_monitor" });
        },
      });

      expect(result).toEqual({
        ok: true,
        mode: "monitor",
        role: "slock_monitor",
        tier: "staging",
        parameters: [
          {
            name: "/slock/aws-staging/MONITOR_DATABASE_URL",
            before: null,
            after: { version: 1, lastModifiedDate: "2026-11-28T18:05:00.000Z" },
          },
        ],
      });

      expect(putCalls).toEqual([
        { name: "/slock/aws-staging/MONITOR_DATABASE_URL", keyId: customKeyArn },
      ]);

      // Verify zero ALTER ROLE statements or plaintext passwords remain in pg_stat_statements.
      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      expect(statRows.rows.length).toBeGreaterThan(0);
      for (const r of statRows.rows) {
        expect(r.query).not.toContain(rawPasswordCopy);
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }

      const authRow = await db.query<{ rolcanlogin: boolean; rolpassword: string }>(
        `SELECT rolcanlogin, rolpassword FROM pg_authid WHERE rolname = 'slock_monitor'`,
      );
      expect(authRow.rows[0]?.rolcanlogin).toBe(true);
      expect(authRow.rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256\$/);
      expect(fixedPassword.every((b) => b === 0)).toBe(true);
    } finally {
      await db.close();
    }
  });

  it("scrubs pg_stat_statements even when ALTER ROLE fails with XX000 and includes sanitized serverMessage", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_monitor NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        GRANT pg_monitor TO slock_monitor;
        RESET ROLE;
      `);

      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          if (name.endsWith("MONITOR_DATABASE_URL")) return null;
          return {
            value:
              "postgresql://neondb_owner:legacyOwnerSecret@ep-stg-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            version: 1,
            lastModifiedDate: "2026-10-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter() {
          throw new Error("should not write SSM");
        },
        async getParameterMetadata() {
          return { version: 1, lastModifiedDate: "2026-10-01T00:00:00.000Z" };
        },
      };

      const res = await runRolePasswordRotation(["--tier", "staging", "--mode", "monitor"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migrationSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        generatePasswordBytes: () => fixedPassword,
        async connectPg() {
          return wrapPgliteSession(db, {
            setRole: "neondb_owner",
            failAlterWith: () =>
              Object.assign(
                new Error(
                  `Received HTTP code 400 from control plane: "Control plane rejected role update" (literal '${rawPasswordCopy}')`,
                ),
                { name: "error", code: "XX000" },
              ),
          });
        },
      });

      expect(res).toEqual({
        ok: false,
        step: "alterRole",
        error: "DatabaseError",
        sqlstate: "XX000",
        serverMessage:
          'Received HTTP code 400 from control plane: "Control plane rejected role update" (literal )',
      });
      expect(JSON.stringify(res)).not.toContain(rawPasswordCopy);

      // Even though ALTER ROLE failed, wrapPgliteSession recorded it into pg_stat_statements before
      // throwing (matching PostgreSQL on Neon), and the failure-path scrub removed it.
      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      expect(statRows.rows.length).toBeGreaterThan(0);
      for (const r of statRows.rows) {
        expect(r.query).not.toContain(rawPasswordCopy);
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }
    } finally {
      await db.close();
    }
  });

  it("fails at statsScrub and reverts role to NOLOGIN (reverted: true) if a pg_stat_statements entry remains after reset", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true, brokenStatsReset: true });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_monitor NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        GRANT pg_monitor TO slock_monitor;
        RESET ROLE;
      `);

      let putCalled = false;
      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          if (name.endsWith("MONITOR_DATABASE_URL")) return null;
          return {
            value:
              "postgresql://neondb_owner:secret@ep-stg-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            version: 1,
            lastModifiedDate: "2026-10-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter() {
          putCalled = true;
          return { version: 2 };
        },
        async getParameterMetadata() {
          return { version: 1, lastModifiedDate: "2026-10-01T00:00:00.000Z" };
        },
      };

      const res = await runRolePasswordRotation(["--tier", "staging", "--mode", "monitor"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        async connectPg() {
          return wrapPgliteSession(db, { setRole: "neondb_owner" });
        },
      });

      expect(res).toEqual({
        ok: false,
        step: "statsScrub",
        error: "StatsScrubError",
        reverted: true,
      });
      expect(putCalled).toBe(false);

      const authRow = await db.query<{ rolcanlogin: boolean }>(
        `SELECT rolcanlogin FROM pg_authid WHERE rolname = 'slock_monitor'`,
      );
      expect(authRow.rows[0]?.rolcanlogin).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("refuses server-rw and monitor when target role already has LOGIN enabled (no ALTER ROLE, no SSM write)", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_server_rw LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        CREATE ROLE slock_monitor LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        GRANT pg_monitor TO slock_monitor;
        RESET ROLE;
      `);

      let putCalled = false;
      const executedQueries: string[] = [];
      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          if (name.endsWith("MONITOR_DATABASE_URL")) return null;
          return {
            value:
              "postgresql://neondb_owner:secretUrl@ep-stg-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            version: 2,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter() {
          putCalled = true;
          return { version: 2 };
        },
        async getParameterMetadata() {
          return { version: 2, lastModifiedDate: "2026-11-01T00:00:00.000Z" };
        },
      };

      for (const mode of ["server-rw", "monitor"] as const) {
        const res = await runRolePasswordRotation(["--tier", "staging", "--mode", mode], {
          migrationDatabaseUrl:
            "postgresql://neondb_owner:migSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
          expectedSessionOwner: "neondb_owner",
          ssm,
          async connectPg() {
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                executedQueries.push(text);
                return base.query(text, values);
              },
              close: base.close,
            };
          },
        });
        expect(res).toEqual({
          ok: false,
          step: "ownerCheck",
          error: "RoleAlreadyLoginEnabledError",
        });
      }

      expect(putCalled).toBe(false);
      expect(executedQueries.some((q) => q.includes("ALTER ROLE"))).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("proves SSM write before ALTER in migration-owner mode, scrubs pg_stat_statements, retries PutParameter after ALTER, and sanitizes ssmPut errors", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });

      let putCallCount = 0;
      const putValues: string[] = [];
      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";

      const ssm: SsmPort = {
        async getParameterDecrypted() {
          return {
            value: originalDsn,
            version: 3,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter(_name, value, keyId) {
          expect(keyId).toBe("alias/aws/ssm");
          putCallCount += 1;
          putValues.push(value);
          if (putCallCount >= 2) {
            throw new SSMServiceException({
              name: "ThrottlingException",
              $fault: "client",
              $metadata: { requestId: "req-throttle-1234" },
              message: `Throttled writing ${value}`,
            });
          }
          return { version: 4 };
        },
        async getParameterMetadata() {
          return { version: 4, lastModifiedDate: "2026-11-28T18:10:00.000Z" };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            expect(u.username).toBe("neondb_owner");
            return wrapPgliteSession(db, { setRole: "neondb_owner" });
          },
        },
      );

      expect(putCallCount).toBe(1 + SSM_PUT_MAX_ATTEMPTS);
      expect(putValues[0]).toBe(originalDsn);
      expect(putValues[1]).not.toBe(originalDsn);

      expect(result).toEqual({
        ok: false,
        step: "ssmPut",
        error: "ThrottlingException",
        ssmRequestId: "req-throttle-1234",
        statsScrubbed: true,
      });

      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      for (const r of statRows.rows) {
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("oldOwnerSecret");
      expect(serialized).not.toContain("neon.tech");
      expect(serialized).not.toContain(new URL(putValues[1]).password);
    } finally {
      await db.close();
    }
  });

  it("stores new URL in SSM before statsScrub in migration-owner mode and returns after-version parameters if statsScrub fails", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true, brokenStatsReset: true });

      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/MIGRATION_DATABASE_URL",
          {
            value: originalDsn,
            version: 3,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          },
        ],
      ]);

      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");
      let alterHappened = false;

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate:
              nextVer === 4 ? "2026-11-28T23:40:00.000Z" : "2026-11-28T23:40:05.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          generatePasswordBytes: () => fixedPassword,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            expect(u.username).toBe("neondb_owner");
            if (alterHappened) {
              // Old password is dead once ALTER ROLE ran; any reconnect (verifyLogin or
              // statsScrub fallback) must use the new password.
              expect(u.password).toBe(rawPasswordCopy);
            }
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                const res = await base.query(text, values);
                if (/\bALTER\s+ROLE\b/i.test(text)) {
                  alterHappened = true;
                }
                return res;
              },
              close: base.close,
            };
          },
        },
      );

      // SSM holds the new URL (v5 after preflight v4), and the failed statsScrub output reports
      // the committed before/after versions so the receipt can be written and owner isn't locked out.
      const storedAfter = ssmStore.get("/slock/aws-staging/MIGRATION_DATABASE_URL");
      expect(storedAfter).toBeDefined();
      expect(storedAfter!.version).toBe(5);
      expect(new URL(storedAfter!.value).password).toBe(rawPasswordCopy);

      expect(result).toEqual({
        ok: false,
        step: "statsScrub",
        error: "StatsScrubError",
        statsScrubbed: false,
        parameters: [
          {
            name: "/slock/aws-staging/MIGRATION_DATABASE_URL",
            before: { version: 4, lastModifiedDate: "2026-11-28T23:40:00.000Z" },
            after: { version: 5, lastModifiedDate: "2026-11-28T23:40:05.000Z" },
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(rawPasswordCopy);
      expect(JSON.stringify(result)).not.toContain("oldOwnerSecret");
    } finally {
      await db.close();
    }
  });

  it("reconnects with the new owner URL if ownerSession drops before statsScrub in migration-owner mode", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });

      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/MIGRATION_DATABASE_URL",
          {
            value: originalDsn,
            version: 1,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          },
        ],
      ]);

      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");
      let alterHappened = false;
      let droppedInitialOwnerSession = false;

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate: "2026-11-28T23:41:00.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          generatePasswordBytes: () => fixedPassword,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            if (alterHappened && u.password !== rawPasswordCopy) {
              throw Object.assign(new Error("password authentication failed"), {
                name: "DatabaseError",
                code: "28P01",
              });
            }
            const isInitialSession = !alterHappened;
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                if (isInitialSession && alterHappened && text.includes("pg_stat_statements")) {
                  droppedInitialOwnerSession = true;
                  throw new Error("Connection terminated unexpectedly");
                }
                const res = await base.query(text, values);
                if (/\bALTER\s+ROLE\b/i.test(text)) {
                  alterHappened = true;
                }
                return res;
              },
              close: base.close,
            };
          },
        },
      );

      expect(droppedInitialOwnerSession).toBe(true);
      expect(result).toEqual({
        ok: true,
        mode: "migration-owner",
        role: "neondb_owner",
        tier: "staging",
        parameters: [
          {
            name: "/slock/aws-staging/MIGRATION_DATABASE_URL",
            before: { version: 2, lastModifiedDate: "2026-11-28T23:41:00.000Z" },
            after: { version: 3, lastModifiedDate: "2026-11-28T23:41:00.000Z" },
          },
        ],
      });

      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      for (const r of statRows.rows) {
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }
    } finally {
      await db.close();
    }
  });

  it("scrubs pg_stat_statements (reconnecting with newOwnerUrl) and reports putVersion + statsScrubbed: true when ssmAfter throws after PutParameter succeeded in migration-owner mode", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });

      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/MIGRATION_DATABASE_URL",
          {
            value: originalDsn,
            version: 3,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          },
        ],
      ]);

      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");
      let alterHappened = false;
      let metadataCalls = 0;
      let droppedInitialOwnerSession = false;

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate: "2026-11-28T23:47:00.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          metadataCalls += 1;
          // Call 1 is ssmPreflightPut metadata read (v4); calls >= 2 are ssmAfter reads after ssmPut (v5).
          if (metadataCalls >= 2) {
            throw new SSMServiceException({
              name: "InternalServerError",
              $fault: "server",
              $metadata: { requestId: "req-meta-5678" },
              message: "Transient metadata read failure after PutParameter",
            });
          }
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          generatePasswordBytes: () => fixedPassword,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            if (alterHappened && u.password !== rawPasswordCopy) {
              throw Object.assign(new Error("password authentication failed"), {
                name: "DatabaseError",
                code: "28P01",
              });
            }
            const isInitialSession = !alterHappened;
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                if (isInitialSession && alterHappened && text.includes("pg_stat_statements")) {
                  droppedInitialOwnerSession = true;
                  throw new Error("Connection terminated unexpectedly");
                }
                const res = await base.query(text, values);
                if (/\bALTER\s+ROLE\b/i.test(text)) {
                  alterHappened = true;
                }
                return res;
              },
              close: base.close,
            };
          },
        },
      );

      expect(droppedInitialOwnerSession).toBe(true);
      expect(metadataCalls).toBe(1 + SSM_PUT_MAX_ATTEMPTS);

      const storedAfter = ssmStore.get("/slock/aws-staging/MIGRATION_DATABASE_URL");
      expect(storedAfter).toBeDefined();
      expect(storedAfter!.version).toBe(5);
      expect(new URL(storedAfter!.value).password).toBe(rawPasswordCopy);

      expect(result).toEqual({
        ok: false,
        step: "ssmAfter",
        error: "InternalServerError",
        ssmRequestId: "req-meta-5678",
        putVersion: 5,
        statsScrubbed: true,
      });

      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      expect(statRows.rows.length).toBeGreaterThan(0);
      for (const r of statRows.rows) {
        expect(r.query).not.toContain(rawPasswordCopy);
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }
      expect(JSON.stringify(result)).not.toContain(rawPasswordCopy);
    } finally {
      await db.close();
    }
  });

  it("reports statsScrubbed: false while preserving the failing step when a post-ALTER scrub fails in migration-owner mode", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true, brokenStatsReset: true });

      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
      let alterHappened = false;
      let alterHappenedCount = 0;

      const ssm: SsmPort = {
        async getParameterDecrypted() {
          return {
            value: originalDsn,
            version: 1,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          };
        },
        async putSecureParameter() {
          return { version: 2 };
        },
        async getParameterMetadata() {
          return { version: 2, lastModifiedDate: "2026-11-28T23:48:00.000Z" };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            // Fail verifyLogin (connection after ALTER) unless reconnecting for statsScrub:
            // here brokenStatsReset makes statsScrub fail even when connected!
            if (alterHappened && u.password !== "oldOwnerSecret") {
              // Let verifyLogin fail all 6 attempts, then let statsScrub connect and fail at reset check.
              alterHappenedCount += 1;
              if (alterHappenedCount <= 6) {
                throw Object.assign(new Error("transient proxy timeout"), {
                  name: "DatabaseError",
                  code: "08006",
                });
              }
            }
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                const res = await base.query(text, values);
                if (/\bALTER\s+ROLE\b/i.test(text)) {
                  alterHappened = true;
                }
                return res;
              },
              close: base.close,
            };
          },
        },
      );

      expect(result).toEqual({
        ok: false,
        step: "verifyLogin",
        error: "DatabaseError",
        sqlstate: "08006",
        statsScrubbed: false,
      });
    } finally {
      await db.close();
    }
  });

  it("continues as applied (saving new URL to SSM and scrubbing pg_stat_statements) if migration-owner ALTER errors at commit after taking effect", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });

      const originalDsn =
        "postgresql://neondb_owner:oldOwnerSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/MIGRATION_DATABASE_URL",
          {
            value: originalDsn,
            version: 7,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          },
        ],
      ]);

      const fixedPassword = generateUrlSafePasswordBytes();
      const rawPasswordCopy = fixedPassword.toString("utf8");
      let alterCommittedBeforeDrop = false;

      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate:
              nextVer === 8 ? "2026-11-29T00:01:00.000Z" : "2026-11-29T00:01:05.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const result = await runRolePasswordRotation(
        ["--tier", "staging", "--mode", "migration-owner"],
        {
          migrationDatabaseUrl: originalDsn,
          expectedSessionOwner: "neondb_owner",
          ssm,
          generatePasswordBytes: () => fixedPassword,
          sleepMs: async () => {},
          async connectPg(connectionString) {
            const u = new URL(connectionString);
            expect(u.username).toBe("neondb_owner");
            if (alterCommittedBeforeDrop && u.password !== rawPasswordCopy) {
              // Old password is dead once ALTER committed on the server side.
              throw Object.assign(new Error("password authentication failed"), {
                name: "DatabaseError",
                code: "28P01",
              });
            }
            if (!alterCommittedBeforeDrop && u.password !== "oldOwnerSecret") {
              throw Object.assign(new Error("password authentication failed"), {
                name: "DatabaseError",
                code: "28P01",
              });
            }
            const base = wrapPgliteSession(db, { setRole: "neondb_owner" });
            return {
              async query(text, values) {
                if (/\bALTER\s+ROLE\b/i.test(text)) {
                  await base.query(text, values);
                  alterCommittedBeforeDrop = true;
                  throw new Error("Connection terminated unexpectedly during commit");
                }
                return base.query(text, values);
              },
              close: base.close,
            };
          },
        },
      );

      expect(alterCommittedBeforeDrop).toBe(true);
      expect(result).toEqual({
        ok: true,
        mode: "migration-owner",
        role: "neondb_owner",
        tier: "staging",
        parameters: [
          {
            name: "/slock/aws-staging/MIGRATION_DATABASE_URL",
            before: { version: 8, lastModifiedDate: "2026-11-29T00:01:00.000Z" },
            after: { version: 9, lastModifiedDate: "2026-11-29T00:01:05.000Z" },
          },
        ],
      });

      const storedAfter = ssmStore.get("/slock/aws-staging/MIGRATION_DATABASE_URL");
      expect(storedAfter).toBeDefined();
      expect(new URL(storedAfter!.value).password).toBe(rawPasswordCopy);

      const statRows = await db.query<{ query: string }>(
        `SELECT query FROM public.pg_stat_statements`,
      );
      for (const r of statRows.rows) {
        expect(r.query).not.toContain(rawPasswordCopy);
        expect(r.query.toLowerCase()).not.toContain("alter role");
      }
    } finally {
      await db.close();
    }
  });

  it("reverts role back to NOLOGIN (reverted: true) if login verification fails after ALTER in server-rw, leaving a second run accepted", async () => {
    const db = new PGlite();
    try {
      await setupNeonLikePgEnv(db, { safeLogging: true });
      await db.exec(`
        SET ROLE neondb_owner;
        CREATE ROLE slock_server_rw NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
        RESET ROLE;
      `);

      const ssmStore = new Map<string, SsmRecord>([
        [
          "/slock/aws-staging/DATABASE_URL",
          {
            value:
              "postgresql://neondb_owner:superSecretValue@ep-stg-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            version: 4,
            lastModifiedDate: "2026-11-01T00:00:00.000Z",
            keyId: "alias/aws/ssm",
          },
        ],
      ]);

      let putCalled = false;
      let verifyCalls = 0;
      const ssm: SsmPort = {
        async getParameterDecrypted(name) {
          const entry = ssmStore.get(name);
          return entry ? { ...entry } : null;
        },
        async putSecureParameter(name, value, keyId) {
          putCalled = true;
          const prev = ssmStore.get(name);
          const nextVer = (prev?.version ?? 0) + 1;
          ssmStore.set(name, {
            value,
            version: nextVer,
            lastModifiedDate: "2026-11-28T18:25:00.000Z",
            keyId,
          });
          return { version: nextVer };
        },
        async getParameterMetadata(name) {
          const entry = ssmStore.get(name);
          if (!entry) throw new Error("ParameterNotFound");
          return { version: entry.version, lastModifiedDate: entry.lastModifiedDate };
        },
      };

      const failedRun = await runRolePasswordRotation(["--tier", "staging", "--mode", "server-rw"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        sleepMs: async () => {},
        async connectPg(connectionString) {
          const u = new URL(connectionString);
          if (u.username === "neondb_owner") {
            return wrapPgliteSession(db, { setRole: "neondb_owner" });
          }
          verifyCalls += 1;
          throw Object.assign(
            new Error(
              `password authentication failed for user "${u.username}" at ${u.hostname} (${u.password})`,
            ),
            { name: "DatabaseError", code: "28P01" },
          );
        },
      });

      expect(verifyCalls).toBe(6);
      expect(putCalled).toBe(false);
      expect(failedRun).toEqual({
        ok: false,
        step: "verifyLogin",
        error: "DatabaseError",
        sqlstate: "28P01",
        reverted: true,
      });

      const midRow = await db.query<{ rolcanlogin: boolean }>(
        `SELECT rolcanlogin FROM pg_authid WHERE rolname = 'slock_server_rw'`,
      );
      expect(midRow.rows[0]?.rolcanlogin).toBe(false);

      let secondRunVerifyAttempts = 0;
      const secondRun = await runRolePasswordRotation(["--tier", "staging", "--mode", "server-rw"], {
        migrationDatabaseUrl:
          "postgresql://neondb_owner:migSecret@ep-stg-direct.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedSessionOwner: "neondb_owner",
        ssm,
        sleepMs: async () => {},
        async connectPg(connectionString) {
          const u = new URL(connectionString);
          if (u.username === "neondb_owner") {
            return wrapPgliteSession(db, { setRole: "neondb_owner" });
          }
          secondRunVerifyAttempts += 1;
          if (secondRunVerifyAttempts === 1) {
            throw Object.assign(new Error(`role "${u.username}" is not permitted to log in`), {
              name: "DatabaseError",
              code: "28000",
            });
          }
          return wrapPgliteSession(db, { currentUserOverride: "slock_server_rw" });
        },
      });

      expect(secondRunVerifyAttempts).toBe(2);
      expect(secondRun).toEqual({
        ok: true,
        mode: "server-rw",
        role: "slock_server_rw",
        tier: "staging",
        parameters: [
          {
            name: "/slock/aws-staging/DATABASE_URL",
            before: { version: 4, lastModifiedDate: "2026-11-01T00:00:00.000Z" },
            after: { version: 5, lastModifiedDate: "2026-11-28T18:25:00.000Z" },
          },
        ],
      });
    } finally {
      await db.close();
    }
  });
});
