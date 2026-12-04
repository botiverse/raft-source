import { useState } from "react";
import { McpAppDangerZone } from "../src/components/settings/mcpApps/McpAppDangerZone";
import type { McpAppView, McpConnectionView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useServerStore } from "../src/store/serverStore";

// Remove an MCP App added from Raft's list (App detail v6, D23; the design's Linear): the editor's
// last row ("Remove from Visual Server", Remove Linear), pressed by the case's interaction, and its
// confirmation: every Agent loses it, its accounts (a shared one and a member's own) are
// disconnected, nothing in Linear is deleted.

export const MCP_APP_REMOVE_CASE_ID = "components.mcp-app-remove.linear";

const account = (id: string, ownerKind: "shared" | "personal", label: string): McpConnectionView => ({
  id,
  name: "Linear",
  authKind: "oauth",
  isServerDefault: ownerKind === "shared",
  status: "ready",
  accountLabel: label,
  headerNames: [],
  lastCheckedAt: null,
  lastError: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  ownerKind,
  owner: ownerKind === "personal" ? { userId: "u-bob", departed: false, displayName: "Bob" } : null,
  agents: [],
});

const LINEAR: McpAppView = {
  id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f50617283",
  rootAppId: null,
  kind: "mcp",
  sections: ["profile", "mcp_server", "connections", "agents", "danger"],
  profile: { name: "Linear", description: "让 Agent 建 issue、改状态、整理周期。", homepageUrl: "https://linear.app", logoUrl: null, category: null, whenToUse: null },
  source: { kind: "template", templateKey: "linear", maintainedByRaft: true, publisherName: "Linear" },
  server: {
    endpointUrl: "https://mcp.linear.app/mcp",
    transport: "streamable_http",
    authKind: "oauth",
    requiredHeaderNames: [],
    serverInfo: null,
    authProbe: null,
    health: { status: "reachable", checkedAt: null, error: null, latencyMs: null },
    toolCount: 7,
    tools: [],
    enabled: true,
  },
  connections: [account("c-eng", "shared", "eng@acme.com"), account("c-bob", "personal", "bob@acme.com")],
  membersCanConnect: true,
  personalAccounts: true,
  defaultConnectionId: "c-eng",
  agentsSummary: { total: 4, usingDefault: 3, pinned: 1, off: 0, actionNeeded: 0 },
  distribution: { kind: "server_local", publishStatus: "private" },
  viewer: { canManage: true },
};

function noop() {}

export function McpAppRemoveCase({ primeShell }: { primeShell: () => void }) {
  // The shell's stores (the current Server, whose name the row and the confirmation say), once.
  const [ready] = useState(() => {
    primeShell();
    return useServerStore.getState().current !== null;
  });
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={MCP_APP_REMOVE_CASE_ID} className="min-h-screen p-4" style={{ width: 640 }}>
        {ready ? <McpAppDangerZone view={LINEAR} onDeleted={noop} /> : null}
      </div>
    </main>
  );
}
