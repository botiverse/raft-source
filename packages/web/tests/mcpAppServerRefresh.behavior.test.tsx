import "./helpers/domSetup";

// #triage:#587 site 9: Settings › Apps › MCP App › Server. "Refresh tools"
// becomes a Refresh icon button beside the tool count; an unreachable server
// gets Check again at the end of its status line. Both run the same refresh
// and spin while it runs; a member's read-only view has neither. "checked …
// ago" says how old the status is (the check on open: mcpAppAutoCheck).
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import { McpAppServerFacts } from "../src/components/settings/mcpApps/McpAppServerSection";
import type { McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
import { renderWithIntl, TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
});

function view(health: McpAppView["server"]["health"]): McpAppView {
  return {
    id: "mcp-app-1",
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server"],
    profile: { name: "Docs", description: null, homepageUrl: null, logoUrl: null, category: null, whenToUse: null },
    source: { kind: "url", templateKey: null, maintainedByRaft: false },
    server: {
      endpointUrl: "https://docs.example.test/mcp", transport: "streamable_http", authKind: "none", requiredHeaderNames: [],
      serverInfo: null, authProbe: null, health,
      toolCount: 2, tools: [{ name: "search" }, { name: "fetch_page" }], enabled: true,
    },
    connections: [],
    defaultConnectionId: null,
    agentsSummary: { total: 0, usingDefault: 0, pinned: 0, off: 0, actionNeeded: 0 },
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage: true },
  };
}

const REACHABLE = { status: "reachable", checkedAt: "2026-11-22T09:14:00.000Z", error: null, latencyMs: 182 } as const;
const UNREACHABLE = { status: "unreachable", checkedAt: "2026-11-22T09:14:00.000Z", error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null } as const;

function facts(health: McpAppView["server"]["health"], onRefresh: () => void, { canManage = true, refreshing = false } = {}) {
  return (
    <McpAppServerFacts
      view={view(health)}
      endpointUrl="https://docs.example.test/mcp"
      onEndpointUrlChange={() => {}}
      headerNames={[]}
      onHeaderNamesChange={() => {}}
      canManage={canManage}
      onRefresh={onRefresh}
      refreshing={refreshing}
    />
  );
}

function renderFacts(health: McpAppView["server"]["health"], options: { canManage?: boolean; refreshing?: boolean } = {}) {
  const onRefresh = vi.fn();
  const result = renderWithIntl(facts(health, onRefresh, options));
  return { ...result, onRefresh };
}

const refresh = () => screen.queryByRole("button", { name: "Refresh tools" });
const checkAgain = () => screen.queryByRole("button", { name: "Check again" });

test("a reachable server: a Refresh icon button beside the tools, no Check again, checked time kept", () => {
  const { onRefresh } = renderFacts(REACHABLE);
  const button = refresh();
  assert.ok(button);
  assert.equal(button.textContent, "");
  assert.equal(button.getAttribute("aria-label"), "Refresh tools");
  assert.ok(checkAgain() === null);
  assert.ok(screen.getByTestId("mcp-app-health").textContent?.includes("checked"));
  fireEvent.click(button);
  assert.equal(onRefresh.mock.calls.length, 1);
});

test("an unreachable server ends its status line with Check again, which refreshes", () => {
  const { onRefresh } = renderFacts(UNREACHABLE);
  const button = checkAgain();
  assert.ok(button);
  assert.ok(screen.getByTestId("mcp-app-health").contains(button));
  fireEvent.click(button);
  assert.equal(onRefresh.mock.calls.length, 1);
});

test("a server not checked yet has no Check again (only Refresh)", () => {
  renderFacts({ status: "unknown", checkedAt: null, error: null, latencyMs: null });
  assert.ok(checkAgain() === null);
  assert.ok(refresh());
});

test("when Check again goes away because the server answers, focus moves to the status line", async () => {
  const onRefresh = vi.fn();
  const { rerender } = renderWithIntl(facts(UNREACHABLE, onRefresh));
  const button = checkAgain()!;
  act(() => button.focus());
  fireEvent.click(button);
  rerender(<TestIntlProvider>{facts(UNREACHABLE, onRefresh, { refreshing: true })}</TestIntlProvider>);
  rerender(<TestIntlProvider>{facts(REACHABLE, onRefresh)}</TestIntlProvider>);
  assert.ok(checkAgain() === null);
  assert.equal(document.activeElement === screen.getByTestId("mcp-app-health"), true);
});

test("while the refresh runs both buttons spin in place and a press sends nothing more", () => {
  const { onRefresh } = renderFacts(UNREACHABLE, { refreshing: true });
  const icon = screen.getByTestId("mcp-app-refresh");
  const recheck = screen.getByTestId("mcp-app-health-recheck");
  assert.equal(icon.getAttribute("aria-disabled"), "true");
  assert.equal(recheck.getAttribute("aria-disabled"), "true");
  fireEvent.click(icon);
  fireEvent.click(recheck);
  assert.equal(onRefresh.mock.calls.length, 0);
});

test("a member's read-only view has neither button", () => {
  renderFacts(UNREACHABLE, { canManage: false });
  assert.ok(refresh() === null);
  assert.ok(checkAgain() === null);
});

test("Edit's status says not signed in without the check's English under it; a server that doesn't answer keeps its words, as data (#wg-apps-ux:#58 mcp-11)", () => {
  renderFacts({ status: "unreachable", checkedAt: null, error: "MCP OAuth is not connected", latencyMs: null, reason: "needs_sign_in" });
  assert.ok(screen.queryByText("MCP OAuth is not connected") === null);
  assert.ok(screen.queryByTestId("mcp-app-health-facts-error") === null);
  cleanup();
  renderFacts({ status: "unreachable", checkedAt: null, error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null, reason: "unreachable" });
  const error = screen.getByTestId("mcp-app-health-facts-error");
  assert.equal(error.textContent, "connect ECONNREFUSED 203.0.113.7:443");
  assert.doesNotMatch(error.className, /danger/);
});
