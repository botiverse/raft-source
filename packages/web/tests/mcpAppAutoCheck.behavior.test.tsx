import "./helpers/domSetup";

// #triage:#587 site 9: opening an MCP App's details checks its server once, in
// the background, when the last check is over an hour old (or there was none).
// The page shows the last result and "checked … ago" first, then the new one.
// The server deduplicates (`force: false`). A failure only changes the status
// line. Managers only: a member's read-only view shows the last result.
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test, vi } from "vitest";
import api from "../src/api/client";
import { McpAppDetail } from "../src/features/apps/McpAppDetail";
import type { McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
import { TestIntlProvider } from "./helpers/intl";

const originalApiGet = api.get;
const originalApiPost = api.post;
const originalApiPatch = api.patch;

afterEach(() => {
  cleanup();
  api.get = originalApiGet;
  api.post = originalApiPost;
  api.patch = originalApiPatch;
});

const HOUR_MS = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function view(health: McpAppView["server"]["health"], canManage = true): McpAppView {
  return {
    id: "mcp-app-1",
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server", "connections", "agents", "distribution", "danger"],
    profile: { name: "Docs", description: null, homepageUrl: null, logoUrl: null, category: null, whenToUse: null },
    source: { kind: "url", templateKey: null, maintainedByRaft: false },
    server: {
      endpointUrl: "https://docs.example.test/mcp", transport: "streamable_http", authKind: "none", requiredHeaderNames: [],
      serverInfo: null, authProbe: null, health,
      toolCount: 1, tools: [{ name: "search" }], enabled: true,
    },
    connections: [],
    defaultConnectionId: null,
    agentsSummary: { total: 0, usingDefault: 0, pinned: 0, noConnection: 0, off: 0, actionNeeded: 0 },
    agentAccess: { allAgents: true, agentIds: [], exceptAgentIds: [] },
    serverVouched: false,
    serverVouchedAt: null,
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage },
  };
}

/** Serves the App view; the refresh answers with `next` once `release` is called (or fails with `fail`). */
function serve(loaded: McpAppView, next: McpAppView | null, { fail = false } = {}) {
  const posts: Array<{ url: string; body: unknown }> = [];
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  api.get = (async (url: string) => {
    if (url === "/mcp/apps/mcp-app-1") return { data: loaded };
    throw { response: { status: 404, data: { error: "not found" } } };
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    posts.push({ url, body });
    await held;
    if (fail) throw { response: { status: 502, data: { error: "connect ECONNREFUSED 203.0.113.7:443" } } };
    return { data: next };
  }) as unknown as typeof api.post;
  return { posts, release: () => release() };
}

function renderDetail(canManage = true) {
  const onChanged = vi.fn();
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <McpAppDetail
          appId="mcp-app-1" listItem={null} tab="overview" onTabChange={() => {}} canManage={canManage} serverName="Launch Server"
          onClose={() => {}} onChanged={onChanged} onDeleted={() => {}}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return { onChanged };
}

const health = () => screen.getByTestId("mcp-app-health");

test("a status over an hour old: the page shows it first, checks once in the background with force: false, then updates", async () => {
  const stale = view({ status: "reachable", checkedAt: ago(3 * HOUR_MS), error: null, latencyMs: 182 });
  const checked = view({ status: "unreachable", checkedAt: ago(0), error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null });
  const probe = serve(stale, checked);
  const { onChanged } = renderDetail();

  await screen.findByTestId("mcp-app-health");
  assert.match(health().textContent ?? "", /Reachable/);
  assert.match(screen.getByTestId("mcp-app-health-checked-at").textContent ?? "", /checked 3 hours ago/);
  await waitFor(() => assert.deepEqual(probe.posts, [{ url: "/mcp/apps/mcp-app-1/refresh", body: { force: false } }]));
  // Nothing spins while it runs: the check is in the background.
  assert.equal(screen.getByTestId("mcp-app-refresh").getAttribute("aria-busy"), null);

  probe.release();
  await waitFor(() => assert.match(health().textContent ?? "", /Can't reach the server/));
  assert.ok(screen.getByText("connect ECONNREFUSED 203.0.113.7:443"));
  assert.ok(screen.queryByTestId("mcp-app-error") === null, "no error banner for an automatic check");
  assert.equal(onChanged.mock.calls.length, 1, "the list hears of the new status");
  assert.equal(probe.posts.length, 1);
});

test("a status checked never also checks on open", async () => {
  const probe = serve(view({ status: "unknown", checkedAt: null, error: null, latencyMs: null }), view({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 90 }));
  renderDetail();
  await waitFor(() => assert.equal(probe.posts.length, 1));
  probe.release();
  await waitFor(() => assert.match(health().textContent ?? "", /Reachable/));
});

test("a status checked within the hour does not check on open", async () => {
  const probe = serve(view({ status: "reachable", checkedAt: ago(10 * 60 * 1000), error: null, latencyMs: 182 }), null);
  renderDetail();
  await screen.findByTestId("mcp-app-health");
  assert.match(screen.getByTestId("mcp-app-health-checked-at").textContent ?? "", /checked 10 minutes ago/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(probe.posts, []);
});

test("a member's read-only view never checks: it shows the last result", async () => {
  const probe = serve(view({ status: "reachable", checkedAt: ago(5 * HOUR_MS), error: null, latencyMs: 182 }, false), null);
  renderDetail(false);
  await screen.findByTestId("mcp-app-health");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(probe.posts, []);
  assert.match(screen.getByTestId("mcp-app-health-checked-at").textContent ?? "", /checked 5 hours ago/);
});

test("a failed automatic check shows no error and keeps the last result", async () => {
  const probe = serve(view({ status: "reachable", checkedAt: ago(2 * HOUR_MS), error: null, latencyMs: 182 }), null, { fail: true });
  renderDetail();
  await waitFor(() => assert.equal(probe.posts.length, 1));
  probe.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(screen.queryByTestId("mcp-app-error") === null);
  assert.match(health().textContent ?? "", /Reachable/);
});

test("Refresh pressed during the automatic check forces a real check, and the older automatic answer is dropped", async () => {
  const stale = view({ status: "reachable", checkedAt: ago(2 * HOUR_MS), error: null, latencyMs: 182 });
  const autoAnswer = view({ status: "unreachable", checkedAt: ago(1000), error: "old answer", latencyMs: null });
  const manualAnswer = view({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 75 });
  const posts: Array<{ url: string; body: unknown }> = [];
  let releaseAuto: () => void = () => {};
  const autoHeld = new Promise<void>((resolve) => { releaseAuto = resolve; });
  api.get = (async () => ({ data: stale })) as unknown as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    posts.push({ url, body });
    if (body !== undefined) {
      await autoHeld;
      return { data: autoAnswer };
    }
    return { data: manualAnswer };
  }) as unknown as typeof api.post;
  renderDetail();
  await waitFor(() => assert.equal(posts.length, 1));

  fireEvent.click(screen.getByTestId("mcp-app-refresh"));
  await waitFor(() => assert.equal(posts.length, 2));
  assert.deepEqual(posts[1], { url: "/mcp/apps/mcp-app-1/refresh", body: undefined }, "the manual check sends no force: false");
  await waitFor(() => assert.equal(screen.getByTestId("mcp-app-health-checked-at").getAttribute("datetime"), manualAnswer.server.health.checkedAt));
  releaseAuto();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(health().textContent ?? "", /Reachable/);
  assert.ok(screen.queryByText("old answer") === null);
});

test("a profile saved during the automatic check keeps the check's newer answer; an answer for another address is dropped", async () => {
  const stale = view({ status: "reachable", checkedAt: ago(2 * HOUR_MS), error: null, latencyMs: 182 });
  const checked = view({ status: "unreachable", checkedAt: ago(0), error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null });
  const probe = serve(stale, checked);
  api.patch = (async (_url: string, body: { profile: { name: string } }) => ({ data: { ...stale, profile: { ...stale.profile, name: body.profile.name } } })) as unknown as typeof api.patch;
  renderDetail();
  await waitFor(() => assert.equal(probe.posts.length, 1));
  fireEvent.click(screen.getByTestId("mcp-app-edit"));
  fireEvent.change(await screen.findByTestId("mcp-app-name"), { target: { value: "Docs 2" } });
  fireEvent.click(screen.getByTestId("mcp-app-save"));
  // Saved: the details show the new name, out of Edit.
  await waitFor(() => assert.ok(screen.queryByTestId("mcp-app-edit-form") === null));
  assert.ok(screen.getByRole("heading", { name: "Docs 2" }));
  probe.release();
  await waitFor(() => assert.match(health().textContent ?? "", /Can't reach the server/));
  cleanup();

  const moved = { ...checked, server: { ...checked.server, endpointUrl: "https://other.example.test/mcp" } };
  const second = serve(stale, moved);
  renderDetail();
  await waitFor(() => assert.equal(second.posts.length, 1));
  second.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(health().textContent ?? "", /Reachable/);
});

test("a check time a little ahead of this clock reads as now, and the exact time is in the text for screen readers", async () => {
  const ahead = new Date(Date.now() + 90 * 1000).toISOString();
  serve(view({ status: "reachable", checkedAt: ahead, error: null, latencyMs: 182 }), null);
  renderDetail();
  const checkedAt = await screen.findByTestId("mcp-app-health-checked-at");
  assert.doesNotMatch(checkedAt.textContent ?? "", /\bin \d/);
  assert.match(checkedAt.textContent ?? "", /checked this minute/);
  assert.ok(checkedAt.querySelector(".sr-only")?.textContent?.trim(), "the exact time is read out");
});
