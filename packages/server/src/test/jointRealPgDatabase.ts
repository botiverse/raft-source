// Shared by the joint real-PostgreSQL tests run by `test:joint-source-preview-real-pg`.
// JOINT_SOURCE_PREVIEW_REAL_PG_URL is an ADMIN url: each test creates a random
// database, migrates into it and drops it afterwards; the url's own database is
// never written. JOINT_SOURCE_PREVIEW_REAL_PG_REQUIRED=1 fails instead of skipping.
import { migrateRealPgTestDatabase } from "./integration/realPgMigrate";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { attachPoolClientErrorHandler } from "../db/pgPoolErrorHandler";

export const JOINT_REAL_PG_URL_ENV = "JOINT_SOURCE_PREVIEW_REAL_PG_URL";
const adminUrl = process.env[JOINT_REAL_PG_URL_ENV];
const required = process.env.JOINT_SOURCE_PREVIEW_REAL_PG_REQUIRED === "1";

/** Skip only when neither the admin URL nor REQUIRED=1 is set. */
export const skipJointRealPg = !adminUrl && !required;

function logNonTeardownPgError(label: string, err: Error): void {
  // DROP DATABASE ... WITH (FORCE) sends FATAL 57P01 (admin_shutdown) to any
  // client whose TCP close has not completed yet — including clients inside
  // pg-pool.end() (_ending: true, _ended: false), because pg-pool removes idle
  // clients from _clients before client.end() finishes closing the socket.
  if ((err as { code?: string }).code === "57P01") return;
  console.warn(`[${label}] pg client/pool error:`, err.message);
}

/**
 * Creates a pg.Pool with both pool-level and per-client error listeners.
 * Without a pool 'error' listener, pg-pool's idleListener forwards 57P01 from a
 * half-closed socket during DROP DATABASE ... WITH (FORCE) into an uncaught error.
 */
export function createJointRealPgPool(options: pg.PoolConfig, label = "joint-real-pg"): pg.Pool {
  const pool = new pg.Pool(options);
  pool.on("error", (err) => logNonTeardownPgError(label, err));
  attachPoolClientErrorHandler(pool, label);
  return pool;
}

/** Creates a pg.Client with an error listener so teardown 57P01 never crashes Vitest. */
export function createJointRealPgClient(options: pg.ClientConfig, label = "joint-real-pg"): pg.Client {
  const client = new pg.Client(options);
  client.on("error", (err) => logNonTeardownPgError(label, err));
  return client;
}

// Each disposable database shares the cluster's roles. Coordinate migration DDL
// through the common admin database while leaving the test bodies concurrent.
/** Runs `body` against a freshly created and migrated random database, dropped afterwards. */
export async function withJointRealPgDatabase(label: string, body: (databaseUrl: string) => Promise<void>): Promise<void> {
  assert.ok(adminUrl, `${JOINT_REAL_PG_URL_ENV} is required`);
  const parsed = new URL(adminUrl);
  assert.match(parsed.protocol, /^postgres(?:ql)?:$/, `${JOINT_REAL_PG_URL_ENV} must be a PostgreSQL URL`);
  const databaseName = `slock_${label}_${process.pid}_${randomBytes(4).toString("hex")}`;
  parsed.pathname = `/${databaseName}`;
  const databaseUrl = parsed.toString();
  const admin = createJointRealPgClient({ connectionString: adminUrl, application_name: `${label}-admin` }, `${label}-admin`);
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const pool = createJointRealPgPool({ connectionString: databaseUrl, max: 1 }, `${label}-migrate`);
    try { await migrateRealPgTestDatabase(pool, fileURLToPath(new URL("../../drizzle", import.meta.url))); }
    finally { await pool.end(); }
    await body(databaseUrl);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}
