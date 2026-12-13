import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { getDb } from "../db/index";
import { managedMcpCredentials, managedMcpServers, mcpAppTemplates, users } from "../db/schema";
import { addMember, createServer } from "./serverService";
import { encryptManagedMcpHeaders } from "./managedMcpCredentialService";
import { applyMcpAppServerIcon, clearMcpAppLogo, createMcpApp, getMcpAppView, listMcpApps, refreshMcpApp, updateMcpApp } from "./managedMcpAppService";
import { MCP_APP_AUTO_CHECK_FRESH_MS, resetMcpAppCheckClaimsForTests, withMcpAppCheckClaim } from "./managedMcpAppCheckGate";
import { __refreshManagedMcpCatalogWithLoaderForTest, createManagedMcpServer, listManagedMcpServerCatalog, rethrowIfMcpAppNameTaken, updateManagedMcpServer } from "./managedMcpService";
import { mcpStoredServerInfo } from "./managedMcpServerSuggestion";
import { __resetMcpAppTemplatesForTests, findActiveMcpAppTemplate, findMcpAppTemplate, findMcpAppTemplateRow, listMcpAppTemplates, parseMcpAppTemplates } from "./mcpAppTemplates";
import * as mcpTemplateCatalog from "./mcpAppTemplates";
import type { McpProbeResult } from "./managedMcpProbe";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;

beforeEach(async () => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 29).toString("base64");
});

afterEach(async () => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});

async function seed() {
  const makeUser = async (label: string) => (await getDb().insert(users).values({
    email: `mcp-apps-${label}-${randomUUID()}@slock.test`,
    name: `mcp-apps-${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning())[0];
  const owner = await makeUser("owner");
  const member = await makeUser("member");
  const server = await createServer("MCP Apps", `mcp-apps-${randomUUID()}`, owner.id);
  await addMember(server.id, member.id, "member");
  return { owner, member, server };
}

const ENDPOINT = "https://apps.example.test/mcp";
const probeAs = (result: Partial<McpProbeResult>, toolCatalog: Array<{ name: string; inputSchema: { type: "object" } }> | null = null) =>
  async (endpointUrl: string) => ({ result: { endpointUrl, latencyMs: 42, ...result } as McpProbeResult, toolCatalog });
const appRows = async (serverId: string) => getDb().select().from(managedMcpServers).where(eq(managedMcpServers.serverId, serverId));

/* #587 site 9: the details page's automatic check, deduplicated per App on the server. */
async function seedCheckedApp(lastCheckedAt: Date | null) {
  const f = await seed();
  const view = await createMcpApp({ serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey: "linear" }, profile: { name: `Linear ${randomUUID().slice(0, 4)}` } });
  await getDb().update(managedMcpServers).set({ lastCheckedAt, lastCheckError: null }).where(eq(managedMcpServers.id, view.id));
  return { ...f, appId: view.id };
}

/** A check that stands in for the server: counts its calls, writes what a real one writes, can be held open. */
function fakeCheck(outcome: { error?: string } = {}) {
  let calls = 0;
  let open: (() => void) | null = null;
  let held: Promise<void> | null = null;
  return {
    get calls() { return calls; },
    hold() { held = new Promise<void>((resolve) => { open = resolve; }); },
    release() { open?.(); },
    refresh: async (_serverId: string, appId: string) => {
      calls += 1;
      if (held) await held;
      await getDb().update(managedMcpServers).set({ lastCheckedAt: new Date(), lastCheckError: outcome.error ?? null }).where(eq(managedMcpServers.id, appId));
      if (outcome.error) throw new Error(outcome.error);
    },
  };
}

test("⭐ an automatic check within the hour answers the last result without contacting the server", async () => {
  resetMcpAppCheckClaimsForTests();
  const checkedAt = new Date(Date.now() - 10 * 60 * 1000);
  const f = await seedCheckedApp(checkedAt);
  const check = fakeCheck();
  const view = await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: check.refresh });
  assert.equal(check.calls, 0);
  assert.equal(view.server.health.checkedAt, checkedAt.toISOString());
});

test("⭐ an automatic check over an hour old, or never checked, contacts the server once", async () => {
  resetMcpAppCheckClaimsForTests();
  for (const lastCheckedAt of [new Date(Date.now() - MCP_APP_AUTO_CHECK_FRESH_MS - 1000), null]) {
    const f = await seedCheckedApp(lastCheckedAt);
    const check = fakeCheck();
    const view = await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: check.refresh });
    assert.equal(check.calls, 1);
    assert.equal(view.server.health.status, "reachable");
    // The next automatic check is within the hour now.
    await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: check.refresh });
    assert.equal(check.calls, 1);
  }
});

test("⭐ many automatic checks at once send one request, and each gets its answer; a manual check always runs", async () => {
  resetMcpAppCheckClaimsForTests();
  const f = await seedCheckedApp(null);
  const check = fakeCheck();
  check.hold();
  const fast = { refresh: check.refresh, pollMs: 10 };
  const first = refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, fast);
  await vi.waitFor(() => assert.equal(check.calls, 1));
  // While the first runs, the others wait for its answer instead of sending their own.
  const others = Promise.all([1, 2, 3].map(() => refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, fast)));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const callsWhileRunning = check.calls;
  check.release();
  assert.equal((await first).server.health.status, "reachable");
  assert.deepEqual((await others).map((view) => view.server.health.status), ["reachable", "reachable", "reachable"]);
  assert.equal(callsWhileRunning, 1);
  assert.equal(check.calls, 1);
  // Manual: within the hour, and with another check holding the claim.
  await refreshMcpApp(f.server.id, f.appId, f.owner.id, {}, { refresh: check.refresh });
  assert.equal(check.calls, 2);
  await withMcpAppCheckClaim(f.appId, { force: false }, async () => {
    await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: true }, { refresh: check.refresh });
  });
  assert.equal(check.calls, 3);
});

test("⭐ a manual check holds the claim: an automatic check meanwhile waits for its answer, without its own request", async () => {
  resetMcpAppCheckClaimsForTests();
  const f = await seedCheckedApp(null);
  const check = fakeCheck();
  check.hold();
  const manual = refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: true }, { refresh: check.refresh });
  await vi.waitFor(() => assert.equal(check.calls, 1));
  const auto = refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: check.refresh, pollMs: 10 });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const callsWhileRunning = check.calls;
  check.release();
  await manual;
  assert.equal((await auto).server.health.status, "reachable");
  assert.equal(callsWhileRunning, 1);
});

test("a manual check for an App of another Raft server takes no claim", async () => {
  resetMcpAppCheckClaimsForTests();
  const f = await seedCheckedApp(null);
  const other = await seed();
  const check = fakeCheck();
  await assert.rejects(refreshMcpApp(other.server.id, f.appId, other.owner.id, { force: true }, { refresh: check.refresh }), { code: "managed_mcp_server_not_found" });
  assert.equal(check.calls, 0);
  const claims = { claim: vi.fn(async () => true), take: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
  await assert.rejects(refreshMcpApp(other.server.id, f.appId, other.owner.id, { force: true }, { refresh: check.refresh, claims }), { code: "managed_mcp_server_not_found" });
  assert.equal(claims.take.mock.calls.length, 0);
});

test("an automatic check waits a bounded time when the running check never answers", async () => {
  resetMcpAppCheckClaimsForTests();
  const f = await seedCheckedApp(null);
  const check = fakeCheck();
  const started = Date.now();
  await withMcpAppCheckClaim(f.appId, { force: false }, async () => {
    const view = await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: check.refresh, waitMs: 100, pollMs: 10 });
    assert.equal(view.server.health.status, "unknown", "the last result");
  });
  assert.equal(check.calls, 0);
  assert.ok(Date.now() - started < 5_000);
});

test("⭐ a failed automatic check is the App's status, not an error; a failed manual check still fails", async () => {
  resetMcpAppCheckClaimsForTests();
  const f = await seedCheckedApp(null);
  const failing = fakeCheck({ error: "connect ECONNREFUSED" });
  const view = await refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: false }, { refresh: failing.refresh });
  assert.equal(view.server.health.status, "unreachable");
  assert.equal(view.server.health.error, "connect ECONNREFUSED");
  await assert.rejects(refreshMcpApp(f.server.id, f.appId, f.owner.id, { force: true }, { refresh: failing.refresh }), /ECONNREFUSED/);
  // The claim was given back after each failure.
  assert.deepEqual(await withMcpAppCheckClaim(f.appId, { force: false }, async () => undefined), { ran: true });
});

test("⭐ a recommended App takes its endpoint and sign-in from Raft, and the request cannot override them", async () => {
  const f = await seed();
  const create = (source: Record<string, unknown>, extra: Record<string, unknown> = {}) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: source as never, profile: { name: `Notion ${randomUUID().slice(0, 4)}` }, ...extra,
  });
  await assert.rejects(create({ kind: "template", templateKey: "notion", endpointUrl: "https://evil.example.test/mcp" }), { code: "managed_mcp_template_field_locked" });
  await assert.rejects(create({ kind: "template", templateKey: "notion" }, { authKind: "headers" }), { code: "managed_mcp_template_field_locked" });
  await assert.rejects(create({ kind: "template", templateKey: "no-such-app" }), { code: "managed_mcp_template_not_found" });
  assert.equal((await appRows(f.server.id)).length, 0);

  const view = await create({ kind: "template", templateKey: "notion" });
  assert.equal(view.server.endpointUrl, "https://mcp.notion.com/mcp");
  assert.equal(view.server.authKind, "oauth");
  assert.deepEqual(view.source, { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" });
  assert.deepEqual(view.connections, [], "an App starts with no Connection");
  const [row] = await appRows(f.server.id);
  assert.equal(row.provider, "notion", "older binaries still recognise it");

  await assert.rejects(
    updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { endpointUrl: "https://evil.example.test/mcp" } }),
    { code: "managed_mcp_template_field_locked" },
  );
});

test("⭐ a URL App is probed server-side: unreachable writes nothing, auth-less stores its catalogue", async () => {
  const f = await seed();
  const create = (probe: ReturnType<typeof probeAs>, extra: Record<string, unknown> = {}) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Docs" }, ...extra,
  }, { probe });
  await assert.rejects(create(probeAs({ outcome: "unreachable", latencyMs: null, error: { code: "managed_mcp_unreachable", message: "down" } })), { code: "managed_mcp_unreachable" });
  await assert.rejects(create(probeAs({ outcome: "unreachable", latencyMs: null, error: { code: "managed_mcp_endpoint_blocked", message: "blocked" } })), { code: "managed_mcp_endpoint_blocked" });
  await assert.rejects(create(probeAs({ outcome: "oauth" }), { authKind: "none" }), { code: "managed_mcp_auth_invalid" },
    "an auth-less App must complete its handshake");
  assert.equal((await appRows(f.server.id)).length, 0, "⭐ nothing written for a failed handshake");

  const view = await create(probeAs(
    { outcome: "ready", serverInfo: { protocolVersion: "2025-06-18", name: "Stub" }, tools: { count: 1, names: ["search"], items: [{ name: "search" }] } },
    [{ name: "search", inputSchema: { type: "object" } }],
  ), { profile: { name: "Docs", category: "Developer Tools", whenToUse: "Look things up in the docs" } });
  assert.equal(view.server.authKind, "none");
  assert.deepEqual(view.server.tools, [{ name: "search" }]);
  assert.deepEqual(view.server.serverInfo, { protocolVersion: "2025-06-18", name: "Stub" });
  assert.equal(view.profile.category, "Developer Tools");
  assert.deepEqual(view.source, { kind: "url", templateKey: null, maintainedByRaft: false, publisherName: null });

  const oauth = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: "https://other.example.test/mcp" }, profile: { name: "Signed" },
  }, { probe: probeAs({ outcome: "oauth", oauth: { issuer: "https://auth.example.test", registration: "dcr", scopes: [] } }) });
  assert.equal(oauth.server.authKind, "oauth");
  assert.deepEqual(oauth.server.authProbe, { issuer: "https://auth.example.test", registration: "dcr", scopes: [] });

  const keyed = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: "https://keyed.example.test/mcp" }, profile: { name: "Keyed" },
    requiredHeaderNames: ["X-Api-Key"],
  }, { probe: probeAs({ outcome: "headers", suggestedHeaderNames: ["Authorization"] }) });
  assert.deepEqual(keyed.server.requiredHeaderNames, ["X-Api-Key"]);
});

test("⭐ a server that offers OAuth but listed its tools without a token may be added either way; the save-time probe decides", async () => {
  const f = await seed();
  const create = (name: string, probe: ReturnType<typeof probeAs>, authKind?: "none" | "oauth") => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name }, ...(authKind ? { authKind } : {}),
  }, { probe });
  const catalog = [{ name: "search", inputSchema: { type: "object" as const } }];
  const both = () => probeAs(
    { outcome: "oauth", oauth: { issuer: "https://accounts.example.test", registration: "manual_required", scopes: [] }, tools: { count: 1, names: ["search"], items: [{ name: "search" }] } },
    catalog,
  );
  const anonymous = await create("Anonymous", both(), "none");
  assert.equal(anonymous.server.authKind, "none", "the user chose to use it without signing in");
  assert.deepEqual(anonymous.server.tools, [{ name: "search" }]);
  const signedIn = await create("Signed", both());
  assert.equal(signedIn.server.authKind, "oauth", "sign-in is the default");

  // The page's choice is checked against the probe the save makes, not the page's own.
  await assert.rejects(create("Stale OAuth", probeAs({ outcome: "ready" }, catalog), "oauth"), { code: "managed_mcp_auth_invalid" },
    "OAuth chosen on the page, but the server no longer offers it");
  await assert.rejects(create("Stale anonymous", probeAs({ outcome: "oauth", oauth: { issuer: "https://accounts.example.test", registration: "dcr", scopes: [] } }), "none"),
    { code: "managed_mcp_auth_invalid" }, "no sign-in chosen on the page, but the server now refuses tokenless tool listing");
  assert.deepEqual((await appRows(f.server.id)).map((row) => row.name).sort(), ["Anonymous", "Signed"], "nothing saved for a stale choice");
});

test("⭐ PATCH refuses sections an MCP App does not have, by name", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Docs" },
  }, { probe: probeAs({ outcome: "ready" }, [{ name: "search", inputSchema: { type: "object" } }]) });
  for (const patch of [{ returnUrl: "https://x.example.test" }, { allowedScopes: ["a"] }, { profile: { logoUrl: "https://x.example.test/l.png" } }]) {
    await assert.rejects(
      updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch }),
      { code: "managed_mcp_app_section_not_supported" },
    );
  }
  const renamed = await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { profile: { name: "Docs 2" }, enabled: false } });
  assert.equal(renamed.profile.name, "Docs 2");
  assert.equal(renamed.server.enabled, false);
});

test("⭐ an MCP App's name is one line of visible text; a stored name kept as it is still saves", async () => {
  const f = await seed();
  const probe = probeAs({ outcome: "ready" }, [{ name: "search", inputSchema: { type: "object" } }]);
  // Right-to-left override, zero-width space, isolate: each makes one App's name look like another's.
  for (const name of ["Docs\u202Etxt", "Do\u200Bcs", "Docs\u2066x"]) {
    await assert.rejects(
      createMcpApp({ serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name } }, { probe }),
      { code: "managed_mcp_app_invalid", message: "profile.name must be one line, without line breaks or invisible characters" },
    );
  }
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Docs" },
  }, { probe });
  await assert.rejects(
    updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { profile: { name: "Do\u200Bcs" } } }),
    { code: "managed_mcp_app_invalid" },
  );
  // A name stored before the rule: saving it unchanged is not refused.
  await getDb().update(managedMcpServers).set({ name: "Old\u200Bname" }).where(eq(managedMcpServers.id, view.id));
  const kept = await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { profile: { name: "Old\u200Bname" }, enabled: false } });
  assert.equal(kept.profile.name, "Old\u200Bname");
});

test("⭐ an MCP App's name is at most 80 characters, as every App's; a longer stored name kept as it is still saves", async () => {
  const f = await seed();
  const probe = probeAs({ outcome: "ready" }, [{ name: "search", inputSchema: { type: "object" } }]);
  const source = { kind: "url" as const, endpointUrl: ENDPOINT };
  await assert.rejects(
    createMcpApp({ serverId: f.server.id, userId: f.owner.id, source, profile: { name: "x".repeat(81) } }, { probe }),
    { code: "managed_mcp_app_invalid", message: "profile.name can be at most 80 characters" },
  );
  // Counted in characters, not UTF-16 code units: 80 emoji are 160 units and save.
  const emoji = String.fromCodePoint(0x1f680);
  const view = await createMcpApp({ serverId: f.server.id, userId: f.owner.id, source, profile: { name: emoji.repeat(80) } }, { probe });
  assert.equal(view.profile.name, emoji.repeat(80));
  await assert.rejects(
    updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { profile: { name: "y".repeat(81) } } }),
    { code: "managed_mcp_app_invalid", message: "profile.name can be at most 80 characters" },
  );
  // A name stored under the old 120 limit: saving it unchanged is not refused.
  await getDb().update(managedMcpServers).set({ name: "z".repeat(120) }).where(eq(managedMcpServers.id, view.id));
  const kept = await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { profile: { name: "z".repeat(120) }, enabled: false } });
  assert.equal(kept.profile.name, "z".repeat(120));
});

test("⭐ moving a URL App to another origin clears every Connection's secrets; same origin keeps API keys", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Keyed" }, requiredHeaderNames: ["X-Api-Key"],
  }, { probe: probeAs({ outcome: "headers" }) });
  await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: view.id, isServerDefault: true, name: "Team", authKind: "headers", authStatus: "ready",
    encryptedHeaders: encryptManagedMcpHeaders({ "X-Api-Key": "fixture-key" }), headerNames: ["X-Api-Key"],
  });
  const connection = async () => (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, view.id)))[0];
  const before = (await appRows(f.server.id))[0];

  await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { endpointUrl: "https://apps.example.test/v2/mcp" } });
  assert.ok((await connection()).encryptedHeaders !== null, "same origin: the key stays");
  assert.equal((await connection()).authStatus, "ready");

  await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { endpointUrl: "https://elsewhere.example.test/mcp" } });
  const moved = await connection();
  assert.ok(moved.encryptedHeaders === null, "⭐ a key is never sent to a host it was not entered for");
  assert.equal(moved.authStatus, "needs_auth");
  assert.deepEqual(moved.headerNames, ["X-Api-Key"], "the names stay, so the UI can ask for the values again");
  const after = (await appRows(f.server.id))[0];
  assert.equal(after.configVersion, before.configVersion + 2);
  assert.deepEqual(after.toolCatalog, []);
});

test("the App list says which MCP Apps are maintained by Raft and who publishes them, including rows older than MCP Apps", async () => {
  const f = await seed();
  await createMcpApp({ serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey: "linear" }, profile: { name: "Linear" } });
  await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Keyed" }, requiredHeaderNames: ["X-Api-Key"],
  }, { probe: probeAs({ outcome: "headers" }) });
  // A hand-added Notion row from before MCP Apps: no source_kind, provider names the template.
  await getDb().insert(managedMcpServers).values({
    serverId: f.server.id, name: "Old Notion", provider: "notion", endpointUrl: "https://mcp.notion.com/mcp", authMode: "oauth", createdByUserId: f.owner.id,
  });
  // A retired template still names its publisher; an unknown key or a template without one names none.
  await getDb().update(mcpAppTemplates).set({ status: "retired" }).where(eq(mcpAppTemplates.key, "notion"));
  await getDb().insert(managedMcpServers).values({
    serverId: f.server.id, name: "Gone", provider: "custom", sourceKind: "template", templateKey: "no-such-template",
    endpointUrl: "https://gone.example.test/mcp", authMode: "oauth", createdByUserId: f.owner.id,
  });
  const sources = Object.fromEntries((await listMcpApps(f.server.id, f.owner.id)).map((app) => [app.name, app.source]));
  assert.deepEqual(sources, {
    Gone: { kind: "template", templateKey: "no-such-template", maintainedByRaft: true, publisherName: null },
    Keyed: { kind: "url", templateKey: null, maintainedByRaft: false, publisherName: null },
    Linear: { kind: "template", templateKey: "linear", maintainedByRaft: true, publisherName: "Linear" },
    "Old Notion": { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" },
  });
  await getDb().update(mcpAppTemplates).set({ publisherName: null }).where(eq(mcpAppTemplates.key, "linear"));
  const hosts = Object.fromEntries((await listMcpApps(f.server.id, f.owner.id)).map((app) => [app.name, app.endpointHost]));
  assert.deepEqual(hosts, { Gone: "gone.example.test", Keyed: new URL(ENDPOINT).hostname, Linear: "mcp.linear.app", "Old Notion": "mcp.notion.com" });
  // Only the host: never the path, query or credentials; nothing for an address the App view would not show.
  await getDb().insert(managedMcpServers).values([
    { serverId: f.server.id, name: "Creds", provider: "custom", sourceKind: "url", endpointUrl: "https://user:secret@creds.example.test:8443/mcp?token=abc", authMode: "none", createdByUserId: f.owner.id },
    { serverId: f.server.id, name: "Legacy", provider: "custom", sourceKind: "url", endpointUrl: "not a url", authMode: "none", createdByUserId: f.owner.id },
  ]);
  const listedHosts = Object.fromEntries((await listMcpApps(f.server.id, f.member.id)).map((app) => [app.name, app.endpointHost]));
  assert.equal(listedHosts.Creds, "creds.example.test");
  assert.equal(listedHosts.Legacy, null);
  const linear = (await listMcpApps(f.server.id, f.owner.id)).find((app) => app.name === "Linear");
  assert.equal(linear?.source.publisherName, null);
  const [row] = await getDb().select({ id: managedMcpServers.id }).from(managedMcpServers).where(eq(managedMcpServers.name, "Old Notion"));
  assert.equal((await getMcpAppView(f.server.id, row!.id, f.member.id)).source.publisherName, "Notion", "the detail view resolves it the same way");
});

test("the App list shows the default Connection's status only to people who manage integrations", async () => {
  const f = await seed();
  const create = (name: string, endpointUrl: string) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl }, profile: { name }, requiredHeaderNames: ["X-Api-Key"],
  }, { probe: probeAs({ outcome: "headers" }) });
  const withDefault = await create("With default", ENDPOINT);
  const noDefault = await create("No default", "https://other.example.test/mcp");
  await create("No Connection", "https://third.example.test/mcp");
  const connection = (mcpServerId: string, isServerDefault: boolean, authStatus: "ready" | "needs_auth") => ({
    serverId: f.server.id, mcpServerId, isServerDefault, name: `C ${randomUUID().slice(0, 4)}`, authKind: "headers" as const, authStatus, headerNames: ["X-Api-Key"],
  });
  await getDb().insert(managedMcpCredentials).values([
    connection(withDefault.id, true, "needs_auth"),
    connection(withDefault.id, false, "ready"),
    connection(noDefault.id, false, "ready"),
  ]);
  const statuses = async (viewer: string | null) => Object.fromEntries((await listMcpApps(f.server.id, viewer))
    .map((app) => [app.name, [app.status.connectionCount, app.status.defaultConnectionStatus]]));
  assert.deepEqual(await statuses(f.owner.id), { "No Connection": [0, null], "No default": [1, null], "With default": [2, "needs_auth"] });
  assert.deepEqual(await statuses(f.member.id), { "No Connection": [0, null], "No default": [1, null], "With default": [2, null] }, "a member sees no status");
  assert.deepEqual(await statuses(null), { "No Connection": [0, null], "No default": [1, null], "With default": [2, null] }, "no viewer sees no status");
  const connectionIds = (await getDb().select({ id: managedMcpCredentials.id }).from(managedMcpCredentials)).map((row) => row.id);
  const listed = JSON.stringify(await listMcpApps(f.server.id, f.owner.id));
  assert.equal(connectionIds.some((id) => listed.includes(id)), false, "the list never carries Connection ids");
});

test("the App view passes on each tool's boolean hints and omits annotations a tool did not declare", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Docs" },
  }, { probe: probeAs({ outcome: "ready" }, [{ name: "search", inputSchema: { type: "object" } }]) });
  await getDb().update(managedMcpServers).set({ toolCatalog: [
    { name: "search", title: "Search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: "delete", inputSchema: { type: "object" }, annotations: { destructiveHint: true, idempotentHint: true, title: "Delete" } as never },
    { name: "empty", inputSchema: { type: "object" }, annotations: {} },
    { name: "plain", inputSchema: { type: "object" } },
  ] }).where(eq(managedMcpServers.id, view.id));
  assert.deepEqual((await getMcpAppView(f.server.id, view.id, f.member.id)).server.tools, [
    { name: "search", title: "Search", annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: "delete", annotations: { destructiveHint: true, idempotentHint: true } },
    { name: "empty" },
    { name: "plain" },
  ]);
});

test("the App view shows Connections only to people who manage integrations", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Keyed" }, requiredHeaderNames: ["X-Api-Key"],
  }, { probe: probeAs({ outcome: "headers" }) });
  await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: view.id, isServerDefault: true, name: "Team", authKind: "headers", authStatus: "ready",
    encryptedHeaders: encryptManagedMcpHeaders({ "X-Api-Key": "fixture-key" }), headerNames: ["X-Api-Key"],
  });
  const asOwner = await getMcpAppView(f.server.id, view.id, f.owner.id);
  const asMember = await getMcpAppView(f.server.id, view.id, f.member.id);
  assert.equal(asOwner.connections.length, 1);
  assert.equal(asOwner.viewer.canManage, true);
  assert.deepEqual(asMember.connections, []);
  assert.ok(asMember.defaultConnectionId === null);
  assert.equal(JSON.stringify(asMember).includes(asOwner.connections[0].id), false);
  assert.equal(JSON.stringify(asOwner).includes("fixture-key"), false);
});

test("⭐ recommended Apps are server data: validated, and the legacy recommendations come from them", async () => {
  const keys = (await listMcpAppTemplates()).map((template) => template.key);
  assert.deepEqual(keys, [
    "notion", "linear", "atlassian", "figma", "gmail", "drive", "calendar", "sentry", "airtable",
    "monday", "asana", "hubspot", "stripe", "supabase", "sheets", "docs", "slides", "workiq", "canva",
    "perplexity",
  ]);
  const valid = { key: "x", name: "X", description: "d", homepageUrl: "https://x.example.test", logoUrl: null, category: "Other", endpointUrl: "https://x.example.test/mcp", authKind: "oauth" };
  assert.throws(() => parseMcpAppTemplates({ templates: [{ ...valid, endpointUrl: "http://x.example.test/mcp" }] }), "https only");
  assert.throws(() => parseMcpAppTemplates({ templates: [valid, valid] }), "unique keys");
  assert.throws(() => parseMcpAppTemplates({ templates: [{ ...valid, category: "Gadgets" }] }), "known categories");
  assert.throws(() => parseMcpAppTemplates({ templates: [{ ...valid, surprise: true }] }), "no unknown fields");
  const setupOf = (scopes: string[]) => parseMcpAppTemplates({ templates: [{ ...valid, oauthClientSetup: { consoleUrl: "https://x.example.test/apps", scopes } }] })[0]!.oauthClientSetup;
  const full = [...Array.from({ length: 7 }, (_, i) => String(i).repeat(500)), "z".repeat(493)];
  assert.equal(full.join(" ").length, 4000);
  assert.deepEqual(setupOf(full), { consoleUrl: "https://x.example.test/apps", scopes: full }, "scopes that fill the Connection's scope exactly are kept");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    assert.equal(setupOf([...full.slice(0, 7), "z".repeat(494)]), null, "one more character could not be submitted: no guidance, template kept");
    assert.equal(setupOf([...full.slice(0, 7), `${"z".repeat(492)}🌱`]), null, "the Connection counts 🌱 as two units: 4001 could not be submitted");
  } finally {
    logged.mockRestore();
  }
  const f = await seed();
  const legacy = await listManagedMcpServerCatalog(f.server.id);
  // The legacy provider union supports only Notion and Linear, even as App templates expand.
  assert.deepEqual(legacy.recommendations.map((item) => [item.id, item.endpointUrl]), [
    ["notion", "https://mcp.notion.com/mcp"],
    ["linear", "https://mcp.linear.app/mcp"],
  ]);
});

test("invalid setup guidance is logged once per value, remembering at most 256 values", () => {
  __resetMcpAppTemplatesForTests();
  const valid = { key: "x", name: "X", description: "d", homepageUrl: "https://x.example.test", logoUrl: null, category: "Other", endpointUrl: "https://x.example.test/mcp", authKind: "oauth" };
  const read = (i: number) => parseMcpAppTemplates({ templates: [{ ...valid, oauthClientSetup: { consoleUrl: `http://invalid-${i}.example.test/` } }] });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const warnings = () => logged.mock.calls.filter(([message]) => String(message).includes("oauthClientSetup")).length;
  try {
    for (let i = 0; i < 256; i++) read(i);
    read(0);
    assert.equal(warnings(), 256, "a value already seen is not logged again");
    read(256);
    read(0);
    assert.equal(warnings(), 258, "the 257th value starts the memory over, so the first is logged again");
  } finally {
    logged.mockRestore();
    __resetMcpAppTemplatesForTests();
  }
});

test("a template's client setup guidance reaches its Apps' view; an invalid one reads as none and hides nothing", async () => {
  const f = await seed();
  const create = (templateKey: string) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey }, profile: { name: `${templateKey} ${randomUUID().slice(0, 4)}` },
  });
  const linear = await create("linear");
  const docs = await create("docs");
  const url = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "By URL" },
  }, { probe: probeAs({ outcome: "oauth", oauth: { issuer: "https://accounts.example.test", registration: "manual_required", scopes: [] } }) });
  assert.equal(url.server.authKind, "oauth");
  assert.equal((await getMcpAppView(f.server.id, linear.id, f.owner.id)).server.oauthClientSetup, null, "no guidance until an admin sets it");

  const setup = { consoleUrl: "https://linear.example.test/settings/api/applications/new", docsUrl: "https://linear.example.test/developers/oauth", scopes: ["default"], tokenEndpointAuthMethod: "client_secret_post" as const, note: "Choose the MCP app type." };
  await getDb().update(mcpAppTemplates).set({ oauthClientSetup: setup }).where(sql`${mcpAppTemplates.key} IN ('linear', 'docs')`);
  assert.deepEqual((await getMcpAppView(f.server.id, linear.id, f.owner.id)).server.oauthClientSetup, setup);
  assert.equal((await getMcpAppView(f.server.id, docs.id, f.owner.id)).server.oauthClientSetup, null, "Google keeps its own steps in code");
  assert.equal((await getMcpAppView(f.server.id, url.id, f.owner.id)).server.oauthClientSetup, null, "an App added by URL has no template");

  const invalid = { consoleUrl: "http://fixture-private.example.test/console", note: "fixture-private-note" };
  await getDb().update(mcpAppTemplates).set({ oauthClientSetup: invalid as never }).where(eq(mcpAppTemplates.key, "linear"));
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    assert.ok((await listMcpAppTemplates()).some((template) => template.key === "linear" && template.oauthClientSetup === null), "the template stays offered");
    const view = await getMcpAppView(f.server.id, linear.id, f.owner.id);
    assert.deepEqual([view.server.oauthClientSetup, view.server.oauthClientMode], [null, "either"], "its sign-in settings still read");
    const messages = logged.mock.calls.flat().map((part) => typeof part === "string" ? part : JSON.stringify(part)).join(" ");
    assert.match(messages, /oauthClientSetup/u);
    assert.equal(messages.includes("fixture-private"), false, "the logged reason names fields, never values");
    assert.equal(logged.mock.calls.filter(([message]) => String(message).includes("oauthClientSetup")).length, 1, "the same invalid value is logged once across reads");
  } finally {
    logged.mockRestore();
  }
});

test("mcp-06: a recommended App's setup note reaches its Apps' view, never Google's or a URL App's", async () => {
  const f = await seed();
  const create = (templateKey: string) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey }, profile: { name: `${templateKey} ${randomUUID().slice(0, 4)}` },
  });
  const monday = await create("monday");
  const notion = await create("notion");
  const docs = await create("docs");
  const url = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "By URL" },
  }, { probe: probeAs({ outcome: "oauth", oauth: { issuer: "https://accounts.example.test", registration: "manual_required", scopes: [] } }) });
  assert.equal((await getMcpAppView(f.server.id, monday.id, f.owner.id)).server.setupNote, "Workspace administrators may need to allow the callback URL.");
  assert.equal((await getMcpAppView(f.server.id, notion.id, f.owner.id)).server.setupNote, null, "a template with nothing to know");
  await getDb().update(mcpAppTemplates).set({ setupNote: "fixture note" }).where(eq(mcpAppTemplates.key, "docs"));
  assert.equal((await getMcpAppView(f.server.id, docs.id, f.owner.id)).server.setupNote, null, "Google keeps its own steps in code");
  assert.equal((await getMcpAppView(f.server.id, url.id, f.owner.id)).server.setupNote, null, "an App added by URL has no template");
});

test("mcp-06: every recommended App's description says what agents can do; setup notes are kept apart", async () => {
  const templates = (await getDb().select({ key: mcpAppTemplates.key, description: mcpAppTemplates.description, setupNote: mcpAppTemplates.setupNote }).from(mcpAppTemplates));
  assert.equal(templates.length, 20);
  for (const { key, description } of templates) {
    assert.match(description, /^Let agents \S.*\.$/u, `${key}: a sentence of what agents can do`);
    assert.doesNotMatch(description, /[.!?]\s/u, `${key}: one sentence`);
    assert.doesNotMatch(description, /OAuth|Requires|Register|Developer Preview|callback|not yet supported/iu, `${key}: no setup notes`);
  }
  assert.deepEqual(
    templates.filter(({ setupNote }) => setupNote !== null).map(({ key }) => key).sort(),
    ["asana", "canva", "figma", "hubspot", "monday", "stripe", "supabase", "workiq"],
  );
});

test("mcp-06: the description rewrite leaves an administrator's description alone and bumps the revision it changes", async () => {
  const steps = migrationSql("_mcp_app_templates_setup_note")
    .split("--> statement-breakpoint")
    .map((step) => step.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
  assertBoundedLockTimeout(steps[0], "the catalog update's lock wait");
  const rewrite = steps.find((step) => step.startsWith('UPDATE "mcp_app_templates"'))!;
  assert.ok(rewrite, "the catalog rewrite");
  // Back to the seeded state: the old descriptions, no notes.
  await getDb().execute(sql`UPDATE mcp_app_templates SET setup_note = NULL`);
  await getDb().update(mcpAppTemplates).set({ description: "Tasks and projects. Register an OAuth client before connecting." }).where(eq(mcpAppTemplates.key, "asana"));
  await getDb().update(mcpAppTemplates).set({ description: "Boards for our team.", revision: 4 }).where(eq(mcpAppTemplates.key, "monday"));
  const [notionBefore] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "notion"));
  const [asanaBefore] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "asana"));
  await getDb().execute(sql.raw(rewrite));
  const [asana] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "asana"));
  assert.deepEqual([asana!.description, asana!.setupNote, asana!.revision], ["Let agents find, create, and update Asana tasks and projects.", "Register an OAuth client before connecting.", asanaBefore!.revision + 1]);
  const [monday] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "monday"));
  assert.deepEqual([monday!.description, monday!.setupNote, monday!.revision], ["Boards for our team.", "Workspace administrators may need to allow the callback URL.", 5], "an admin's description stays; the note is added");
  const [notion] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "notion"));
  assert.deepEqual(notion, notionBefore, "a row already rewritten, with no note to add, is not touched");
});

test("mcp-06: an App made from a template gets the new description only while it still has the template's seeded text", async () => {
  const f = await seed();
  const make = async (templateKey: string, description: string) => {
    const view = await createMcpApp({ serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey }, profile: { name: `${templateKey} ${randomUUID().slice(0, 4)}`, description } });
    return view.id;
  };
  const copied = await make("gmail", "Email access. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.");
  const edited = await make("asana", "Our team's tasks.");
  const otherTemplatesText = await make("notion", "Email access. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.");
  const steps = migrationSql("_mcp_app_templates_setup_note").split("--> statement-breakpoint").map((step) => step.trim()).filter(Boolean);
  const appRewrite = steps.at(-1)!.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  assert.match(appRewrite, /^UPDATE "managed_mcp_servers"/u);
  await getDb().execute(sql.raw(appRewrite));
  const description = async (id: string) => (await getDb().select({ description: managedMcpServers.description }).from(managedMcpServers).where(eq(managedMcpServers.id, id)))[0]!.description;
  assert.equal(await description(copied), "Let agents read email, draft replies, and tidy your inbox.");
  assert.equal(await description(edited), "Our team's tasks.", "a description someone wrote stays");
  assert.equal(await description(otherTemplatesText), "Email access. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.", "only its own template's text");
});

test("before the setup column is migrated the catalog and its stored OAuth client mode still read; other read failures stay unavailable", async () => {
  await getDb().update(mcpAppTemplates).set({ oauthClientMode: "automatic" }).where(eq(mcpAppTemplates.key, "linear"));
  await getDb().execute(sql`ALTER TABLE mcp_app_templates DROP COLUMN oauth_client_setup`);
  assert.ok((await listMcpAppTemplates()).some((template) => template.key === "linear" && template.oauthClientSetup === null), "the template stays listed");
  assert.deepEqual(await findMcpAppTemplateRow("linear"), { key: "linear", logoUrl: (await findMcpAppTemplate("linear"))!.logoUrl, oauthClientMode: "automatic", oauthClientSetup: null, setupNote: null });

  // Nor before the setup note's: both columns may be missing at once.
  await getDb().execute(sql`ALTER TABLE mcp_app_templates DROP COLUMN setup_note`);
  assert.ok((await listMcpAppTemplates()).some((template) => template.key === "monday" && template.setupNote === null), "a template with a note stays listed");
  assert.deepEqual(await findMcpAppTemplateRow("linear"), { key: "linear", logoUrl: (await findMcpAppTemplate("linear"))!.logoUrl, oauthClientMode: "automatic", oauthClientSetup: null, setupNote: null });

  await getDb().execute(sql`ALTER TABLE mcp_app_templates DROP COLUMN publisher_name`);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    assert.equal(await findMcpAppTemplateRow("linear"), "unavailable", "any other missing column is still an unreadable catalog");
  } finally {
    logged.mockRestore();
  }
});

test("the catalog hides unusable endpoints without losing existing App metadata or query compatibility", async () => {
  const f = await seed();
  const existing = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id,
    source: { kind: "template", templateKey: "notion" }, profile: { name: "Existing" },
  });
  const badEndpoint = "https://fixture-user:fixture-password@mcp.example.test/mcp";
  const badFragment = "https://mcp.example.test/mcp#fixture-fragment";
  const logo = "https://assets.example.test/logo.png";
  await getDb().update(mcpAppTemplates).set({
    endpointUrl: badEndpoint, logoUrl: logo, oauthClientMode: "registered",
  }).where(eq(mcpAppTemplates.key, "notion"));
  await getDb().update(mcpAppTemplates).set({ endpointUrl: badFragment }).where(eq(mcpAppTemplates.key, "atlassian"));
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const catalog = await listMcpAppTemplates();
    assert.equal(catalog.some((template) => template.key === "notion"), false);
    assert.equal(catalog.some((template) => template.key === "atlassian"), false);
    assert.equal(catalog.some((template) => template.key === "linear"), true, "one bad row does not hide the catalog");
    await listMcpAppTemplates();
    assert.equal(logged.mock.calls.filter(([message]) => String(message).includes("notion")).length, 1, "the same invalid row is not logged on every request");
    assert.equal(await findActiveMcpAppTemplate("notion"), null);
    const before = await appRows(f.server.id);
    await assert.rejects(createMcpApp({
      serverId: f.server.id, userId: f.owner.id,
      source: { kind: "template", templateKey: "notion" }, profile: { name: "Not created" },
    }), { code: "managed_mcp_template_not_found" });
    assert.equal((await appRows(f.server.id)).length, before.length, "refusal leaves no new App");
    assert.equal((await getMcpAppView(f.server.id, existing.id, f.owner.id)).server.oauthClientMode, "registered");
    assert.equal((await clearMcpAppLogo({ serverId: f.server.id, appId: existing.id, userId: f.owner.id })).profile.logoUrl, logo);
    const messages = logged.mock.calls.flat().map(String).join(" ");
    assert.match(messages, /notion/u);
    assert.equal(messages.includes(badEndpoint), false, "logs do not contain the endpoint");
    assert.equal(messages.includes(badFragment), false, "logs do not contain fragments");

    const bundledBase = { name: "Fixture", description: "Test", homepageUrl: "https://example.test", logoUrl: null, category: "Other", authKind: "oauth" };
    const bundled = parseMcpAppTemplates({ templates: [
      { ...bundledBase, key: "safe", endpointUrl: "https://mcp.example.test/mcp?region=example" },
      { ...bundledBase, key: "user", endpointUrl: "https://fixture-user@mcp.example.test/mcp" },
      { ...bundledBase, key: "password", endpointUrl: "https://:fixture-password@mcp.example.test/mcp" },
      { ...bundledBase, key: "fragment", endpointUrl: badFragment },
    ] });
    assert.deepEqual(bundled.map((template) => template.key), ["safe"], "the bundled fallback keeps queries and skips invalid endpoints");

    const endpointWithQuery = "https://mcp.example.test/mcp?region=example";
    await getDb().update(mcpAppTemplates).set({ endpointUrl: endpointWithQuery }).where(eq(mcpAppTemplates.key, "notion"));
    assert.equal((await findActiveMcpAppTemplate("notion"))?.endpointUrl, endpointWithQuery);
    await getDb().update(mcpAppTemplates).set({ endpointUrl: badEndpoint }).where(eq(mcpAppTemplates.key, "notion"));
    await listMcpAppTemplates();
    assert.equal(logged.mock.calls.filter(([message]) => String(message).includes("notion")).length, 2, "a new invalid state after a fix is reported again");
    await getDb().update(mcpAppTemplates).set({ endpointUrl: endpointWithQuery }).where(eq(mcpAppTemplates.key, "notion"));
    const created = await createMcpApp({
      serverId: f.server.id, userId: f.owner.id,
      source: { kind: "template", templateKey: "notion" }, profile: { name: "Query template" },
    });
    const [stored] = await getDb().select({ endpointUrl: managedMcpServers.endpointUrl })
      .from(managedMcpServers).where(eq(managedMcpServers.id, created.id));
    assert.equal(stored.endpointUrl, endpointWithQuery, "a non-secret provider query remains in the connection target");
    assert.equal(created.server.endpointUrl, "https://mcp.example.test/mcp", "the App view still hides the query");
  } finally {
    logged.mockRestore();
  }
});

test("an unavailable catalog uses a filtered bundled fallback without exposing invalid addresses", async () => {
  const directory = mkdtempSync(join(tmpdir(), "raft-mcp-fallback-"));
  const previous = process.env.MCP_APP_TEMPLATES_PATH;
  const base = { name: "Fixture", description: "Test", homepageUrl: "https://example.test", logoUrl: null, category: "Other", authKind: "oauth" };
  const badEndpoint = "https://fixture-user@mcp.example.test/mcp";
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const path = join(directory, "templates.json");
    writeFileSync(path, JSON.stringify({ templates: [
      { ...base, key: "safe", endpointUrl: "https://mcp.example.test/mcp?region=example" },
      { ...base, key: "bad", endpointUrl: badEndpoint },
      { ...base, key: "retired", endpointUrl: "https://mcp.example.test/mcp", status: "retired" },
    ] }));
    process.env.MCP_APP_TEMPLATES_PATH = path;
    __resetMcpAppTemplatesForTests();
    await getDb().execute(sql.raw("DROP TABLE mcp_app_templates CASCADE"));
    assert.deepEqual((await listMcpAppTemplates()).map((template) => template.key), ["safe"]);
    assert.equal(await findActiveMcpAppTemplate("bad"), null);
    assert.equal(await findMcpAppTemplateRow("safe"), "unavailable", "client mode must not fall back to a bundled default");
    const messages = logged.mock.calls.flat().map(String).join(" ");
    assert.match(messages, /bad/u);
    assert.equal(messages.includes(badEndpoint), false);
  } finally {
    if (previous === undefined) delete process.env.MCP_APP_TEMPLATES_PATH;
    else process.env.MCP_APP_TEMPLATES_PATH = previous;
    __resetMcpAppTemplatesForTests();
    logged.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy App views hide URL credentials and preserve the stored endpoint on profile edits", async () => {
  const f = await seed();
  const created = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id,
    source: { kind: "template", templateKey: "linear" }, profile: { name: "Existing" },
  });
  const legacyEndpoint = "https://fixture-user:fixture-password@mcp.example.test/mcp?region=example#fixture-fragment";
  await getDb().update(managedMcpServers).set({ endpointUrl: legacyEndpoint }).where(eq(managedMcpServers.id, created.id));
  assert.equal((await getMcpAppView(f.server.id, created.id, f.owner.id)).server.endpointUrl, "https://mcp.example.test/mcp");
  assert.equal((await listManagedMcpServerCatalog(f.server.id)).servers.find((app) => app.id === created.id)?.endpointUrl, "https://mcp.example.test/mcp");
  await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: created.id, patch: { profile: { description: "Updated" } } });
  const [stored] = await getDb().select({ endpointUrl: managedMcpServers.endpointUrl })
    .from(managedMcpServers).where(eq(managedMcpServers.id, created.id));
  assert.equal(stored.endpointUrl, legacyEndpoint, "profile edits do not rewrite the connection target");

  await getDb().update(managedMcpServers).set({ endpointUrl: "not a URL" }).where(eq(managedMcpServers.id, created.id));
  assert.equal((await getMcpAppView(f.server.id, created.id, f.owner.id)).server.endpointUrl, "");
  assert.equal((await listManagedMcpServerCatalog(f.server.id)).servers.find((app) => app.id === created.id)?.endpointUrl, "");
  await getDb().update(managedMcpServers).set({ endpointUrl: "data:text/plain,fixture-value" }).where(eq(managedMcpServers.id, created.id));
  assert.equal((await getMcpAppView(f.server.id, created.id, f.owner.id)).server.endpointUrl, "");
});

test("App creation rechecks a selected template before writing", async () => {
  const f = await seed();
  const template = await findActiveMcpAppTemplate("notion");
  assert.ok(template);
  const lookup = vi.spyOn(mcpTemplateCatalog, "findActiveMcpAppTemplate").mockResolvedValueOnce({
    ...template, endpointUrl: "https://fixture-user@mcp.example.test/mcp",
  });
  try {
    await assert.rejects(createMcpApp({
      serverId: f.server.id, userId: f.owner.id,
      source: { kind: "template", templateKey: "notion" }, profile: { name: "Not created" },
    }), { code: "managed_mcp_endpoint_invalid" });
    assert.equal((await appRows(f.server.id)).length, 0);
  } finally {
    lookup.mockRestore();
  }
});

test("⭐ a retired template cannot mint a new App but still resolves for an existing one", async () => {
  const f = await seed();
  const activeKeys = (await listMcpAppTemplates()).map((t) => t.key);
  // An App created while the template is still active …
  const existing = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id,
    source: { kind: "template", templateKey: "notion" }, profile: { name: "Notion" },
  });
  // … then an admin retires the template …
  await getDb().update(mcpAppTemplates).set({ status: "retired" }).where(eq(mcpAppTemplates.key, "notion"));
  // … which stops it from minting new Apps or appearing in the catalog …
  await assert.rejects(
    createMcpApp({
      serverId: f.server.id, userId: f.owner.id,
      source: { kind: "template", templateKey: "notion" }, profile: { name: "Notion 2" },
    }),
    { code: "managed_mcp_template_not_found" },
  );
  assert.equal(await findActiveMcpAppTemplate("notion"), null, "retired rows cannot mint");
  assert.deepEqual((await listMcpAppTemplates()).map((t) => t.key), activeKeys.filter((key) => key !== "notion"), "list only serves active rows");
  // … but the existing App still resolves its template (templateKey → logo/maintainedByRaft).
  assert.equal((await findMcpAppTemplate("notion"))?.key, "notion", "retired rows still resolve");
  assert.equal(existing.source.kind, "template");
  const view = await getMcpAppView(f.server.id, existing.id, f.owner.id);
  assert.equal(view.source.kind === "template" ? view.source.templateKey : null, "notion");
  // The legacy managed-provider creation path is refused the same way (not silently treated as
  // "no fixed endpoint"), while existing Apps of that provider are untouched.
  await assert.rejects(
    createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Notion 3", provider: "notion", endpointUrl: "https://mcp.notion.com/mcp", authMode: "oauth" }),
    { code: "managed_mcp_template_not_found" },
  );
});

test("⭐ an App name taken by a concurrent write is a 409, not a 500 (the unique index answers)", async () => {
  const f = await seed();
  await createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Docs", endpointUrl: ENDPOINT });
  const other = await createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Other", endpointUrl: "https://other.example.test/mcp" });
  // The original routes write without a pre-check, exactly like the loser of a race past one.
  await assert.rejects(
    createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Docs", endpointUrl: "https://third.example.test/mcp" }),
    { code: "managed_mcp_app_name_taken" },
  );
  await assert.rejects(
    updateManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, mcpServerId: other.id, name: "Docs" }),
    { code: "managed_mcp_app_name_taken" },
  );
  assert.throws(() => rethrowIfMcpAppNameTaken(new Error("boom")), /boom/, "any other error passes through");
});

test("⭐ moving an App clears the old server's sign-in probe and server info", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Signed" },
  }, { probe: probeAs({ outcome: "oauth", oauth: { issuer: "https://auth.example.test", registration: "dcr", scopes: ["read"] }, serverInfo: { protocolVersion: "2025-06-18" } }) });
  assert.ok(view.server.authProbe !== null);
  const moved = await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: view.id, patch: { endpointUrl: "https://elsewhere.example.test/mcp" } });
  assert.ok(moved.server.authProbe === null, "⭐ the old server's issuer is not shown for the new one");
  assert.ok(moved.server.serverInfo === null);
});

test("fresh migrated catalog matches the bundled fallback, including the Supabase MCP resource", async () => {
  const bundled = parseMcpAppTemplates(JSON.parse(readFileSync(new URL("../config/mcpAppTemplates.json", import.meta.url), "utf8")))
    .map(({ maintainedByRaft: _maintainedByRaft, ...template }) => template)
    .sort((a, b) => a.key.localeCompare(b.key));
  // Read real migrated rows directly: a DB-read failure must not silently test the JSON fallback against itself.
  const migrated = await getDb().select({
    key: mcpAppTemplates.key,
    name: mcpAppTemplates.name,
    description: mcpAppTemplates.description,
    homepageUrl: mcpAppTemplates.homepageUrl,
    logoUrl: mcpAppTemplates.logoUrl,
    category: mcpAppTemplates.category,
    endpointUrl: mcpAppTemplates.endpointUrl,
    authKind: mcpAppTemplates.authKind,
    oauthClientMode: mcpAppTemplates.oauthClientMode,
    publisherName: mcpAppTemplates.publisherName,
    oauthClientSetup: mcpAppTemplates.oauthClientSetup,
    setupNote: mcpAppTemplates.setupNote,
  }).from(mcpAppTemplates);
  assert.deepEqual(migrated.sort((a, b) => a.key.localeCompare(b.key)), bundled);
  // The marketing URL redirects to documentation; redirect-refusing MCP clients need this resource URL.
  assert.equal(migrated.find(({ key }) => key === "supabase")?.endpointUrl, "https://mcp.supabase.com/mcp");
});

/** A migration's SQL, found by tag suffix: numbers change on every renumber. */
function migrationSql(suffix: string): string {
  const journal = JSON.parse(readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8")) as { entries: Array<{ tag: string }> };
  const entry = journal.entries.find(({ tag }) => tag.endsWith(suffix));
  assert.ok(entry, `${suffix} is in the journal`);
  return readFileSync(new URL(`../../drizzle/${entry.tag}.sql`, import.meta.url), "utf8");
}

test("catalog expansion preserves administrator edits and retirement when replayed", async () => {
  const [edited] = await getDb().update(mcpAppTemplates).set({
    name: "Company Asana", endpointUrl: "https://custom.example.test/mcp", logoUrl: "https://custom.example.test/asana.svg", status: "retired", revision: 3,
  }).where(eq(mcpAppTemplates.key, "asana")).returning();
  assert.ok(edited);
  await getDb().delete(mcpAppTemplates).where(eq(mcpAppTemplates.key, "figma"));
  const expansion = migrationSql("_mcp_template_catalog_expansion");
  await getDb().execute(sql.raw(expansion));
  await getDb().execute(sql.raw(expansion));
  const [preserved] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "asana"));
  assert.deepEqual(preserved, edited, "no admin-owned field, id, or timestamp is overwritten");
  const all = await getDb().select().from(mcpAppTemplates);
  assert.equal(all.length, 20, "replay adds missing rows without duplicates");
  assert.equal(all.filter((row) => row.key === "figma").length, 1);
  assert.equal((await listMcpAppTemplates()).some((template) => template.key === "asana"), false, "retired rows stay hidden");
});

test("the Perplexity template migration is one bounded INSERT that leaves an administrator's row alone", async () => {
  const steps = migrationSql("_mcp_template_perplexity")
    .split("--> statement-breakpoint")
    .map((step) => step.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
  assertBoundedLockTimeout(steps[0], "the catalog insert's lock wait");
  assert.equal(steps.length, 2);
  assert.match(steps[1]!, /^INSERT INTO "mcp_app_templates"/);
  assert.match(steps[1]!, /ON CONFLICT \("key"\) DO NOTHING;$/);
  const replay = () => getDb().transaction(async (tx) => {
    for (const step of steps) await tx.execute(sql.raw(step));
  });

  const [edited] = await getDb().update(mcpAppTemplates).set({
    name: "Company Perplexity", endpointUrl: "https://custom.example.test/mcp", status: "retired", revision: 2,
  }).where(eq(mcpAppTemplates.key, "perplexity")).returning();
  assert.ok(edited, "the migrated catalog has the row");
  await replay();
  const [preserved] = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "perplexity"));
  assert.deepEqual(preserved, edited, "no admin-owned field, id, or timestamp is overwritten");

  await getDb().delete(mcpAppTemplates).where(eq(mcpAppTemplates.key, "perplexity"));
  await replay();
  await replay();
  const rows = await getDb().select().from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "perplexity"));
  assert.equal(rows.length, 1, "replay adds the missing row once");
  assert.deepEqual([rows[0]!.status, rows[0]!.endpointUrl, rows[0]!.authKind, rows[0]!.oauthClientMode], ["active", "https://api.perplexity.ai/mcp", "oauth", "either"]);
});

test("⭐ list-02: the save-time probe's suggestion is kept for App managers only and never changes the profile", async () => {
  const f = await seed();
  const suggested = { name: "acme-mcp", title: "Acme", description: "Tracks issues.", websiteUrl: "https://acme.example.test/", iconUrl: "https://acme.example.test/icon.png" };
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Ours" },
  }, { probe: probeAs({ outcome: "ready", serverInfo: { protocolVersion: "2025-11-25", name: "acme-mcp" }, suggested }, [{ name: "search", inputSchema: { type: "object" } }]) });
  assert.deepEqual(view.server.suggested, suggested);
  assert.deepEqual(view.server.serverInfo, { protocolVersion: "2025-11-25", name: "acme-mcp" }, "serverInfo keeps its old shape");
  assert.deepEqual(
    { name: view.profile.name, description: view.profile.description, homepageUrl: view.profile.homepageUrl, logoUrl: view.profile.logoUrl },
    { name: "Ours", description: null, homepageUrl: null, logoUrl: null },
    "⭐ nothing is applied: the manager's form pre-fills, the manager saves",
  );
  const asMember = await getMcpAppView(f.server.id, view.id, f.member.id);
  assert.equal(asMember.server.suggested, null, "⭐ a member does not get it");
  assert.equal(JSON.stringify(asMember).includes("Tracks issues."), false);
});

test("⭐ list-02: a check after sign-in stores what the signed-in handshake said; a later handshake that names nothing clears it", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Later" },
  }, { probe: probeAs({ outcome: "ready", serverInfo: { protocolVersion: "2025-06-18" } }, [{ name: "search", inputSchema: { type: "object" } }]) });
  assert.equal(view.server.suggested, null, "the tokenless handshake named nothing");
  const catalog = [{ name: "search", inputSchema: { type: "object" as const } }, { name: "write", inputSchema: { type: "object" as const } }];
  await __refreshManagedMcpCatalogWithLoaderForTest(f.server.id, view.id, async (_server, _credential, onServerInfo) => {
    onServerInfo?.(mcpStoredServerInfo("2025-11-25", { name: "later-mcp", version: "3", title: "Later Inc" }, "Search first."));
    return catalog;
  });
  const checked = await getMcpAppView(f.server.id, view.id, f.owner.id);
  assert.deepEqual(checked.server.suggested, { name: "later-mcp", title: "Later Inc", instructions: "Search first." });
  assert.deepEqual(checked.server.tools.map((tool) => tool.name), ["search", "write"], "with the tools, in the same answer");
  await __refreshManagedMcpCatalogWithLoaderForTest(f.server.id, view.id, async (_server, _credential, onServerInfo) => {
    onServerInfo?.(mcpStoredServerInfo("2025-11-25", { name: " ", version: "4" }, undefined));
    return catalog;
  });
  const renamed = await getMcpAppView(f.server.id, view.id, f.owner.id);
  assert.equal(renamed.server.suggested, null, "the latest handshake is what the server says now");
  assert.deepEqual(renamed.server.serverInfo, { protocolVersion: "2025-11-25", version: "4" });
});

test("list-02: using the server's icon needs one; it is fetched by the service, not taken from the request", async () => {
  const f = await seed();
  const view = await createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Iconless" },
  }, { probe: probeAs({ outcome: "ready", serverInfo: { protocolVersion: "2025-11-25" }, suggested: { name: "iconless" } }, [{ name: "search", inputSchema: { type: "object" } }]) });
  const fetched: string[] = [];
  const fetchIcon = async (url: string) => { fetched.push(url); return Buffer.alloc(0); };
  await assert.rejects(applyMcpAppServerIcon({ serverId: f.server.id, userId: f.owner.id, appId: view.id }, { fetchIcon }), { code: "managed_mcp_server_icon_unavailable" });
  assert.deepEqual(fetched, []);
});

test("⭐ an MCP App's name may not read as Raft, nor as another App here; an unchanged name still saves", async () => {
  const f = await seed();
  const make = (name: string) => createMcpApp({
    serverId: f.server.id, userId: f.owner.id, source: { kind: "template", templateKey: "linear" }, profile: { name },
  });
  const linear = await make("Linear");
  for (const name of ["Raft", "Official Raft Support", "Rаft Bot" /* Cyrillic а */, "Official Support"]) {
    await assert.rejects(make(name), { code: "managed_mcp_app_invalid" }, name);
  }
  for (const name of ["Lіnear" /* Cyrillic і */, "linear", "L i n e a r", "Línear"]) {
    await assert.rejects(make(name), (error: Error & { code?: string }) => error.code === "managed_mcp_app_name_taken" && /looks like "Linear"/u.test(error.message), name);
  }
  await assert.rejects(make("Linear"), { code: "managed_mcp_app_name_taken", message: "An MCP App with this name already exists" });
  const tracker = await make("Linear Tracker");

  await assert.rejects(updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: tracker.id, patch: { profile: { name: "LINEAR" } } }), { code: "managed_mcp_app_name_taken" });
  await assert.rejects(updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: tracker.id, patch: { profile: { name: "Raft Bot" } } }), { code: "managed_mcp_app_invalid" });
  // Renaming an App to a different spelling of its own name is fine.
  assert.equal((await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: linear.id, patch: { profile: { name: "linear" } } })).profile.name, "linear");
  // A look-alike pair from before this rule keeps saving its other fields with its name unchanged.
  await getDb().update(managedMcpServers).set({ name: "Lіnear" }).where(eq(managedMcpServers.id, tracker.id));
  const kept = await updateMcpApp({ serverId: f.server.id, userId: f.owner.id, appId: tracker.id, patch: { profile: { name: "Lіnear", description: "Ours." } } });
  assert.equal(kept.profile.description, "Ours.");

  // The original `POST`/`PATCH /servers` path follows the same rule.
  await assert.rejects(createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Raft", endpointUrl: ENDPOINT }), { code: "managed_mcp_app_invalid" });
  await assert.rejects(createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "LINEAR", endpointUrl: ENDPOINT }), { code: "managed_mcp_app_name_taken" });
  const legacy = await createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Docs", endpointUrl: ENDPOINT });
  await assert.rejects(updateManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, mcpServerId: legacy.id, name: "Botiverse" }), { code: "managed_mcp_app_invalid" });
});
