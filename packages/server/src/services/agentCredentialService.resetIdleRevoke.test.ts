import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "../db/index";
import { migratePglite } from "../db/pgliteMigrations";
import * as schema from "../db/schema";
import { AGENT_RESET_REVOKE_REASON, revokeIdleResetRunnerCredentials } from "./agentCredentialService";

// #wg-rbac:#79 step 3: a person's reset whose new launch never used its key, completed by the idle sweep, on the real schema.
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PERSON = id(0x101);
const SERVER = id(0x201);
const MACHINE = id(0x301);
const OTHER_MACHINE = id(0x302);
const AGENT = id(0x401);
const RUNNER = "runner:claude:00000000";
const OLD_KEY = id(0x501);
const NEW_KEY = id(0x5b1);
const RESET_ID = id(0x601);

async function seeded() {
  const client = new PGlite();
  await migratePglite(client);
  const db = drizzle(client, { schema }) as unknown as Database;
  await client.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, 'p@test.invalid', 'p', 'x')`, [PERSON]);
  await client.query(`INSERT INTO servers (id, name, slug, owner_id) VALUES ($1, 's', 's', $2)`, [SERVER, PERSON]);
  for (const machineId of [MACHINE, OTHER_MACHINE]) {
    await client.query(`INSERT INTO daemons (id, server_id, user_id, name, api_key_hash) VALUES ($1, $2, $3, 'm', 'x')`, [machineId, SERVER, PERSON]);
  }
  await client.query(`INSERT INTO agents (id, server_id, name, daemon_id, status) VALUES ($1, $2, 'a', $3, 'active')`, [AGENT, SERVER, MACHINE]);
  const state = async () => Object.fromEntries((await client.query<{ id: string; revoked_reason: string | null }>(
    `SELECT id, revoked_reason FROM agent_credentials ORDER BY id`,
  )).rows.map((row) => [row.id, row.revoked_reason]));
  const audits = async () => (await client.query<{ target_id: string; actor_id: string | null; metadata: Record<string, unknown> }>(
    `SELECT target_id, actor_id, metadata FROM integration_audit_events WHERE event_type = 'agent_credential.revoked' ORDER BY target_id`,
  )).rows;
  return { client, db, state, audits };
}

/** A runner key created `ago` before now, last used `usedAgo` before now (never when omitted). */
async function key(client: PGlite, keyId: string, k: { ago: string; usedAgo?: string; machine?: string }) {
  await client.query(
    `INSERT INTO agent_credentials (id, agent_id, api_key_hash, api_key_prefix, scopes, name, issued_via, issued_by_machine_id, created_at, last_used_at)
     VALUES ($1, $2, 'x', 'sk_agent_x', '{send}', $3, 'computer', $4, now() - $5::interval, CASE WHEN $6::text IS NULL THEN NULL ELSE now() - $6::interval END)`,
    [keyId, AGENT, RUNNER, k.machine ?? MACHINE, k.ago, k.usedAgo ?? null],
  );
}

/** What the reset route writes, `ago` before now. */
async function reset(client: PGlite, r: { ago: string; actorKind?: string; id?: string }) {
  const actorKind = r.actorKind ?? "user";
  await client.query(
    `INSERT INTO agent_operator_events (id, server_id, agent_id, occurred_at, actor_kind, actor_user_id, kind, details)
     VALUES ($1, $2, $3, now() - $4::interval, $5, $6, 'restart', jsonb_build_object('resetStartedAt', (now() - $4::interval)::text))`,
    [r.id ?? RESET_ID, SERVER, AGENT, r.ago, actorKind, actorKind === "user" ? PERSON : null],
  );
}

test("the old key of a launch the reset replaced, idle for a day, is revoked as the reset's; the new key stays; audited as the person's", async () => {
  const { client, db, state, audits } = await seeded();
  await key(client, OLD_KEY, { ago: "3 days", usedAgo: "2 days 1 hour" });
  await reset(client, { ago: "2 days" });
  await key(client, NEW_KEY, { ago: "1 day 23 hours" }); // minted, never used: its Computer went silent

  const results = await revokeIdleResetRunnerCredentials({}, db);
  assert.deepEqual(results.map(({ resetId, machineId, revoked }) => ({ resetId, machineId, revoked })), [{ resetId: RESET_ID, machineId: MACHINE, revoked: [OLD_KEY] }]);
  const after = await state();
  assert.equal(after[OLD_KEY], AGENT_RESET_REVOKE_REASON);
  assert.equal(after[NEW_KEY], null, "the new launch's key stays");
  const events = await audits();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.actor_id, PERSON);
  assert.equal(events[0]!.metadata.via, "reset_idle");

  assert.deepEqual(await revokeIdleResetRunnerCredentials({}, db), [], "nothing is picked again");
});

test("no lookback: a reset 30 days ago still completes (a first use only looks back 8 days)", async () => {
  const { client, db, state } = await seeded();
  await key(client, OLD_KEY, { ago: "31 days" });
  await reset(client, { ago: "30 days" });
  await key(client, NEW_KEY, { ago: "29 days 23 hours" });
  await revokeIdleResetRunnerCredentials({}, db);
  assert.equal((await state())[OLD_KEY], AGENT_RESET_REVOKE_REASON);
});

test("the renewals of the old key go with it; the old key's lineage stays whole while any of it was used within a day", async () => {
  const { client, db, state } = await seeded();
  const RENEWAL = id(0x5a1);
  await key(client, OLD_KEY, { ago: "3 days" });
  await key(client, RENEWAL, { ago: "1 day 12 hours", usedAgo: "2 hours" });
  await client.query(`UPDATE agent_credentials SET replaced_by_credential_id = $2 WHERE id = $1`, [OLD_KEY, RENEWAL]);
  await reset(client, { ago: "2 days" });
  await key(client, NEW_KEY, { ago: "1 day 23 hours" });

  const busy = await revokeIdleResetRunnerCredentials({}, db);
  assert.deepEqual(busy, [], "a process still renewed and used it: not even a candidate (no hourly noop)");
  assert.equal((await state())[OLD_KEY], null);
  assert.equal((await state())[RENEWAL], null);

  await client.query(`UPDATE agent_credentials SET last_used_at = now() - interval '25 hours' WHERE id = $1`, [RENEWAL]);
  const idle = await revokeIdleResetRunnerCredentials({}, db);
  assert.deepEqual(idle.map((r) => [...r.revoked].sort()), [[OLD_KEY, RENEWAL].sort()]);
});

test("spared: no newer root key (the process kept running on its key by design), a newer key that is a renewal, or one on another Machine", async () => {
  for (const variant of ["no_new_key", "new_is_renewal", "other_machine"] as const) {
    const { client, db, state } = await seeded();
    await key(client, OLD_KEY, { ago: "3 days", usedAgo: "1 day 12 hours" });
    await reset(client, { ago: "2 days" });
    if (variant === "new_is_renewal") {
      await key(client, NEW_KEY, { ago: "1 day 23 hours" });
      await client.query(`UPDATE agent_credentials SET replaced_by_credential_id = $2 WHERE id = $1`, [OLD_KEY, NEW_KEY]);
    }
    if (variant === "other_machine") await key(client, NEW_KEY, { ago: "1 day 23 hours", machine: OTHER_MACHINE });
    assert.deepEqual((await revokeIdleResetRunnerCredentials({}, db)).flatMap((r) => r.revoked), [], variant);
    assert.equal((await state())[OLD_KEY], null, variant);
  }
});

test("spared: the old key used within a day, a reset less than a day ago, or a reset not by a person", async () => {
  for (const variant of ["used_recently", "reset_recent", "system_reset"] as const) {
    const { client, db, state } = await seeded();
    await key(client, OLD_KEY, { ago: "3 days", usedAgo: variant === "used_recently" ? "3 hours" : "2 days 1 hour" });
    await reset(client, { ago: variant === "reset_recent" ? "20 hours" : "2 days", actorKind: variant === "system_reset" ? "system" : "user" });
    await key(client, NEW_KEY, { ago: variant === "reset_recent" ? "19 hours" : "1 day 23 hours" });
    assert.deepEqual((await revokeIdleResetRunnerCredentials({}, db)).flatMap((r) => r.revoked), [], variant);
    assert.equal((await state())[OLD_KEY], null, variant);
  }
});

test("resetsSince: an hourly run passes only the resets in its window; the full run (null) passes every reset", async () => {
  const { client, db, state } = await seeded();
  await key(client, OLD_KEY, { ago: "31 days" });
  await reset(client, { ago: "30 days" });
  await key(client, NEW_KEY, { ago: "29 days 23 hours" });
  assert.deepEqual(await revokeIdleResetRunnerCredentials({ resetsSince: new Date(Date.now() - 8 * 24 * 3600 * 1000) }, db), []);
  assert.equal((await state())[OLD_KEY], null);
  await revokeIdleResetRunnerCredentials({ resetsSince: null }, db);
  assert.equal((await state())[OLD_KEY], AGENT_RESET_REVOKE_REASON);
});


test("the per-agent credentials lookup goes through idx_agent_credentials_live_computer_by_agent (prod: ~106k buffers through the plain agent index)", async () => {
  const { client } = await seeded();
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const { resetIdleRevokeCandidatesSql } = await import("./agentCredentialService");
  const query = new PgDialect().sqlToQuery(resetIdleRevokeCandidatesSql(new Date(Date.now() - 14 * 24 * 3600 * 1000), 200));
  await client.query("SET enable_seqscan = off");
  const plan = await client.query<Record<string, string>>(`EXPLAIN ${query.sql}`, query.params as unknown[]);
  const text = plan.rows.map((row) => Object.values(row)[0]).join("\n");
  assert.match(text, /idx_agent_credentials_live_computer_by_agent/, text);
});

test("a later reset that minted no key (Restart pressed again while the Computer is silent) does not hide the earlier one: K0 revoked as R1's, K1 stays", async () => {
  const { client, db, state } = await seeded();
  const K1 = id(0x5c1);
  const R2 = id(0x602);
  await key(client, OLD_KEY, { ago: "3 days", usedAgo: "2 days 1 hour" }); // K0
  await reset(client, { ago: "2 days" }); // R1, skipped
  await key(client, K1, { ago: "1 day 23 hours" }); // the new launch's root; its Computer went silent
  await reset(client, { ago: "1 day 22 hours", id: R2 }); // R2, computer_offline: no key minted
  const results = await revokeIdleResetRunnerCredentials({ resetsSince: new Date(Date.now() - 14 * 24 * 3600 * 1000) }, db);
  assert.deepEqual(results.map(({ resetId, revoked }) => ({ resetId, revoked })), [{ resetId: RESET_ID, revoked: [OLD_KEY] }]);
  const after = await state();
  assert.equal(after[OLD_KEY], AGENT_RESET_REVOKE_REASON);
  assert.equal(after[K1], null, "R1's new key stays");
});
