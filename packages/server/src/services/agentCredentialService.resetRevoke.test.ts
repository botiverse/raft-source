import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "../db/index";
import { migratePglite } from "../db/pgliteMigrations";
import * as schema from "../db/schema";
import { AGENT_RESET_REVOKE_REASON, readDatabaseNow, revokeAgentRunnerCredentialsForReset, revokeAgentRunnerCredentialsOnFirstUse } from "./agentCredentialService";

// A person's Restart / Reset revokes the agent's live runner credentials, on the real schema.
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PERSON = id(0x101);
const SERVER = id(0x201);
const MACHINE = id(0x301);
const OTHER_MACHINE = id(0x302);
const AGENT = id(0x401);
const OTHER_AGENT = id(0x402);
const RUNNER = "runner:claude:00000000";
const NOW = new Date("2026-11-16T10:00:00Z");

type Key = { agent?: string; name?: string; issuedVia?: string; machine?: string | null; createdBy?: string; revoked?: boolean; provision?: boolean };
const KEYS: Record<string, Key> = {
  [id(0x501)]: {}, // a live runner key of this agent: revoked
  [id(0x502)]: { machine: OTHER_MACHINE }, // one another Machine minted: revoked
  [id(0x503)]: { issuedVia: "human", createdBy: PERSON, machine: null, name: "laptop" }, // a person's key: spared
  [id(0x504)]: { issuedVia: "app", machine: null, name: "app-bot" }, // an App's: spared
  [id(0x505)]: { issuedVia: "provision", machine: null, name: "runner:hosted" }, // a cloud runtime's: spared
  [id(0x506)]: { provision: true }, // a provider holds it, whatever its classification: spared
  [id(0x507)]: { name: "ci-runner" }, // not named as a runner credential: spared
  [id(0x508)]: { createdBy: PERSON }, // a person issued it: spared
  [id(0x509)]: { agent: OTHER_AGENT }, // another agent's runner key: spared
  [id(0x50a)]: { revoked: true }, // already revoked: untouched
};

async function seeded() {
  const client = new PGlite();
  await migratePglite(client);
  const db = drizzle(client, { schema }) as unknown as Database;
  await client.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, 'p@test.invalid', 'p', 'x')`, [PERSON]);
  await client.query(`INSERT INTO servers (id, name, slug, owner_id) VALUES ($1, 's', 's', $2)`, [SERVER, PERSON]);
  for (const machineId of [MACHINE, OTHER_MACHINE]) {
    await client.query(`INSERT INTO daemons (id, server_id, user_id, name, api_key_hash) VALUES ($1, $2, $3, 'm', 'x')`, [machineId, SERVER, PERSON]);
  }
  for (const agentId of [AGENT, OTHER_AGENT]) {
    await client.query(`INSERT INTO agents (id, server_id, name, daemon_id, status) VALUES ($1, $2, $3, $4, 'active')`, [agentId, SERVER, `a-${agentId.slice(-3)}`, MACHINE]);
  }
  for (const [keyId, key] of Object.entries(KEYS)) {
    await client.query(
      `INSERT INTO agent_credentials (id, agent_id, api_key_hash, api_key_prefix, scopes, name, issued_via, issued_by_machine_id,
         created_by_user_id, revoked_at, revoked_reason)
       VALUES ($1, $2, 'x', 'sk_agent_x', '{send}', $3, $4, $5, $6,
         CASE WHEN $7::boolean THEN $8::timestamptz - interval '1 day' END,
         CASE WHEN $7::boolean THEN 'managed_runner_launch_ended' END)`,
      [keyId, key.agent ?? AGENT, key.name ?? RUNNER, key.issuedVia ?? "computer", key.machine === undefined ? MACHINE : key.machine,
        key.createdBy ?? null, key.revoked ?? false, NOW.toISOString()],
    );
    if (key.provision) {
      await client.query(
        `INSERT INTO agent_runtime_provisions (agent_id, server_id, provider, state, credential_id, provisioned_name, provisioned_instructions)
         VALUES ($1, $2, 'antiproton', 'active', $3, 'n', 'i')`,
        [key.agent ?? AGENT, SERVER, keyId],
      );
    }
  }
  const credentials = async () => Object.fromEntries((await client.query<{ id: string; revoked_reason: string | null; revoked_by_user_id: string | null }>(
    `SELECT id, revoked_reason, revoked_by_user_id FROM agent_credentials ORDER BY id`,
  )).rows.map((row) => [row.id, { reason: row.revoked_reason, by: row.revoked_by_user_id }]));
  const audits = async () => (await client.query<{
    server_id: string; event_type: string; outcome: string; source: string; actor_type: string; actor_id: string | null;
    subject_type: string | null; subject_id: string | null; target_type: string; target_id: string; metadata: Record<string, unknown>;
  }>(`SELECT * FROM integration_audit_events WHERE event_type = 'agent_credential.revoked' ORDER BY target_id`)).rows;
  // The reset began after every key above was created (the database's clock).
  const resetStartedAt = await readDatabaseNow(db);
  return { client, db, credentials, audits, resetStartedAt };
}

test("revokes exactly the agent's live runner credentials and audits each, with the person who reset as actor", async () => {
  const { db, credentials, audits, resetStartedAt } = await seeded();
  const revoked = await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: SERVER, actorUserId: PERSON, createdBefore: resetStartedAt, now: NOW }, db);
  assert.deepEqual([...revoked].sort(), [id(0x501), id(0x502)]);

  const after = await credentials();
  for (const keyId of Object.keys(KEYS)) {
    const expected = keyId === id(0x501) || keyId === id(0x502)
      ? { reason: AGENT_RESET_REVOKE_REASON, by: PERSON }
      : keyId === id(0x50a) ? { reason: "managed_runner_launch_ended", by: null } : { reason: null, by: null };
    assert.deepEqual(after[keyId], expected, keyId);
  }

  const events = await audits();
  assert.equal(events.length, 2, "one audit event per revoked key");
  const operationIds = new Set<unknown>();
  for (const [index, event] of events.entries()) {
    const credentialId = [id(0x501), id(0x502)][index]!;
    assert.equal(event.server_id, SERVER);
    assert.equal(event.outcome, "success");
    assert.equal(event.source, "web");
    assert.equal(event.actor_type, "human");
    assert.equal(event.actor_id, PERSON);
    assert.equal(event.subject_type, "agent");
    assert.equal(event.subject_id, AGENT);
    assert.equal(event.target_type, "agent_credential");
    assert.equal(event.target_id, credentialId);
    const { operationId, ...metadata } = event.metadata;
    assert.deepEqual(metadata, { agentId: AGENT, credentialId, reason: AGENT_RESET_REVOKE_REASON, via: "reset" });
    operationIds.add(operationId);
  }
  assert.equal(operationIds.size, 1, "one operation");

  assert.deepEqual(await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: SERVER, actorUserId: PERSON, createdBefore: resetStartedAt, now: NOW }, db), [], "a repeat revokes nothing");
  assert.equal((await audits()).length, 2, "and records nothing");
});

test("an agent on another server revokes nothing", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  const otherServer = id(0x202);
  await client.query(`INSERT INTO servers (id, name, slug, owner_id) VALUES ($1, 's2', 's2', $2)`, [otherServer, PERSON]);
  const before = await credentials();
  assert.deepEqual(await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: otherServer, actorUserId: PERSON, createdBefore: resetStartedAt, now: NOW }, db), []);
  assert.deepEqual(await credentials(), before);
});

test("a person gone since the reset was asked: still revoked, audited as the system", async () => {
  const { db, credentials, audits, resetStartedAt } = await seeded();
  const revoked = await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: SERVER, actorUserId: id(0x199), createdBefore: resetStartedAt, now: NOW }, db);
  assert.equal(revoked.length, 2);
  assert.deepEqual((await credentials())[id(0x501)], { reason: AGENT_RESET_REVOKE_REASON, by: null });
  for (const event of await audits()) {
    assert.equal(event.actor_type, "system");
    assert.equal(event.actor_id, null);
    assert.equal(event.source, "system");
  }
});

test("a runner key created when the reset began or after (the new launch's, minted after its start) stays", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  const NEW_KEY = id(0x5ff);
  const AT_BOUND = id(0x5fe);
  for (const [keyId, createdAt] of [[NEW_KEY, null], [AT_BOUND, resetStartedAt]] as const) {
    await client.query(
      `INSERT INTO agent_credentials (id, agent_id, api_key_hash, api_key_prefix, scopes, name, issued_via, issued_by_machine_id, created_at)
       VALUES ($1, $2, 'x', 'sk_agent_x', '{send}', $3, 'computer', $4, COALESCE($5::timestamptz, now()))`,
      [keyId, AGENT, RUNNER, MACHINE, createdAt],
    );
  }
  const revoked = await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: SERVER, actorUserId: PERSON, createdBefore: resetStartedAt, now: NOW }, db);
  assert.deepEqual([...revoked].sort(), [id(0x501), id(0x502)], "only the keys created before the reset began");
  const after = await credentials();
  assert.deepEqual(after[NEW_KEY], { reason: null, by: null });
  assert.deepEqual(after[AT_BOUND], { reason: null, by: null });
});

test("a person's reset also revokes the renewals of the old keys, whenever renewed; the new launch's key and its renewals stay", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  const RENEWED = id(0x5a1); // a renewal of 0x501, before or after the reset began
  const RENEWED_AGAIN = id(0x5a2);
  const NEW_KEY = id(0x5b1);
  const NEW_RENEWED = id(0x5b2);
  for (const keyId of [RENEWED, RENEWED_AGAIN, NEW_KEY, NEW_RENEWED]) await insertRunnerKey(client, keyId);
  await renewed(client, id(0x501), RENEWED);
  await renewed(client, RENEWED, RENEWED_AGAIN);
  await renewed(client, NEW_KEY, NEW_RENEWED);
  // 0x50a was revoked; a renewal it had is the old key's holder's too.
  // (Created well before the bound: the clock may not tell the last seeded key from it.)
  await client.query(`UPDATE agent_credentials SET created_at = $2::timestamptz - interval '1 minute' WHERE id = $1`, [id(0x50a), resetStartedAt]);
  const OF_REVOKED = id(0x5a3);
  await insertRunnerKey(client, OF_REVOKED);
  await renewed(client, id(0x50a), OF_REVOKED);
  // Only keys created before the bound are roots: here every key above was created after it.
  const bound = resetStartedAt;
  const revoked = await revokeAgentRunnerCredentialsForReset({ agentId: AGENT, serverId: SERVER, actorUserId: PERSON, createdBefore: bound, now: NOW }, db);
  assert.deepEqual([...revoked].sort(), [id(0x501), id(0x502), RENEWED, RENEWED_AGAIN, OF_REVOKED].sort());
  const after = await credentials();
  assert.deepEqual(after[NEW_KEY], { reason: null, by: null });
  assert.deepEqual(after[NEW_RENEWED], { reason: null, by: null });
});

// #wg-rbac:#79 step 2: the first use of a newer key completes a reset's revoke.

async function insertRunnerKey(client: PGlite, keyId: string, key: { machine?: string; createdAt?: string; name?: string } = {}) {
  await client.query(
    `INSERT INTO agent_credentials (id, agent_id, api_key_hash, api_key_prefix, scopes, name, issued_via, issued_by_machine_id, created_at)
     VALUES ($1, $2, 'x', 'sk_agent_x', '{send}', $3, 'computer', $4, COALESCE($5::timestamptz, clock_timestamp()))`,
    [keyId, AGENT, key.name ?? RUNNER, key.machine ?? MACHINE, key.createdAt ?? null],
  );
}

/** What renewRunnerCredential leaves: the old row names its renewal. */
async function renewed(client: PGlite, oldId: string, newId: string) {
  await client.query(`UPDATE agent_credentials SET replaced_by_credential_id = $2 WHERE id = $1`, [oldId, newId]);
}

const RESET_ID = id(0x601);

/** What the reset route writes: the reset's row, with the database clock read before the reset. */
async function recordReset(client: PGlite, reset: { started: string; id?: string; kind?: string; actorKind?: string; occurredAgo?: string; withBound?: boolean }) {
  await client.query(
    `INSERT INTO agent_operator_events (id, server_id, agent_id, occurred_at, actor_kind, actor_user_id, kind, details)
     VALUES ($1, $2, $3, now() - $4::interval, $5, $6, $7, $8::jsonb)`,
    [reset.id ?? RESET_ID, SERVER, AGENT, reset.occurredAgo ?? "0 seconds", reset.actorKind ?? "user", (reset.actorKind ?? "user") === "user" ? PERSON : null,
      reset.kind ?? "restart", reset.withBound === false ? null : JSON.stringify({ resetStartedAt: reset.started })],
  );
}

test("the first use of a key minted after a person's reset revokes the agent's runner keys that Computer minted before it, and their renewals; audited per key", async () => {
  const { client, db, credentials, audits, resetStartedAt } = await seeded();
  const RENEWED_AFTER = id(0x5a1);
  await insertRunnerKey(client, RENEWED_AFTER);
  await renewed(client, id(0x501), RENEWED_AFTER);
  await recordReset(client, { started: resetStartedAt });
  const NEW_KEY = id(0x5b1);
  await insertRunnerKey(client, NEW_KEY);

  const result = await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: NEW_KEY, now: NOW }, db);
  assert.ok(result);
  assert.equal(result.resetId, RESET_ID);
  assert.equal(result.agentId, AGENT);
  assert.ok(result.boundAgeMs >= 0);
  assert.deepEqual([...result.revoked].sort(), [id(0x501), RENEWED_AFTER].sort(), "this Computer's old key and its renewal; not 0x502 (another Machine's)");
  const after = await credentials();
  assert.deepEqual(after[NEW_KEY], { reason: null, by: null }, "the key used stays");
  assert.deepEqual(after[id(0x502)], { reason: null, by: null }, "another Machine's key stays (refused by auth while the agent is here)");
  for (const keyId of [id(0x503), id(0x504), id(0x505), id(0x506), id(0x507), id(0x508), id(0x509)]) {
    assert.deepEqual(after[keyId], { reason: null, by: null }, `${keyId}: not a runner key of this agent`);
  }
  const events = await audits();
  assert.deepEqual(events.map((event) => event.target_id).sort(), [id(0x501), RENEWED_AFTER].sort());
  for (const event of events) {
    assert.equal(event.actor_id, PERSON, "the person who reset");
    assert.equal(event.metadata.via, "reset_first_use");
  }

  const again = await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: NEW_KEY, now: NOW }, db);
  assert.deepEqual(again?.revoked, [], "idempotent: nothing left (noop)");
});

test("the rebound process renewing its old key after the reset revokes nothing: a renewal is never a newer key", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  await recordReset(client, { started: resetStartedAt });
  const RENEWED_AFTER = id(0x5a1);
  await insertRunnerKey(client, RENEWED_AFTER);
  await renewed(client, id(0x501), RENEWED_AFTER);
  const RENEWED_AGAIN = id(0x5a2);
  await insertRunnerKey(client, RENEWED_AGAIN);
  await renewed(client, RENEWED_AFTER, RENEWED_AGAIN);
  const before = await credentials();
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: RENEWED_AFTER, now: NOW }, db), null);
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: RENEWED_AGAIN, now: NOW }, db), null);
  assert.deepEqual(await credentials(), before);
});

for (const path of ["fallback mint near expiry (renewal failing)", "re-mint after a 401 revoked or unknown (#16579)"] as const) {
  test(`caveat, ${path}: the old process's fresh key revokes the keys it moved off; the fresh key keeps working`, async () => {
    const { client, db, credentials, resetStartedAt } = await seeded();
    await recordReset(client, { started: resetStartedAt });
    // The rebound process renewed its key once after the reset.
    const RENEWED_AFTER = id(0x5a1);
    await insertRunnerKey(client, RENEWED_AFTER);
    await renewed(client, id(0x501), RENEWED_AFTER);
    if (path.startsWith("re-mint")) {
      // Its current key was refused (revoked by something else), so it re-mints.
      await client.query(`UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'runner_not_held' WHERE id = $1`, [RENEWED_AFTER]);
    }
    // Both paths are a plain mint: a new root key, no lineage on the server.
    const FRESH = id(0x5c1);
    await insertRunnerKey(client, FRESH);
    const result = await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: FRESH, now: NOW }, db);
    const expected = path.startsWith("re-mint") ? [id(0x501)] : [id(0x501), RENEWED_AFTER];
    assert.deepEqual([...(result?.revoked ?? [])].sort(), expected.sort(), "only keys the process has already moved off");
    assert.deepEqual((await credentials())[FRESH], { reason: null, by: null });
  });
}

test("no first use counts without a person's reset before the key, in the window, with its bound", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  const NEW_KEY = id(0x5b1);
  await insertRunnerKey(client, NEW_KEY);
  const before = await credentials();
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: NEW_KEY, now: NOW }, db), null, "no reset");

  // Not a person's (actor_kind system), a reset row from before this shipped (no bound), one older than the window.
  await recordReset(client, { id: id(0x602), started: resetStartedAt, actorKind: "system" });
  await recordReset(client, { id: id(0x603), started: resetStartedAt, withBound: false });
  await recordReset(client, { id: id(0x604), started: resetStartedAt, occurredAgo: "9 days" });
  // A person's stop is not a reset.
  await recordReset(client, { id: id(0x605), started: resetStartedAt, kind: "stop" });
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: NEW_KEY, now: NOW }, db), null);
  assert.deepEqual(await credentials(), before);
});

test("a key created when the reset began or before it, or another class of key, or another Machine's, does not trigger", async () => {
  const { client, db, credentials, resetStartedAt } = await seeded();
  await recordReset(client, { started: resetStartedAt });
  const AT_BOUND = id(0x5d1);
  await insertRunnerKey(client, AT_BOUND, { createdAt: resetStartedAt });
  const NOT_RUNNER = id(0x5d2);
  await insertRunnerKey(client, NOT_RUNNER, { name: "ci-runner" });
  const before = await credentials();
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: id(0x501), now: NOW }, db), null, "an old key");
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: AT_BOUND, now: NOW }, db), null, "created at the bound: strict <");
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: NOT_RUNNER, now: NOW }, db), null);
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: id(0x503), now: NOW }, db), null, "a person's key");
  assert.equal(await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: "not-an-id", now: NOW }, db), null);
  assert.deepEqual(await credentials(), before);

  // Another Machine's new key revokes only that Machine's old keys.
  const OTHER_NEW = id(0x5d3);
  await insertRunnerKey(client, OTHER_NEW, { machine: OTHER_MACHINE });
  const result = await revokeAgentRunnerCredentialsOnFirstUse({ credentialId: OTHER_NEW, now: NOW }, db);
  assert.deepEqual(result?.revoked, [id(0x502)]);
  assert.deepEqual((await credentials())[id(0x501)], { reason: null, by: null });
});
