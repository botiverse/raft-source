// #wg-apps-ux:#61 (Warden e2c506d1, Tenny dfd0b785): on the fully migrated schema, a Connection an
// account names can't be handed to someone else or turned shared/personal, nor moved to another App,
// while its tool list and status columns stay writable; and a tool list is never stored on a shared
// Connection.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { ManagedMcpToolCatalogEntry } from "@botiverse/raft-shared";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "./index";
import { managedMcpAppAccounts, managedMcpCredentials, managedMcpServers } from "./schema";
import { addMember } from "../services/serverService";

const ENDPOINT = "https://guards.example.test/mcp";

function causeText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current && typeof current === "object") {
    const e = current as { message?: string; constraint?: string; cause?: unknown };
    parts.push(`${e.message ?? ""} ${e.constraint ?? ""}`);
    current = e.cause;
  }
  return parts.join(" | ");
}

async function refused(run: () => Promise<unknown>, constraint: RegExp): Promise<void> {
  await assert.rejects(run, (error: unknown) => constraint.test(causeText(error)));
}

test("⭐ an account's Connection keeps its owner, kind and App; its tool list and status stay writable", async ({ seed }) => {
  const alice = await seed.human({ displayName: "Alice" });
  const bob = await seed.human({ displayName: "Bob" });
  const server = await seed.server({ owner: alice });
  await addMember(server.id, bob.id, "member");
  const db = getDb();
  const suffix = randomUUID().slice(0, 6);
  const [app, other] = await db.insert(managedMcpServers).values([
    { serverId: server.id, name: `G${suffix}`, endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url" },
    { serverId: server.id, name: `H${suffix}`, endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url" },
  ]).returning();
  const [shared, personal] = await db.insert(managedMcpCredentials).values([
    { serverId: server.id, mcpServerId: app!.id, isServerDefault: true, authKind: "oauth" },
    { serverId: server.id, mcpServerId: app!.id, isServerDefault: false, authKind: "oauth", ownerKind: "personal", ownerUserId: bob.id },
  ]).returning();
  await db.insert(managedMcpAppAccounts).values([
    { serverId: server.id, mcpServerId: app!.id, kind: "shared", connectionId: shared!.id },
    { serverId: server.id, mcpServerId: app!.id, kind: "personal", ownerUserId: bob.id, connectionId: personal!.id },
  ]);
  const tools: ManagedMcpToolCatalogEntry[] = [{ name: "search", description: "Search", inputSchema: { type: "object" } }];

  // Writable: the personal tool list (set and cleared) and the status columns.
  await db.update(managedMcpCredentials).set({ toolCatalog: tools, authStatus: "expired", lastError: "x" }).where(eq(managedMcpCredentials.id, personal!.id));
  assert.deepEqual((await db.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, personal!.id)))[0]!.toolCatalog, tools);
  await db.update(managedMcpCredentials).set({ toolCatalog: null, authStatus: "ready" }).where(eq(managedMcpCredentials.id, personal!.id));
  await db.update(managedMcpCredentials).set({ authStatus: "needs_auth" }).where(eq(managedMcpCredentials.id, shared!.id));

  // Never a tool list on a shared Connection.
  await refused(() => db.update(managedMcpCredentials).set({ toolCatalog: tools }).where(eq(managedMcpCredentials.id, shared!.id)), /managed_mcp_credentials_tool_catalog_personal_only/);
  await refused(() => db.insert(managedMcpCredentials).values({ serverId: server.id, mcpServerId: app!.id, isServerDefault: false, toolCatalog: tools }), /managed_mcp_credentials_tool_catalog_personal_only/);

  // Not handed to someone else, not turned shared or personal, not moved to another App.
  await refused(() => db.update(managedMcpCredentials).set({ ownerUserId: alice.id }).where(eq(managedMcpCredentials.id, personal!.id)), /managed_mcp_credentials_owner_immutable/);
  await refused(() => db.update(managedMcpCredentials).set({ ownerKind: "shared", ownerUserId: null }).where(eq(managedMcpCredentials.id, personal!.id)), /managed_mcp_credentials_owner_immutable/);
  await refused(() => db.update(managedMcpCredentials).set({ ownerKind: "personal", ownerUserId: bob.id, isServerDefault: false }).where(eq(managedMcpCredentials.id, shared!.id)), /managed_mcp_credentials_owner_immutable/);
  await refused(() => db.update(managedMcpCredentials).set({ mcpServerId: other!.id }).where(eq(managedMcpCredentials.id, personal!.id)), /managed_mcp_credentials_account_fence/);
});
