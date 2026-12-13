import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { migratePglite } from "./pgliteMigrations";

// Migration 0898_app_admin_raft_operators (#proj-apps:#151): a person who is
// an owner or admin of /raft now passes every App Admin gate a Botiverse owner
// or admin passes, with the same checks; members, guests, retired accounts, a
// deleted /raft and agents do not (guests: App Admin's fixture tests). Agents keep their rules: refused by the
// review and registry gates, Botiverse agent admins only for templates.

const BOTIVERSE = "95f993fa-2a68-4797-b8ae-7beb7d984ada";
const RAFT = "bccd5969-5c94-498c-9221-625f87d5ca12";

async function sqlState(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
  assert.fail("expected the statement to be refused");
}

async function seeded() {
  const pg = new PGlite();
  await migratePglite(pg);
  const person = async (name: string, retired = false) => {
    const id = randomUUID();
    await pg.query(
      "INSERT INTO users (id, email, name, password_hash, retired_at) VALUES ($1, $2, $3, 'fixture-value-not-a-credential', $4)",
      [id, `${id}@example.test`, `${name}-${id.slice(0, 8)}`, retired ? new Date() : null],
    );
    return id;
  };
  const founder = await person("founder");
  const other = randomUUID();
  await pg.query(
    "INSERT INTO servers (id, name, slug, owner_id) VALUES ($1, 'Botiverse', 'botiverse-fixture', $4), ($2, 'raft', 'raft-fixture', $4), ($3, 'Other', 'other-fixture', $4)",
    [BOTIVERSE, RAFT, other, founder],
  );
  const people = {
    botiverseAdmin: await person("botiverse-admin"),
    raftAdmin: await person("raft-admin"),
    raftOwner: await person("raft-owner"),
    raftMember: await person("raft-member"),
    raftRetiredAdmin: await person("raft-retired", true),
    bothAdmin: await person("both-admin"),
    otherAdmin: await person("other-admin"),
  };
  const member = (server: string, user: string, role: string) =>
    pg.query("INSERT INTO server_members (server_id, user_id, role) VALUES ($1, $2, $3)", [server, user, role]);
  await member(BOTIVERSE, people.botiverseAdmin, "admin");
  await member(RAFT, people.raftAdmin, "admin");
  await member(RAFT, people.raftOwner, "owner");
  await member(RAFT, people.raftMember, "member");
  await member(RAFT, people.raftRetiredAdmin, "admin");
  await member(BOTIVERSE, people.bothAdmin, "admin");
  await member(RAFT, people.bothAdmin, "admin");
  await member(other, people.otherAdmin, "admin");
  const agents = { botiverseAdmin: randomUUID(), raftAdmin: randomUUID() };
  await pg.query("INSERT INTO agents (id, server_id, name) VALUES ($1, $2, 'botiverse-admin-agent'), ($3, $4, 'raft-admin-agent')", [agents.botiverseAdmin, BOTIVERSE, agents.raftAdmin, RAFT]);
  await pg.query("INSERT INTO server_agent_members (server_id, agent_id, role) VALUES ($1, $2, 'admin'), ($3, $4, 'admin')", [BOTIVERSE, agents.botiverseAdmin, RAFT, agents.raftAdmin]);
  return { pg, people, agents };
}

test("the review decider gate and the registry gate admit /raft's owners and admins as Botiverse's, and no one else", async () => {
  const { pg, people, agents } = await seeded();
  try {
    const gates = [
      { fn: "marketplace_review_require_decider", refused: "RVW07", unknown: "RVW01" },
      { fn: "official_app_registry_require_operator", refused: "ORG07", unknown: "ORG01" },
    ];
    for (const gate of gates) {
      const call = (type: string, id: string) => pg.query<{ id: string }>(`SELECT public.${gate.fn}($1, $2) AS id`, [type, id]);
      for (const id of [people.botiverseAdmin, people.raftAdmin, people.raftOwner, people.bothAdmin]) {
        assert.equal((await call("human", id)).rows[0]!.id, id, gate.fn);
      }
      for (const [who, id] of [["/raft member", people.raftMember], ["admin of another Server", people.otherAdmin]] as const) {
        assert.equal(await sqlState(call("human", id)), gate.refused, `${gate.fn}: ${who}`);
      }
      assert.equal(await sqlState(call("human", people.raftRetiredAdmin)), gate.unknown, `${gate.fn}: retired /raft admin`);
      for (const id of [agents.raftAdmin, agents.botiverseAdmin, people.raftAdmin]) {
        assert.equal(await sqlState(call("agent", id)), gate.refused, `${gate.fn}: an agent`);
      }
    }
    // A deleted /raft makes no one a decider; an admin of both still is, through Botiverse.
    await pg.query("UPDATE servers SET deleted_at = now() WHERE id = $1", [RAFT]);
    for (const gate of gates) {
      assert.equal(await sqlState(pg.query(`SELECT public.${gate.fn}('human', $1)`, [people.raftAdmin])), gate.refused, gate.fn);
      assert.equal((await pg.query<{ id: string }>(`SELECT public.${gate.fn}('human', $1) AS id`, [people.bothAdmin])).rows[0]!.id, people.bothAdmin);
    }
    // And a demotion on /raft is seen by the next call.
    await pg.query("UPDATE servers SET deleted_at = NULL WHERE id = $1", [RAFT]);
    await pg.query("UPDATE server_members SET role = 'member' WHERE server_id = $1 AND user_id = $2", [RAFT, people.raftAdmin]);
    assert.equal(await sqlState(pg.query("SELECT public.marketplace_review_require_decider('human', $1)", [people.raftAdmin])), "RVW07");
  } finally {
    await pg.close();
  }
});

test("templates: /raft's owners and admins manage them like Botiverse's people; agent admins count on Botiverse only, as before", async () => {
  const { pg, people, agents } = await seeded();
  try {
    const probe = async (type: string, id: string) => (await pg.query<{ allowed: boolean }>(
      "SELECT public.app_admin_can_manage_mcp_templates($1, $2) AS allowed", [type, id],
    )).rows[0]!.allowed;
    const gate = (type: string, id: string) => pg.query("SELECT public.mcp_template_require_manager($1, $2)", [type, id]);
    for (const id of [people.botiverseAdmin, people.raftAdmin, people.raftOwner, people.bothAdmin]) {
      assert.equal(await probe("human", id), true);
      await gate("human", id);
    }
    assert.equal(await probe("agent", agents.botiverseAdmin), true);
    await gate("agent", agents.botiverseAdmin);
    for (const [type, id] of [["human", people.raftMember], ["human", people.raftRetiredAdmin], ["human", people.otherAdmin], ["agent", agents.raftAdmin]] as const) {
      assert.equal(await probe(type, id), false, id);
      assert.equal(await sqlState(gate(type, id)), "RVW07", id);
    }
    // The person's own Server is the one checked: a deleted /raft refuses its admin even while Botiverse is up.
    await pg.query("UPDATE servers SET deleted_at = now() WHERE id = $1", [RAFT]);
    assert.equal(await probe("human", people.raftAdmin), false);
    assert.equal(await sqlState(gate("human", people.raftAdmin)), "RVW07");
    await gate("human", people.bothAdmin);
    // A deleted Botiverse: its agent admins lose it, /raft's people keep it.
    await pg.query("UPDATE servers SET deleted_at = NULL WHERE id = $1", [RAFT]);
    await pg.query("UPDATE servers SET deleted_at = now() WHERE id = $1", [BOTIVERSE]);
    assert.equal(await sqlState(gate("agent", agents.botiverseAdmin)), "RVW07");
    await gate("human", people.raftAdmin);
    await gate("human", people.bothAdmin);
  } finally {
    await pg.close();
  }
});

test("the review summary answers /raft's owners and admins; /raft's members and agent admins are refused as before", async () => {
  const { pg, people, agents } = await seeded();
  try {
    const summary = async (type: string, id: string) => (await pg.query<{ result: { refused?: string; categories?: unknown[] } }>(
      "SELECT public.app_admin_review_summary($1, $2) AS result", [type, id],
    )).rows[0]!.result;
    for (const id of [people.raftAdmin, people.raftOwner, people.botiverseAdmin]) {
      const answer = await summary("human", id);
      assert.equal(answer.refused, undefined);
      assert.ok(Array.isArray(answer.categories));
    }
    for (const id of [people.raftMember, people.raftRetiredAdmin, people.otherAdmin]) {
      assert.deepEqual(await summary("human", id), { refused: "not_allowed" });
    }
    // /raft agents: unchanged (0896 answers any live /raft agent; App Admin narrows them to its named list).
    assert.equal((await summary("agent", agents.raftAdmin)).refused, undefined);
    const audited = await pg.query<{ actor_id: string; outcome: string }>(
      "SELECT actor_id, outcome FROM integration_audit_events WHERE event_type = 'app_admin.review_summary_read' AND actor_id = $1", [people.raftMember],
    );
    assert.deepEqual(audited.rows.map((row) => row.outcome), ["failure"]);
  } finally {
    await pg.close();
  }
});
