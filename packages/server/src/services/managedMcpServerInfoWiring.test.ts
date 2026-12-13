import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { getDb } from "../db/index";
import { users } from "../db/schema";
import { createServer } from "./serverService";
import { createMcpApp, getMcpAppView } from "./managedMcpAppService";
import { refreshManagedMcpCatalog } from "./managedMcpService";
import type { McpProbeResult } from "./managedMcpProbe";

/**
 * list-02: the real gateway path (withClient → listManagedMcpTools → loadManagedMcpCatalog → the
 * refresh write) delivers what `initialize` said, not a test lister calling the observer itself.
 * Only undici's network call is replaced: a Streamable HTTP MCP server answering with plain JSON.
 */
const ENDPOINT = "https://wired.example.test/mcp";
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  return {
    ...actual,
    fetch: async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url;
      if (url !== ENDPOINT || init?.method !== "POST") return new Response(null, { status: 405 });
      const body = JSON.parse(String(init.body)) as { method?: string; id?: number };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === "initialize") {
        return json({ jsonrpc: "2.0", id: body.id, result: {
          protocolVersion: "2025-11-25", capabilities: { tools: {} },
          serverInfo: { name: "wired-mcp", version: "5", title: "Wired", websiteUrl: "https://wired.example.test/" },
          instructions: "Search first.",
        } });
      }
      if (body.method === "tools/list") return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search", inputSchema: { type: "object" } }] } });
      return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
    },
  };
});

test("⭐ list-02: a check through the real gateway stores the server's own description for the add form", async () => {
  const [owner] = await getDb().insert(users).values({
    email: `mcp-wired-${randomUUID()}@slock.test`, name: `mcp-wired-${randomUUID().slice(0, 8)}`, displayName: "Owner", passwordHash: "hash", emailVerified: true,
  }).returning();
  const server = await createServer("MCP wired", `mcp-wired-${randomUUID()}`, owner.id);
  const probe = async (endpointUrl: string) => ({
    result: { endpointUrl, outcome: "ready", reason: null, latencyMs: 1, serverInfo: { protocolVersion: "2025-06-18" } } as McpProbeResult,
    toolCatalog: [{ name: "search", inputSchema: { type: "object" as const } }],
  });
  const view = await createMcpApp({ serverId: server.id, userId: owner.id, source: { kind: "url", endpointUrl: ENDPOINT }, profile: { name: "Wired App" } }, { probe });
  assert.equal(view.server.suggested, null);
  await refreshManagedMcpCatalog(server.id, view.id);
  const checked = await getMcpAppView(server.id, view.id, owner.id);
  assert.deepEqual(checked.server.suggested, { name: "wired-mcp", title: "Wired", instructions: "Search first.", websiteUrl: "https://wired.example.test/" });
  assert.deepEqual(checked.server.serverInfo, { protocolVersion: "2025-11-25", name: "wired-mcp", version: "5" });
});
