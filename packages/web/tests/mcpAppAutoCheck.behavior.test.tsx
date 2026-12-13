import "./helpers/domSetup";

// #triage:#587 site 9: opening an MCP App's details checks its server once, in
// the background, when the last check is over an hour old (or there was none).
// The page shows the last result and "checked … ago" first, then the new one.
// The server deduplicates (`force: false`). A failure only changes the status
// line. Managers only: a member's read-only view shows the last result.
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test, vi } from "vitest";
import api from "../src/api/client";
import { McpAppDetail } from "../src/features/apps/McpAppDetail";
import type { McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
import type { McpModelAccountsView, McpModelPersonalAccount, McpModelSharedAccount } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import { MCP_ACCOUNT_MODEL_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const originalApiGet = api.get;
const originalApiPost = api.post;
const originalApiPatch = api.patch;
const originalOpen = window.open;
/** What the last `serve` was posted. */
let lastPosts: Array<{ url: string; body: unknown }> = [];

afterEach(() => {
  cleanup();
  api.get = originalApiGet;
  api.post = originalApiPost;
  api.patch = originalApiPatch;
  window.open = originalOpen;
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

/** Counts sign-in popups (none opens: a blocked popup, so nothing navigates). */
function stubPopups() {
  let count = 0;
  window.open = (() => { count += 1; return null; }) as typeof window.open;
  return { count: () => count };
}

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
  lastPosts = posts;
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

// The status line under Tools; a server that doesn't answer is the notice at the top of the details instead (mcp-10).
const health = () => screen.queryByTestId("mcp-app-unreachable") ?? screen.getByTestId("mcp-app-health");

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
  await waitFor(() => assert.match(health().textContent ?? "", /Can't reach this app/));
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
  await waitFor(() => assert.match(health().textContent ?? "", /Can't reach this app/));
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

/** An OAuth App, as Discover adds Notion: its check signs in with the default team account. */
function oauthView(health: McpAppView["server"]["health"], defaultAccount: "none" | "ready" | "expired", canManage = true): McpAppView {
  const base = view(health, canManage);
  const account = defaultAccount === "none" ? null : {
    id: "conn-team", name: "Team", authKind: "oauth" as const, isServerDefault: true, status: defaultAccount === "ready" ? "ready" as const : "expired" as const,
    accountLabel: "team@acme.test", headerNames: [], lastCheckedAt: null, lastError: null, createdAt: ago(HOUR_MS),
  };
  return {
    ...base,
    server: { ...base.server, authKind: "oauth", tools: [], toolCount: 0 },
    connections: account ? [account] : [],
    defaultConnectionId: account?.id ?? null,
  };
}

test("an older server (no reason): an OAuth App with no signed-in default account says to sign in, not that its server is down, and hides the check's English (accounts-03)", async () => {
  const notConnected = { status: "unreachable" as const, checkedAt: ago(0), error: "MCP OAuth is not connected", latencyMs: null };
  serve(oauthView(notConnected, "none"), null);
  renderDetail();
  const signIn = await screen.findByTestId("mcp-app-sign-in-first");
  assert.match(signIn.textContent ?? "", /Not signed in/);
  assert.match(signIn.textContent ?? "", /Any admin can sign in under Accounts\. Agents can't use Docs until then\./);
  // Under Tools only that they show once signed in.
  assert.equal(screen.getByTestId("mcp-app-tools-after-sign-in").textContent, "Its tools show once it's signed in.");
  assert.ok(screen.queryByTestId("mcp-app-unreachable") === null);
  assert.ok(screen.queryByText("MCP OAuth is not connected") === null);
  // Checking again can't pass before an account is connected (whose sign-in checks the server itself).
  assert.ok(screen.queryByTestId("mcp-app-health-recheck") === null);
  cleanup();

  // Its default team account's sign-in ran out: the same.
  serve(oauthView(notConnected, "expired"), null);
  renderDetail();
  assert.ok(await screen.findByTestId("mcp-app-sign-in-first"));
  cleanup();

  // Tools an earlier check read are still listed: the status is the check's, as before.
  const withTools = oauthView(notConnected, "expired");
  serve({ ...withTools, server: { ...withTools.server, tools: [{ name: "search" }], toolCount: 1 } }, null);
  renderDetail();
  assert.ok(await screen.findByTestId("mcp-app-unreachable"));
  assert.ok(screen.queryByTestId("mcp-app-sign-in-first") === null);
  cleanup();

  // A member's view carries no default account (the server sends it to App managers only): the check's status stands.
  serve({ ...oauthView(notConnected, "none", false), connections: [], defaultConnectionId: null }, null);
  renderDetail(false);
  assert.ok(await screen.findByTestId("mcp-app-unreachable"));
  assert.ok(screen.queryByTestId("mcp-app-sign-in-first") === null);
  cleanup();

  // With a working default the check could sign in: a failure is the server's, the warning and its words.
  serve(oauthView({ status: "unreachable", checkedAt: ago(0), error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null }, "ready"), null);
  renderDetail();
  assert.ok(await screen.findByTestId("mcp-app-unreachable"));
  assert.ok(screen.queryByTestId("mcp-app-sign-in-first") === null);
  assert.ok(screen.getByText("connect ECONNREFUSED 203.0.113.7:443"));
});

test("the server's reason says why for every viewer: the account to sign in or add, or the server (#wg-apps-ux:#51)", async () => {
  const failed = { status: "unreachable" as const, checkedAt: ago(0), error: "MCP OAuth is not connected", latencyMs: null };
  // An App manager, the default's sign-in ran out: it warns, even with tools an earlier check read.
  const expired = oauthView({ ...failed, reason: "sign_in_expired" }, "expired");
  serve({ ...expired, server: { ...expired.server, tools: [{ name: "search" }], toolCount: 1 } }, null);
  renderDetail();
  let banner = await screen.findByTestId("mcp-app-sign-in-first");
  assert.equal(banner.getAttribute("data-reason"), "sign_in_expired");
  assert.match(banner.textContent ?? "", /Sign-in expired/);
  assert.match(banner.textContent ?? "", /Any admin can sign in again under Accounts/);
  // Its step signs the default team account in again, as its row's Sign in again (#proj-workspace:#507).
  assert.equal(screen.getByTestId("mcp-app-status-notice-step").textContent, "Sign in again");
  const popups = stubPopups();
  fireEvent.click(screen.getByTestId("mcp-app-status-notice-step"));
  assert.equal(popups.count(), 1, "the sign-in's popup opens in the click");
  await waitFor(() => assert.deepEqual(lastPosts.at(-1), { url: "/mcp/apps/mcp-app-1/connections/oauth/start", body: { connectionId: "conn-team" } }));
  assert.ok(screen.queryByTestId("mcp-app-unreachable") === null);
  assert.ok(screen.queryByText("MCP OAuth is not connected") === null);
  cleanup();

  // A member is told the same, and who can fix it: an admin, or they themselves while members may connect their own.
  serve({ ...oauthView({ ...failed, reason: "needs_sign_in" }, "none", false), membersCanConnect: true }, null);
  renderDetail(false);
  banner = await screen.findByTestId("mcp-app-sign-in-first");
  assert.match(banner.textContent ?? "", /Not signed in/);
  assert.match(banner.textContent ?? "", /an admin signs in, or you connect your own account under Accounts/);
  cleanup();
  serve({ ...oauthView({ ...failed, reason: "needs_sign_in" }, "none", false), membersCanConnect: false }, null);
  renderDetail(false);
  banner = await screen.findByTestId("mcp-app-sign-in-first");
  assert.match(banner.textContent ?? "", /Agents can't use it until an admin signs in\./);
  // Nothing for a member to press there.
  assert.ok(screen.queryByTestId("mcp-app-status-notice-step") === null);
  cleanup();

  // A member whose own sign-in ran out is told it is theirs to sign in again.
  const own = { ...oauthView(failed, "expired").connections[0]!, id: "conn-own", isServerDefault: false, ownerKind: "personal" as const };
  serve({ ...oauthView({ ...failed, reason: "sign_in_expired" }, "none", false), connections: [own] }, null);
  renderDetail(false);
  banner = await screen.findByTestId("mcp-app-sign-in-first");
  assert.match(banner.textContent ?? "", /Your Docs sign-in expired\. Sign in again under Accounts/);
  assert.equal(screen.getByTestId("mcp-app-status-notice-step").textContent, "Sign in again");
  // Their step signs their own account in again.
  fireEvent.click(screen.getByTestId("mcp-app-status-notice-step"));
  await waitFor(() => assert.deepEqual(lastPosts.at(-1), { url: "/mcp/apps/mcp-app-1/connections/oauth/start", body: { connectionId: "conn-own", kind: "personal" } }));
  cleanup();

  // An API-key App with no key.
  const keyless = view({ ...failed, error: "missing header", reason: "needs_api_key" });
  serve({ ...keyless, server: { ...keyless.server, authKind: "headers" } }, null);
  renderDetail();
  banner = await screen.findByTestId("mcp-app-sign-in-first");
  assert.match(banner.textContent ?? "", /Needs an API key/);
  assert.match(banner.textContent ?? "", /Any admin can add a key under Accounts/);
  assert.equal(screen.getByTestId("mcp-app-status-notice-step").textContent, "Add key");
  // Its step opens where a key is added, under the rows, and brings Accounts into view (no dialog takes focus).
  fireEvent.click(screen.getByTestId("mcp-app-status-notice-step"));
  assert.ok(await screen.findByTestId("mcp-connection-form-add"));
  assert.equal(document.activeElement?.textContent, "Accounts");
  cleanup();

  // The server itself: the warning, with Check again for an App manager.
  serve(oauthView({ status: "unreachable", checkedAt: ago(0), error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null, reason: "unreachable" }, "ready"), null);
  renderDetail();
  assert.ok(await screen.findByTestId("mcp-app-unreachable"));
  assert.ok(screen.getByTestId("mcp-app-health-recheck"));
  cleanup();

  // Turned off: its status line says so.
  serve(view({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 90, reason: "disabled" }), null);
  renderDetail();
  await screen.findByTestId("mcp-app-health");
  assert.match(health().textContent ?? "", /Turned off/);
  cleanup();

  // Nothing stops it (say the viewer's own account works) while the last check failed: not "Unreachable".
  serve(oauthView({ status: "unreachable", checkedAt: ago(0), error: "MCP OAuth token expired", latencyMs: null, reason: null }, "expired"), null);
  renderDetail();
  await screen.findByTestId("mcp-app-health");
  assert.match(health().textContent ?? "", /Not checked yet/);
  assert.doesNotMatch(health().textContent ?? "", /Unreachable/);
  assert.ok(screen.queryByTestId("mcp-app-sign-in-first") === null);
  assert.ok(screen.queryByTestId("mcp-app-unreachable") === null);
  cleanup();

  // A reason this page has no words for reads as none: no banner, the check's status line.
  serve(view({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 90, reason: "quota_exceeded" as never }), null);
  renderDetail();
  await screen.findByTestId("mcp-app-health");
  assert.match(health().textContent ?? "", /Reachable/);
  assert.ok(screen.queryByTestId("mcp-app-sign-in-first") === null);
  assert.ok(screen.queryByTestId("mcp-app-unreachable") === null);
});

test("the older Accounts with personal accounts: Sign in opens Connect account on the team's account; once signed in, focus goes from the gone notice to Accounts", async () => {
  const failed = { status: "unreachable" as const, checkedAt: ago(0), error: "MCP OAuth is not connected", latencyMs: null, reason: "needs_sign_in" as const };
  serve({ ...oauthView(failed, "none"), personalAccounts: true }, null);
  renderDetail();
  await screen.findByTestId("mcp-app-sign-in-first");
  fireEvent.click(screen.getByTestId("mcp-app-status-notice-step"));
  const dialog = await screen.findByTestId("mcp-connect-account-dialog");
  assert.equal(within(dialog).getByTestId("mcp-connect-account-type-shared").getAttribute("aria-checked"), "true", "the team's account, not the admin's own");
  fireEvent.click(within(dialog).getByTestId("mcp-connect-account-cancel"));
  await waitFor(() => assert.ok(screen.queryByTestId("mcp-connect-account-dialog") === null));
  cleanup();

  // The account signed in while focus is on the step, and the App is read again (here: its check on open, the last one
  // hours old): the notice goes, focus lands on Accounts, not the page.
  const ready = oauthView({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 90, reason: null }, "ready");
  const probe = serve(oauthView({ ...failed, checkedAt: ago(3 * HOUR_MS) }, "none"), ready);
  renderDetail();
  const step = await screen.findByTestId("mcp-app-status-notice-step");
  step.focus();
  await waitFor(() => assert.equal(probe.posts.length, 1));
  probe.release();
  await waitFor(() => assert.ok(screen.queryByTestId("mcp-app-status-notice") === null));
  await waitFor(() => assert.equal(document.activeElement?.textContent, "Accounts"));
});

test("the top notice's Check again: once the server answers the notice goes and focus reads the Tools' new status (mcp-10)", async () => {
  const down = view({ status: "unreachable", checkedAt: ago(0), error: "connect ECONNREFUSED 203.0.113.7:443", latencyMs: null, reason: "unreachable" });
  const up = view({ status: "reachable", checkedAt: ago(0), error: null, latencyMs: 90, reason: null });
  const probe = serve(down, up);
  renderDetail();
  const recheck = await screen.findByTestId("mcp-app-health-recheck");
  // The notice is the first thing under the head, before the description.
  assert.ok(screen.getByTestId("mcp-app-detail").firstElementChild === screen.getByTestId("mcp-app-status-notice"), "the notice comes first");
  assert.ok(screen.getByText("connect ECONNREFUSED 203.0.113.7:443"));
  recheck.focus();
  fireEvent.click(recheck);
  await waitFor(() => assert.equal(probe.posts.length, 1));
  probe.release();
  await waitFor(() => assert.ok(screen.queryByTestId("mcp-app-status-notice") === null));
  assert.ok(document.activeElement === screen.getByTestId("mcp-app-health"), "focus is on the Tools' status line");
  assert.match(health().textContent ?? "", /Reachable/);
});

// ── The notice's step in the account model (#proj-workspace:#507): it starts what its label says, through 账号's own
// flows (连接账号, an account's 重新登录), in the click; a phone has the heading on screen, so focus alone looked dead. ──

const SERVER_ID = "11111111-1111-4111-8111-111111111111";

function sharedAccount(accountId: string, isDefault: boolean, status: McpModelSharedAccount["status"]): McpModelSharedAccount {
  return {
    accountId, isDefault, status, label: `${accountId}@acme.test`, signedInBy: null, createdAt: ago(HOUR_MS), canSignIn: true, canRemove: true,
    agents: [], hiddenAgentCount: 0, canEditAgents: !isDefault, canMakeDefault: !isDefault, removalLeavesWithoutAccount: [],
  };
}

function myAccount(status: McpModelPersonalAccount["status"]): McpModelPersonalAccount {
  return { accountId: "acct-mine", isMine: true, owner: { userId: "u-me", displayName: "Me" }, label: "me@acme.test", status, agents: [], canEdit: true, canSignIn: true, canRemove: true };
}

function model(overrides: Partial<McpModelAccountsView>): McpModelAccountsView {
  return {
    appId: "mcp-app-1",
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: true, connectPersonal: true, manageExclusions: true },
    tools: { known: false },
    excludedAgentIds: [],
    shared: null,
    personal: [],
    agents: [],
    ...overrides,
  };
}

/** The account model on for this Server: the App's view, its 账号, and what is posted (a sign-in's start answers). */
function serveModel(loaded: McpAppView, accounts: McpModelAccountsView) {
  useServerStore.setState({ current: { id: SERVER_ID, name: "Launch", slug: "launch", avatarUrl: null, role: "owner" }, servers: [] } as never);
  setServerFeatureFlagForTests(SERVER_ID, MCP_ACCOUNT_MODEL_FLAG_KEY, true);
  const posts: Array<{ url: string; body: unknown }> = [];
  api.get = (async (url: string) => {
    if (url === "/mcp/apps/mcp-app-1") return { data: loaded };
    if (url === "/mcp/apps/mcp-app-1/accounts") return { data: accounts };
    throw { response: { status: 404, data: { error: "not found" } } };
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    posts.push({ url, body });
    return { data: { authorizationUrl: "https://auth.example.test/authorize", attemptId: "attempt-1", mcpAttemptId: "attempt-1" } };
  }) as unknown as typeof api.post;
  return { posts };
}

const notSignedIn = (reason: "needs_sign_in" | "sign_in_expired" | "needs_api_key") => ({ status: "unreachable" as const, checkedAt: ago(0), error: null, latencyMs: null, reason });

async function pressStep(label: string): Promise<HTMLElement> {
  await screen.findByTestId("mcp-model-accounts");
  const step = screen.getByTestId("mcp-app-status-notice-step");
  assert.equal(step.textContent, label);
  step.focus();
  fireEvent.click(step);
  return step;
}

test("account model, an App manager's Sign in: opens 连接账号 for the shared account, and closing it puts focus back on Sign in", async () => {
  serveModel(oauthView(notSignedIn("needs_sign_in"), "none"), model({}));
  renderDetail();
  const step = await pressStep("Sign in");
  const dialog = await screen.findByTestId("mcp-model-connect-dialog");
  // The shared kind is the one chosen (what 账号's own 连接共享账号 opens), with nothing signed in yet.
  assert.equal(within(dialog).getByTestId("mcp-model-connect-kind-shared").getAttribute("aria-checked"), "true");
  fireEvent.click(within(dialog).getByTestId("mcp-model-connect-cancel"));
  await waitFor(() => assert.ok(screen.queryByTestId("mcp-model-connect-dialog") === null));
  await waitFor(() => assert.ok(document.activeElement === step, "focus returns to the notice's Sign in"));
});

test("account model, Sign in again: the one account that ran out signs in again in the click; with several, the first one's 重新登录 is focused", async () => {
  const popups = stubPopups();
  let probe = serveModel(oauthView(notSignedIn("sign_in_expired"), "expired"), model({ shared: sharedAccount("acct-team", true, "needs_sign_in") }));
  renderDetail();
  await pressStep("Sign in again");
  assert.equal(popups.count(), 1, "the sign-in's popup opens in the click");
  await waitFor(() => assert.ok(probe.posts.some((post) => post.url === "/mcp/accounts/acct-team/sign-in")));
  cleanup();

  // A member's own account that ran out.
  const own = { ...oauthView(notSignedIn("sign_in_expired"), "expired").connections[0]!, id: "conn-own", isServerDefault: false, ownerKind: "personal" as const };
  probe = serveModel({ ...oauthView(notSignedIn("sign_in_expired"), "none", false), connections: [own] }, model({
    can: { connectShared: false, connectPersonal: false, manageExclusions: false },
    shared: { ...sharedAccount("acct-team", true, "ready"), canSignIn: false, canRemove: false },
    personal: [myAccount("needs_sign_in")],
  }));
  renderDetail(false);
  await pressStep("Sign in again");
  await waitFor(() => assert.ok(probe.posts.some((post) => post.url === "/mcp/accounts/acct-mine/sign-in")));
  cleanup();

  // Two shared accounts ran out: nothing starts; the first one's 重新登录 is where focus goes, for the person to choose.
  probe = serveModel(oauthView(notSignedIn("sign_in_expired"), "expired"), model({
    sharedAccounts: [sharedAccount("acct-team", true, "needs_sign_in"), sharedAccount("acct-ops", false, "needs_sign_in")],
  }));
  renderDetail();
  await pressStep("Sign in again");
  assert.ok(document.activeElement === screen.getByTestId("mcp-model-shared-sign-in"), "the default's 重新登录");
  assert.equal(probe.posts.filter((post) => post.url.endsWith("/sign-in")).length, 0);
});

test("account model, Add key: opens 连接账号 at the key's fields; nothing to start brings 账号 into view and focuses it", async () => {
  const keyless = view(notSignedIn("needs_api_key"));
  serveModel({ ...keyless, server: { ...keyless.server, authKind: "headers", requiredHeaderNames: ["X-Api-Key"] } }, model({
    authMode: "headers",
    can: { connectShared: true, connectPersonal: false, manageExclusions: true },
  }));
  renderDetail();
  await pressStep("Add key");
  const dialog = await screen.findByTestId("mcp-model-connect-dialog");
  assert.ok(within(dialog).getByTestId("mcp-model-connect-key"));
  cleanup();

  // Nothing this viewer may connect: 账号 comes to the top of the view, its heading focused.
  serveModel(oauthView(notSignedIn("needs_sign_in"), "none"), model({ can: { connectShared: false, connectPersonal: false, manageExclusions: true } }));
  const scrolled: unknown[] = [];
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function scroll(this: Element, options?: boolean | ScrollIntoViewOptions) { scrolled.push([this.textContent, options]); };
  try {
    renderDetail();
    await pressStep("Sign in");
    assert.equal(document.activeElement?.textContent, "Accounts");
    assert.deepEqual(scrolled, [["Accounts", { block: "start" }]]);
    assert.ok(screen.queryByTestId("mcp-model-connect-dialog") === null);
  } finally {
    Element.prototype.scrollIntoView = scrollIntoView;
  }
});
