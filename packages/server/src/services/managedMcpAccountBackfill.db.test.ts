// #wg-apps-ux:#61: the MCP account model's backfill and diff on a real database. The backfill makes the
// account tables say what the old rule says (every shared Connection a shared account, the default,
// named Agents from pins to another one, exclusions for enabled=false, dead pins and unvouched Apps;
// #61 round 2), writes nothing on a second run, and never deletes a Connection; the
// diff counts every (Agent, App) whose answer differs, by category, with `unexplained` only for
// differences nobody approved. With the flag on, the call path answers from the account tables.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "../db/index";
import {
  featureFlags,
  managedMcpAppAccounts,
  managedMcpAppExclusions,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  managedMcpSharedAccountAgents,
} from "../db/schema";
import { createAgent } from "./agentService";
import { addMember } from "./serverService";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY } from "./featureFlagService";
import { applyMcpAccountBackfill, diffMcpAccountModel, planMcpAccountBackfill } from "./managedMcpAccountBackfill";
import { admittedMcpConnectionId } from "./managedMcpService";

const ENDPOINT = "https://docs-backfill.example.test/mcp";

async function setModelFlag(on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key: MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

test("⭐ backfill carries the old rule over, a re-run writes nothing, and the diff explains every difference", async ({ seed }) => {
  const alice = await seed.human({ displayName: "Alice" });
  const bob = await seed.human({ displayName: "Bob" });
  const carol = await seed.human({ displayName: "Carol" });
  const server = await seed.server({ owner: alice });
  await addMember(server.id, bob.id, "member");
  await addMember(server.id, carol.id, "member");
  const suffix = randomUUID().slice(0, 6);
  const agent = (label: string, creatorId: string) => createAgent(server.id, `${label}${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
  const a1 = await agent("Alices", alice.id);
  const a2 = await agent("Bobs", bob.id);
  const a3 = await agent("Carols", carol.id);
  const a4 = await agent("BobsTwo", bob.id);
  const db = getDb();
  const app = async (name: string, values: Partial<typeof managedMcpServers.$inferInsert>) => (await db.insert(managedMcpServers).values({
    serverId: server.id, name: `${name}${suffix}`, endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url", oauthStatus: "connected",
    serverVouchedAt: new Date(), membersCanConnect: true, ...values,
  }).returning())[0]!;
  const connection = async (appId: string, values: Partial<typeof managedMcpCredentials.$inferInsert>) => (await db.insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: appId, isServerDefault: false, authKind: "oauth", authStatus: "ready", authorizedEndpointUrl: ENDPOINT, ...values,
  }).returning())[0]!;
  const assign = (appId: string, agentId: string, values: Partial<typeof managedMcpAssignments.$inferInsert>) =>
    db.insert(managedMcpAssignments).values({ serverId: server.id, mcpServerId: appId, agentId, ...values });

  // V: vouched; S1 the default, S2 a second shared one. Bobs pinned to S2 (named on it), BobsTwo pinned
  // to S1 (the same answer), Carols off. Bob's own account P1 given to BobsTwo and (over Carols' off) Carols.
  const v = await app("V", {});
  const s1 = await connection(v.id, { isServerDefault: true });
  const s2 = await connection(v.id, {});
  const p1 = await connection(v.id, { ownerKind: "personal", ownerUserId: bob.id });
  await assign(v.id, a2.id, { connectionMode: "pinned", boundConnectionId: s2.id });
  await assign(v.id, a4.id, { connectionMode: "pinned", boundConnectionId: s1.id });
  await assign(v.id, a3.id, { enabled: false });
  await db.insert(managedMcpPersonalGrants).values([
    { serverId: server.id, agentId: a4.id, mcpServerId: v.id, connectionId: p1.id, grantedByUserId: bob.id },
    { serverId: server.id, agentId: a3.id, mcpServerId: v.id, connectionId: p1.id, grantedByUserId: bob.id },
  ]);
  // U: not vouched, Alice's; Alices has it (its creator's App), Bobs by an enabled row; the others don't.
  const u = await app("U", { serverVouchedAt: null, createdByUserId: alice.id });
  await connection(u.id, { isServerDefault: true });
  await assign(u.id, a2.id, {});
  // Z: not vouched, nobody's, nobody has it: no exclusion list; every Agent gains it (reported).
  const z = await app("Z", { serverVouchedAt: null, createdByUserId: null });
  await connection(z.id, { isServerDefault: true });
  // D: Alices pinned to a Connection since deleted.
  const d = await app("D", {});
  await connection(d.id, { isServerDefault: true });
  await assign(d.id, a1.id, { connectionMode: "pinned", boundConnectionId: null });
  // O: its only shared Connection is not the default; Carols pinned to it.
  const o = await app("O", {});
  const s5 = await connection(o.id, {});
  await assign(o.id, a3.id, { connectionMode: "pinned", boundConnectionId: s5.id });
  // M (round 2): two shared Connections, neither the default; BobsTwo pinned to M2. No default: the
  // others have no account, as before; BobsTwo is named on M2.
  const m = await app("M", {});
  await connection(m.id, {});
  const m2 = await connection(m.id, {});
  await assign(m.id, a4.id, { connectionMode: "pinned", boundConnectionId: m2.id });

  const planned = await planMcpAccountBackfill(db, server.id);
  assert.equal(planned.apps, 6);
  assert.equal(planned.agents, 4);
  assert.equal(planned.sharedAccounts, 8);
  assert.equal(planned.personalAccounts, 1);
  assert.deepEqual(planned.exclusions, { migrated_disabled: 1, migrated_dead_pin: 1, migrated_unvouched: 2 });
  assert.equal(planned.namedShared, 2);
  assert.deepEqual(planned.multiShared.sort(), [v.id, m.id].sort());
  assert.deepEqual(planned.sharedNoDefault, [m.id]);
  assert.deepEqual(planned.singleSharedNotDefault, [o.id]);
  assert.deepEqual(planned.unvouchedUnused, [z.id]);
  // A dry run writes nothing.
  assert.equal((await db.select().from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.serverId, server.id))).length, 0);

  const applied = await applyMcpAccountBackfill(db, server.id);
  assert.deepEqual(applied.written, { accounts: 9, defaultsChanged: 5, exclusionsAdded: 4, exclusionsRemoved: 0, namedAdded: 2, namedRemoved: 0 });
  const accounts = await db.select().from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.serverId, server.id));
  const accountOf = new Map(accounts.map((row) => [row.id, row]));
  const defaults = accounts.filter((row) => row.isDefault).map((row) => row.connectionId);
  assert.equal(defaults.length, 5, "V, U, Z, D, O");
  assert.ok(defaults.includes(s1.id) && defaults.includes(s5.id) && !defaults.includes(s2.id));
  assert.equal(accounts.filter((row) => row.mcpServerId === m.id && row.isDefault).length, 0, "M has no default");
  const named = await db.select().from(managedMcpSharedAccountAgents).where(eq(managedMcpSharedAccountAgents.serverId, server.id));
  assert.deepEqual(
    named.map((row) => `${row.agentId}:${row.mcpServerId}:${accountOf.get(row.accountId)!.connectionId}`).sort(),
    [`${a2.id}:${v.id}:${s2.id}`, `${a4.id}:${m.id}:${m2.id}`].sort(),
  );
  const exclusions = await db.select().from(managedMcpAppExclusions).where(eq(managedMcpAppExclusions.serverId, server.id));
  assert.deepEqual(
    exclusions.map((row) => `${row.mcpServerId}:${row.agentId}:${row.source}`).sort(),
    [`${v.id}:${a3.id}:migrated_disabled`, `${d.id}:${a1.id}:migrated_dead_pin`, `${u.id}:${a3.id}:migrated_unvouched`, `${u.id}:${a4.id}:migrated_unvouched`].sort(),
  );
  // The creator's old switch is the creator's exclusion (Tenny 3d5aedcd): creator_excluded with it.
  assert.deepEqual(exclusions.filter((row) => row.creatorExcluded).map((row) => row.source), ["migrated_disabled"]);
  const again = await applyMcpAccountBackfill(db, server.id);
  assert.deepEqual(again.written, { accounts: 0, defaultsChanged: 0, exclusionsAdded: 0, exclusionsRemoved: 0, namedAdded: 0, namedRemoved: 0 }, "a re-run writes nothing");

  const diff = await diffMcpAccountModel(db, server.id);
  assert.equal(diff.pairs, 24);
  assert.equal(diff.unexplained, 0, JSON.stringify(diff.byCategory));
  // Z: every Agent gains it; O: the three default followers gain S5. No multi_shared difference left
  // (V's and M's pinned Agents are named), and Carols on V stays off: its creator's old switch stops
  // Bob's account too (rule 5), as the old rule did.
  assert.deepEqual(diff.byCategory, { unvouched_unused: 4, single_shared_not_default: 3 });

  // The old rule changes and the backfill hasn't run: unexplained, until it runs again.
  await db.update(managedMcpAssignments).set({ enabled: true }).where(and(eq(managedMcpAssignments.agentId, a3.id), eq(managedMcpAssignments.mcpServerId, v.id)));
  await db.update(managedMcpAssignments).set({ connectionMode: "default", boundConnectionId: null }).where(and(eq(managedMcpAssignments.agentId, a1.id), eq(managedMcpAssignments.mcpServerId, d.id)));
  assert.equal((await diffMcpAccountModel(db, server.id)).unexplained, 1, "Alices on D");
  const resync = await applyMcpAccountBackfill(db, server.id);
  assert.equal(resync.written.exclusionsRemoved, 2);
  assert.equal((await diffMcpAccountModel(db, server.id)).unexplained, 0);

  // The old default given up on V (2 shared, no default): S1 stays a shared account, no longer the
  // default; its Connection is kept.
  await db.update(managedMcpCredentials).set({ isServerDefault: false }).where(eq(managedMcpCredentials.id, s1.id));
  const undefaulted = await applyMcpAccountBackfill(db, server.id);
  assert.equal(undefaulted.written.defaultsChanged, 1);
  assert.equal((await db.select().from(managedMcpAppAccounts).where(and(eq(managedMcpAppAccounts.connectionId, s1.id), eq(managedMcpAppAccounts.isDefault, false)))).length, 1);
  assert.equal((await diffMcpAccountModel(db, server.id)).unexplained, 0);
  // And the default back on S2, where Bobs is named: its name goes before it becomes the default.
  await db.update(managedMcpCredentials).set({ isServerDefault: true }).where(eq(managedMcpCredentials.id, s2.id));
  const moved = await applyMcpAccountBackfill(db, server.id);
  assert.deepEqual([moved.written.defaultsChanged, moved.written.namedRemoved], [1, 1]);
  assert.equal((await diffMcpAccountModel(db, server.id)).unexplained, 0);
});

test("⭐ with mcp_account_model on, the call path answers from the account tables", async ({ seed }) => {
  const alice = await seed.human({ displayName: "Alice" });
  const server = await seed.server({ owner: alice });
  const suffix = randomUUID().slice(0, 6);
  const mine = await createAgent(server.id, `Mine${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: alice.id });
  const db = getDb();
  const [app] = await db.insert(managedMcpServers).values({
    serverId: server.id, name: `O${suffix}`, endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url", oauthStatus: "connected", serverVouchedAt: new Date(),
  }).returning();
  const [only] = await db.insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: app!.id, isServerDefault: false, authKind: "oauth", authStatus: "ready", authorizedEndpointUrl: ENDPOINT,
  }).returning();
  try {
    await setModelFlag(false);
    await applyMcpAccountBackfill(db, server.id);
    // Old rule: no default, so a default follower has no Connection.
    assert.equal(await admittedMcpConnectionId(db, server.id, mine.id, app!.id), null);
    await setModelFlag(true);
    // The account model: the App's only shared Connection is its shared account.
    assert.equal(await admittedMcpConnectionId(db, server.id, mine.id, app!.id), only!.id);
    await db.insert(managedMcpAppExclusions).values({ serverId: server.id, mcpServerId: app!.id, agentId: mine.id, source: "admin", excludedByUserId: alice.id });
    assert.equal(await admittedMcpConnectionId(db, server.id, mine.id, app!.id), null, "excluded");
    // Round 2: a second shared account the Agent is named on still works under an admin's exclusion…
    const [second] = await db.insert(managedMcpCredentials).values({
      serverId: server.id, mcpServerId: app!.id, isServerDefault: false, authKind: "oauth", authStatus: "ready", authorizedEndpointUrl: ENDPOINT,
    }).returning();
    const [account] = await db.insert(managedMcpAppAccounts).values({ serverId: server.id, mcpServerId: app!.id, kind: "shared", connectionId: second!.id }).returning();
    await db.insert(managedMcpSharedAccountAgents).values({ serverId: server.id, mcpServerId: app!.id, agentId: mine.id, accountId: account!.id });
    assert.equal(await admittedMcpConnectionId(db, server.id, mine.id, app!.id), second!.id);
    // …and stops once its creator turns the App off too.
    await db.update(managedMcpAppExclusions).set({ creatorExcluded: true }).where(eq(managedMcpAppExclusions.agentId, mine.id));
    assert.equal(await admittedMcpConnectionId(db, server.id, mine.id, app!.id), null, "turned off by its creator");
  } finally {
    await setModelFlag(false);
  }
});
