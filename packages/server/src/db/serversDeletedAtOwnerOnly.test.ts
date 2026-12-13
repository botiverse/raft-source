import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import type { DatabaseExecutor } from "./index";
import { servers, users } from "./schema";
import { softDeleteServerInTransaction } from "../services/serverService";

// Only the owner sets servers.deleted_at, and closing sets it to the database
// clock (migration close_server_owner_function): the closed-server purge's
// owner functions erase a server's audit rows only once deleted_at is 30 days
// old by that clock, so the runtime role slock_server_rw must not be able to
// back-date it. It closes a server through close_server(id) only; the
// servers_deleted_at_owner_only trigger refuses (42501) any other write of
// the column by anyone but the table's owner. CI runs these tests as the
// owner, so the runtime's side runs under SET LOCAL ROLE slock_server_rw;
// serversDeletedAtOwnerOnly.structure.test.ts keeps server source off the
// column.

const DAY_MS = 86_400_000;

function sqlState(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  return String(e.code ?? e.cause?.code ?? "");
}

/** The statement's SQLSTATE, run in a savepoint so the transaction goes on. */
async function refused(tx: DatabaseExecutor, statement: SQL): Promise<string> {
  try {
    await tx.transaction(async (sp) => { await sp.execute(statement); });
  } catch (error) {
    return sqlState(error)!;
  }
  assert.fail("expected the statement to be refused");
}

/** `42501` when servers_deleted_at_owner_only refused the statement (not another permission error); else the error. */
async function refusedByTrigger(tx: DatabaseExecutor, statement: SQL): Promise<string> {
  try {
    await tx.transaction(async (sp) => { await sp.execute(statement); });
  } catch (error) {
    const e = error as { message?: unknown; cause?: { message?: unknown } };
    const message = `${String(e.message ?? "")} ${String(e.cause?.message ?? "")}`;
    return message.includes("Only close_server closes a server") ? sqlState(error)! : `${sqlState(error)}: ${message}`;
  }
  assert.fail("expected the statement to be refused");
}

async function owner(db: DatabaseExecutor, label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await db.insert(users).values({ email: `${label}-${suffix}@example.com`, name: `${label}_${suffix}`, passwordHash: "hash", emailVerified: true }).returning({ id: users.id });
  return { ownerId: user!.id, suffix };
}

test("as slock_server_rw servers.deleted_at cannot be written directly: not back-dated, set, cleared or inserted", async ({ db }) => {
  const { ownerId, suffix } = await owner(db, "closing");
  const [open] = await db.insert(servers).values({ slug: `open-${suffix}`, name: "Open", ownerId }).returning({ id: servers.id });
  const [closed] = await db.insert(servers).values({ slug: `closed-${suffix}`, name: "Closed", ownerId, deletedAt: new Date(Date.now() - 2 * DAY_MS) }).returning({ id: servers.id, deletedAt: servers.deletedAt });

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    const back = new Date(Date.now() - 40 * DAY_MS).toISOString();
    assert.equal(await refusedByTrigger(tx, sql`UPDATE servers SET deleted_at = ${back}::timestamptz WHERE id = ${open!.id}`), "42501", "back-dating an open server");
    assert.equal(await refusedByTrigger(tx, sql`UPDATE servers SET deleted_at = now() WHERE id = ${open!.id}`), "42501", "closing other than through close_server");
    assert.equal(await refusedByTrigger(tx, sql`UPDATE servers SET deleted_at = ${back}::timestamptz WHERE id = ${closed!.id}`), "42501", "back-dating a closed server");
    assert.equal(await refusedByTrigger(tx, sql`UPDATE servers SET deleted_at = NULL WHERE id = ${closed!.id}`), "42501", "reopening");
    assert.equal(await refusedByTrigger(tx, sql`
      INSERT INTO servers (id, slug, name, owner_id, deleted_at) VALUES (${randomUUID()}, ${`born-closed-${suffix}`}, 'Born closed', ${ownerId}, ${back}::timestamptz)`), "42501", "inserting a closed server");
    assert.equal(await refusedByTrigger(tx, sql`
      INSERT INTO servers (id, slug, name, owner_id) VALUES (${open!.id}, ${`open-${suffix}`}, 'Open', ${ownerId})
      ON CONFLICT (id) DO UPDATE SET deleted_at = ${back}::timestamptz`), "42501", "an upsert");

    // Everything else on servers stays the runtime's: other columns, a deleted_at left as it is, a new open server.
    await tx.execute(sql`UPDATE servers SET name = 'Renamed', deleted_at = deleted_at WHERE id IN (${open!.id}, ${closed!.id})`);
    await tx.execute(sql`INSERT INTO servers (id, slug, name, owner_id) VALUES (${randomUUID()}, ${`new-${suffix}`}, 'New', ${ownerId})`);
  });

  const rows = await db.select({ id: servers.id, name: servers.name, deletedAt: servers.deletedAt }).from(servers).where(eq(servers.ownerId, ownerId)).orderBy(servers.slug);
  assert.deepEqual(rows.map((row) => [row.name, row.deletedAt?.getTime() ?? null]), [
    ["Renamed", closed!.deletedAt!.getTime()],
    ["New", null],
    ["Renamed", null],
  ]);
});

test("close_server sets deleted_at to the database clock once, never for joint storage; forged purge state does not open the audit purge gate", async ({ db }) => {
  const { ownerId, suffix } = await owner(db, "close-fn");
  const [server] = await db.insert(servers).values({ slug: `close-${suffix}`, name: "Close", ownerId }).returning({ id: servers.id });
  const [joint] = await db.insert(servers).values({ slug: `joint-${suffix}`, name: "Joint", ownerId, kind: "joint_storage" }).returning({ id: servers.id });

  await db.transaction(async (tx) => {
    const [acl] = (await tx.execute(sql`
      SELECT has_function_privilege('public', 'public.close_server(uuid)', 'EXECUTE') AS public_close,
        has_function_privilege('slock_server_rw', 'public.close_server(uuid)', 'EXECUTE') AS runtime_close
    `)).rows;
    assert.deepEqual(acl, { public_close: false, runtime_close: true });

    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    const close = async (id: string) => (await tx.execute<{ at: Date | string | null }>(sql`SELECT public.close_server(${id}::uuid) AS at`)).rows[0]!.at;
    const [{ now }] = (await tx.execute<{ now: Date | string }>(sql`SELECT now() AS now`)).rows as [{ now: Date | string }];
    const closedAt = await close(server!.id);
    assert.ok(closedAt);
    assert.equal(new Date(closedAt).getTime(), new Date(now).getTime(), "deleted_at is the database's now()");
    assert.equal(await close(server!.id), null, "already closed: unchanged");
    assert.equal(await close(joint!.id), null, "joint storage is never closed");
    assert.equal(await close(randomUUID()), null, "no such server");
    assert.equal(await refused(tx, sql`SELECT public.close_server(NULL)`), "22023");

    // The runtime still writes the purge columns, but the gate also needs deleted_at
    // 30 days old by the database clock, which it can no longer fake.
    await tx.execute(sql`UPDATE servers SET purge_state = 'rows_deleted', purge_lease_token = ${randomUUID()}::uuid,
      purge_lease_until = now() + interval '1 hour' WHERE id = ${server!.id}`);
    assert.equal(await refused(tx, sql`SELECT public.purge_closed_server_agent_operator_events(${server!.id}::uuid, 1000)`), "55000");
    assert.equal(await refused(tx, sql`SELECT public.purge_closed_server_agent_config_change_events(${server!.id}::uuid, 1000)`), "55000");
  });

  const [row] = await db.select({ deletedAt: servers.deletedAt }).from(servers).where(eq(servers.id, joint!.id));
  assert.equal(row!.deletedAt, null);
});

test("softDeleteServerInTransaction closes through close_server and returns the stored deleted_at", async ({ db }) => {
  const { ownerId, suffix } = await owner(db, "soft-delete");
  const [server] = await db.insert(servers).values({ slug: `soft-${suffix}`, name: "Soft", ownerId }).returning({ id: servers.id });

  const { first, now } = await db.transaction(async (tx) => {
    const [{ now }] = (await tx.execute<{ now: Date | string }>(sql`SELECT now() AS now`)).rows as [{ now: Date | string }];
    return { first: await softDeleteServerInTransaction(tx, server!.id), now: new Date(now) };
  });
  assert.equal(first?.newlyDeleted, true);
  const [stored] = await db.select({ deletedAt: servers.deletedAt }).from(servers).where(eq(servers.id, server!.id));
  assert.equal(stored!.deletedAt!.getTime(), now.getTime(), "the transaction's database clock");
  assert.equal(first!.server.deletedAt!.getTime(), now.getTime());

  const again = await db.transaction((tx) => softDeleteServerInTransaction(tx, server!.id));
  assert.equal(again?.newlyDeleted, false);
  assert.equal(again!.server.deletedAt!.getTime(), now.getTime(), "a second close keeps the first deleted_at");
});
