// #wg-apps-ux:#61: which account an Agent uses on an MCP App under the account model
// (`resolveMcpAppAccount`, and `admitFromRows` handed `accountModel`). Pure. Round 2 (cindyz 12-04):
// several shared accounts (a default + named ones); an admin's exclusion stops only the default; the
// creator's "off" stops every account.
import assert from "node:assert/strict";
import { test } from "vitest";
import { mcpExclusionEffect, McpAccountModelIds, PERSONAL_FALLS_BACK_TO_SHARED, resolveMcpAppAccount, type McpAccountModelRows } from "./managedMcpAccountModel";
import { admitFromRows, type ConnectionFacts } from "./managedMcpService";

const APP = "40000000-0000-4000-8000-000000000001";
const ENDPOINT = "https://docs.example.test/mcp";
const server = { id: APP, enabled: true, authMode: "oauth" as "oauth" | "none" | "headers", oauthStatus: "connected" as "connected" | "disconnected" | "pending" | "error", endpointUrl: ENDPOINT };

function connection(id: string, values: Partial<ConnectionFacts> = {}): ConnectionFacts {
  return { id, mcpServerId: APP, isServerDefault: false, ownerKind: "shared", authStatus: "ready", name: null, authorizedEndpointUrl: ENDPOINT, headerNames: [], ...values };
}
const shared = connection("shared", { isServerDefault: true });
const team2 = connection("team2");
const mine = connection("mine", { ownerKind: "personal" });
const personal = (values: Partial<ConnectionFacts> = {}, ownerIsMember = true) => ({ connection: { ...mine, ...values }, ownerIsMember, ownerUserId: "bob" });
const model = (values: Partial<McpAccountModelRows> = {}): McpAccountModelRows => ({ excluded: false, creatorOff: false, adminExcluded: false, defaultAccount: shared, namedAccount: null, ...values });
const adminExcluded = { excluded: true, adminExcluded: true };
const creatorOff = { excluded: true, creatorOff: true };
const credentialOf = (decision: { connection: object }): string | null =>
  "credentialId" in decision.connection ? decision.connection.credentialId as string | null : null;
const resolve = (input: { server?: Partial<typeof server>; personalGrant?: ReturnType<typeof personal> | null; model?: McpAccountModelRows }) =>
  resolveMcpAppAccount({ server: { ...server, ...input.server }, personalGrant: input.personalGrant ?? null, model: input.model ?? model() });

test("the default shared account for every Agent not excluded; none when the App has no default", () => {
  const used = resolve({});
  assert.deepEqual([used.connection, used.status, used.uses], [{ allowed: true, credentialId: "shared", accountKind: "shared" }, "ready", { kind: "shared", connectionId: "shared", isDefault: true }]);
  const none = resolve({ model: model({ defaultAccount: null }) });
  assert.deepEqual([none.connection.allowed, none.status, none.uses, none.block], [false, "none", { kind: "none", reason: "no_shared_account" }, null]);
  const expired = resolve({ model: model({ defaultAccount: { ...shared, authStatus: "expired" } }) });
  assert.deepEqual([expired.connection.allowed, expired.status], [false, "needs_sign_in"]);
});

test("⭐ a named shared account wins over the default, and an admin's exclusion doesn't stop it; no fallback when it is broken", () => {
  const named = resolve({ model: model({ namedAccount: team2 }) });
  assert.deepEqual([credentialOf(named), named.uses], ["team2", { kind: "shared", connectionId: "team2", isDefault: false }]);
  const overExclusion = resolve({ model: model({ ...adminExcluded, namedAccount: team2 }) });
  assert.deepEqual([overExclusion.block, credentialOf(overExclusion)], [null, "team2"]);
  const broken = resolve({ model: model({ namedAccount: { ...team2, authStatus: "expired" } }) });
  assert.deepEqual([broken.connection.allowed, broken.status, broken.used?.id], [false, "needs_sign_in", "team2"]);
  // Named on another App's account: not followed.
  assert.equal(credentialOf(resolve({ model: model({ namedAccount: { ...team2, mcpServerId: "elsewhere" } }) })), "shared");
});

test("⭐ an admin's exclusion: no default shared account, blocked as app_off; also on an App without sign-in", () => {
  const excluded = resolve({ model: model(adminExcluded) });
  assert.deepEqual([excluded.block?.code, excluded.grant, excluded.status, excluded.uses], ["managed_mcp_app_off", "revoked", "none", { kind: "none", reason: "excluded" }]);
  const noSignIn = resolve({ server: { authMode: "none" }, model: model({ ...adminExcluded, defaultAccount: null }) });
  assert.equal(noSignIn.block?.code, "managed_mcp_app_off");
  const open = resolve({ server: { authMode: "none" }, model: model({ defaultAccount: null }) });
  assert.deepEqual([open.connection, open.status], [{ allowed: true, credentialId: null, accountKind: null }, "ready"]);
});

test("⭐ rule 4: a personal account given to the Agent wins over the shared ones and over an admin's exclusion", () => {
  const used = resolve({ personalGrant: personal(), model: model({ namedAccount: team2 }) });
  assert.deepEqual([credentialOf(used), used.uses], ["mine", { kind: "personal", connectionId: "mine", ownerUserId: "bob" }]);
  const overExclusion = resolve({ personalGrant: personal(), model: model(adminExcluded) });
  assert.deepEqual([overExclusion.block, credentialOf(overExclusion)], [null, "mine"]);
});

test("⭐ rule 5: its creator turned the App off: no account works, whoever gave it; App without sign-in too", () => {
  for (const values of [{}, { namedAccount: team2 }, { adminExcluded: true }]) {
    for (const grant of [null, personal()]) {
      const off = resolve({ personalGrant: grant, model: model({ ...creatorOff, ...values }) });
      assert.deepEqual([off.block?.code, off.connection.allowed, off.status, off.uses], ["managed_mcp_app_off", false, "none", { kind: "none", reason: "excluded" }]);
    }
  }
  assert.equal(resolve({ server: { authMode: "none" }, model: model(creatorOff) }).block?.code, "managed_mcp_app_off");
});

test("what an exclusion row means: the creator's (or the old switch) is creatorOff; an admin's over it keeps it", () => {
  assert.deepEqual(mcpExclusionEffect(null), { creatorOff: false, adminExcluded: false });
  assert.deepEqual(mcpExclusionEffect({ source: "creator", creatorExcluded: true }), { creatorOff: true, adminExcluded: false });
  assert.deepEqual(mcpExclusionEffect({ source: "migrated_disabled", creatorExcluded: true }), { creatorOff: true, adminExcluded: false });
  assert.deepEqual(mcpExclusionEffect({ source: "admin", creatorExcluded: true }), { creatorOff: true, adminExcluded: true });
  assert.deepEqual(mcpExclusionEffect({ source: "admin", creatorExcluded: false }), { creatorOff: false, adminExcluded: true });
  assert.deepEqual(mcpExclusionEffect({ source: "migrated_unvouched", creatorExcluded: false }), { creatorOff: false, adminExcluded: true });
  assert.deepEqual(mcpExclusionEffect({ source: "migrated_dead_pin", creatorExcluded: false }), { creatorOff: false, adminExcluded: true });
});

test("⭐ Q3: a personal account that can't be used waits for its owner; never a shared account", () => {
  assert.equal(PERSONAL_FALLS_BACK_TO_SHARED, false);
  for (const grant of [personal({ authStatus: "expired" }), personal({ authorizedEndpointUrl: "https://elsewhere.example.test/mcp" }), personal({}, false)]) {
    const waiting = resolve({ personalGrant: grant, model: model({ namedAccount: team2 }) });
    assert.deepEqual([waiting.connection.allowed, waiting.status, waiting.used?.id, waiting.uses.kind], [false, "needs_sign_in", "mine", "personal"]);
  }
  assert.equal(resolve({ model: model({ defaultAccount: { ...shared, mcpServerId: "elsewhere" } }) }).status, "none");
  assert.equal(credentialOf(resolve({ personalGrant: personal({ mcpServerId: "elsewhere" }) })), "shared");
});

test("an App off on the Server refuses everyone; the default's oauth_status mirror is honoured as before", () => {
  assert.equal(resolve({ server: { enabled: false }, personalGrant: personal() }).block?.code, "managed_mcp_server_disabled");
  assert.equal(resolve({ server: { oauthStatus: "disconnected" } }).connection.allowed, false);
});

test("McpAccountModelIds: the default, named Agents, and a previewed change (nothing written)", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 4, 0, n));
  const ids = new McpAccountModelIds(
    [{ agentId: "rex", mcpServerId: APP, source: "admin", creatorExcluded: false }],
    [
      { rowId: "r2", mcpServerId: APP, connectionId: "team2", isDefault: false, createdAt: at(2) },
      { rowId: "r1", mcpServerId: APP, connectionId: "shared", isDefault: true, createdAt: at(1) },
    ],
    [{ agentId: "rex", mcpServerId: APP, accountRowId: "r2" }, { agentId: "penny", mcpServerId: APP, accountRowId: "r2" }],
  );
  const byId = new Map([[shared.id, shared], [team2.id, team2]]);
  assert.deepEqual(ids.sharedAccounts(APP).map((row) => row.connectionId), ["shared", "team2"]);
  assert.equal(ids.defaultAccountConnectionId(APP), "shared");
  assert.deepEqual(ids.namedAgentIds("team2").sort(), ["penny", "rex"]);
  assert.deepEqual(ids.rowsFor("rex", APP, byId), { excluded: true, creatorOff: false, adminExcluded: true, defaultAccount: shared, namedAccount: team2 });
  // team2 becomes the default: its list goes; Rex (admin-excluded) loses it.
  const switched = ids.withSharedChange(APP, { defaultConnectionId: "team2", dropNamedOf: new Set(["team2"]) });
  assert.equal(switched.defaultAccountConnectionId(APP), "team2");
  assert.deepEqual(switched.rowsFor("rex", APP, byId).namedAccount, null);
  // The default removed: no default.
  const removed = ids.withSharedChange(APP, { defaultConnectionId: null, dropNamedOf: new Set(), removeConnectionId: "shared" });
  assert.equal(removed.defaultAccountConnectionId(APP), null);
  assert.deepEqual(removed.sharedAccounts(APP).map((row) => row.connectionId), ["team2"]);
  // The original is untouched.
  assert.equal(ids.defaultAccountConnectionId(APP), "shared");
});

test("admitFromRows hands the decision to the account model when given its rows, ignoring the old ones", () => {
  const rows = {
    server,
    assignment: { enabled: false, connectionMode: "pinned" as const, boundConnectionId: "gone" },
    autoGranted: false,
    personalGrant: null,
    boundCredential: null,
    defaultCredential: null,
  };
  assert.equal(admitFromRows(rows).block?.code, "managed_mcp_app_off");
  const decision = admitFromRows({ ...rows, accountModel: model() });
  assert.deepEqual([decision.block, credentialOf(decision)], [null, "shared"]);
  assert.equal("uses" in decision, false);
});
