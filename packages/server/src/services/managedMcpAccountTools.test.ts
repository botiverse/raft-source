// #wg-apps-ux:#61 (Tenny dfd0b785, Warden 7294baba): whose tool list counts, for an Agent and for a viewer.
import assert from "node:assert/strict";
import { test } from "vitest";
import type { ManagedMcpToolCatalogEntry } from "@botiverse/raft-shared";
import { allowedMcpTools, effectiveMcpToolCatalog, mcpAppToolsForViewer } from "./managedMcpAccountTools";

const tool = (name: string): ManagedMcpToolCatalogEntry => ({ name, description: `${name} tool`, inputSchema: { type: "object" } });
const appList = [tool("app_search")];
const ownList = [tool("search"), tool("fetch")];
const names = (tools: ManagedMcpToolCatalogEntry[]) => tools.map((entry) => entry.name);

test("⭐ an Agent: the App's list when it has one; else its own member's account's list; never a personal list on a shared account", () => {
  assert.deepEqual(effectiveMcpToolCatalog(appList, { ownerKind: "personal", toolCatalog: ownList }), { tools: appList, source: "app" });
  assert.deepEqual(effectiveMcpToolCatalog([], { ownerKind: "personal", toolCatalog: ownList }), { tools: ownList, source: "own_account" });
  assert.deepEqual(effectiveMcpToolCatalog([], { ownerKind: "shared", toolCatalog: ownList }), { tools: [], source: "app" });
  assert.deepEqual(effectiveMcpToolCatalog([], { ownerKind: "personal", toolCatalog: null }), { tools: [], source: "app" });
  assert.deepEqual(effectiveMcpToolCatalog([], null), { tools: [], source: "app" });
});

test("⭐ allowed_tools only narrows: unset keeps every tool, a list keeps only what both name", () => {
  assert.deepEqual(names(allowedMcpTools(ownList, null)), ["search", "fetch"]);
  assert.deepEqual(names(allowedMcpTools(ownList, undefined)), ["search", "fetch"]);
  assert.deepEqual(names(allowedMcpTools(ownList, ["fetch", "not_there"])), ["fetch"]);
  assert.deepEqual(names(allowedMcpTools(ownList, [])), []);
});

test("⭐ the App view: the App's list; else the viewer's own account's; else unknown", () => {
  assert.deepEqual(mcpAppToolsForViewer(appList, { toolCatalog: ownList }), { known: true, source: "app", items: [{ name: "app_search", description: "app_search tool" }] });
  assert.deepEqual(mcpAppToolsForViewer([], { toolCatalog: ownList }), { known: true, source: "own_account", items: [{ name: "search", description: "search tool" }, { name: "fetch", description: "fetch tool" }] });
  assert.deepEqual(mcpAppToolsForViewer([], { toolCatalog: null }), { known: false });
  assert.deepEqual(mcpAppToolsForViewer([], null), { known: false });
});
