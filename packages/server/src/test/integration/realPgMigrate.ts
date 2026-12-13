import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * The test login needs CONNECT on postgres. A lock there serializes migrations
 * into the same empty database and role changes across separate fixture databases.
 */
export async function withRealPgMigrationLock(options: pg.ClientConfig, run: () => Promise<void>): Promise<void> {
  const url = options.connectionString ? new URL(options.connectionString) : undefined;
  if (url) {
    url.pathname = "/postgres";
    url.searchParams.delete("dbname");
    url.searchParams.delete("database");
  }
  const admin = new pg.Client({
    ...options,
    password: options.password,
    database: "postgres",
    connectionString: url?.toString(),
  });
  let connectionError: Error | undefined;
  admin.on("error", (error: Error) => { connectionError = error; });
  await admin.connect();
  try {
    await admin.query("SELECT pg_advisory_lock(hashtext('raft.test.real_pg_migrate'))");
    await run();
    if (connectionError) throw connectionError;
  } finally {
    // Closing the dedicated session releases the lock, including on migration failure.
    await admin.end();
  }
}

export async function migrateRealPgTestDatabase(
  target: pg.Pool | { client: pg.Client; connectionString: string },
  migrationsFolder: string,
): Promise<void> {
  const options = "client" in target ? { connectionString: target.connectionString } : target.options;
  const executor = "client" in target ? target.client : target;
  await withRealPgMigrationLock(options, () => migrate(drizzle(executor), { migrationsFolder }));
}
