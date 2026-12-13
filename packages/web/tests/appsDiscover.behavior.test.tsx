import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { en } from "../src/i18n/messages/en";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { resetServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// The Apps page's Discover scope (PR 4 of the Apps redesign, R12, R15, R40,
// R41): the same card as Yours in its Discover variant; a card opens the
// App's details, where Add sits at the top right while the App isn't added;
// a card's own Add adds without them (a Raft App through its install
// confirmation, a connected service at once); "Recommended for {server}"
// tops it; a member has no Discover at all; a connected service not added
// has no Tools; Category and the search are the server's.

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const HERE = "server-1";
const LISTINGS = "/integrations/marketplace/listings";
const server: Server = {
  id: HERE,
  name: "Launch Server",
  avatarUrl: null,
  slug: "launch",
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "pro",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-06-25T00:00:00.000Z",
};

function setViewer(role: Server["role"]) {
  useAuthStore.setState({ user: { id: "user-1", email: "owner@example.com", name: "Owner", displayName: "Owner" }, loading: false, initialized: true } as never);
  const current = { ...server, role };
  useServerStore.setState({ servers: [current], current, members: [], loading: false } as never);
}

afterEach(() => {
  cleanup();
  Object.assign(api, originalApi);
  forgetMarketplaceRecords();
  resetServerFeatureFlagsForTests();
});

// A Raft App on the Marketplace (GET /integrations/marketplace), added here or not.
const raftApp = (id: string, name: string, fields: Record<string, unknown> = {}) => ({
  id,
  serverId: "publisher-server",
  clientId: `${id}-key`,
  appType: "third_party_global",
  publishStatus: "published",
  category: "Developer Tools",
  dataAccessSummary: null,
  publishRejectionReason: null,
  name,
  description: `${name} description.`,
  whenToUse: null,
  homepageUrl: `https://${id}.example.test`,
  returnUrl: `https://${id}.example.test/callback`,
  agentManifestUrl: null,
  allowedScopes: ["openid", "profile"],
  logoUrl: null,
  humanMarketplaceVisible: true,
  enableBot: false,
  createdByUserId: "user-9",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  official: false,
  purpose: "",
  installationId: null,
  installStatus: null,
  botGrant: null,
  installedAt: null,
  marketplaceInstallBadge: { kind: "none" },
  publisherName: null,
  publisherServerName: "Acme Studio",
  privateShared: false,
  appNotificationGroups: [],
  appNotificationEvents: [],
  appNotificationReviewPending: false,
  appNotificationPendingRevisionId: null,
  appNotificationPendingGroups: [],
  appNotificationPendingEvents: [],
  ...fields,
});

const RETRO = raftApp("retro", "Retro Board", { enableBot: true, bot: { offered: true, grant: null, handle: "retro" } });
const STAMP = raftApp("stamp", "Stamp", {
  official: true,
  publisherServerName: "Raft",
  installationId: "stamp-install",
  installStatus: "active",
  installedAt: "2026-10-01T00:00:00.000Z",
});

const appListing = (record: ReturnType<typeof raftApp>, category = "Developer Tools") => ({
  id: `app:${record.id}`,
  kind: "app",
  name: record.name,
  description: record.description,
  logoUrl: null,
  category,
  installBucket: "10_plus",
  publishedAt: "2026-10-01T00:00:00.000Z",
  installed: !!record.installedAt,
  publisherName: record.publisherServerName,
  app: record,
});

const serviceListing = (templateKey: string, name: string, publisherName: string | null, installed: boolean, category = "Productivity & Collaboration") => ({
  id: `mcp:${templateKey}`,
  kind: "mcp",
  templateKey,
  name,
  description: `${name} description.`,
  logoUrl: null,
  category,
  homepageUrl: `https://${templateKey}.example.test`,
  publisherName,
  installBucket: "100_plus",
  publishedAt: "2026-10-01T00:00:00.000Z",
  installed,
});

const LISTED = [
  appListing(STAMP),
  serviceListing("notion", "Notion", "Notion", true),
  serviceListing("linear", "Linear", "Linear", false),
  appListing(RETRO, "Communication"),
  serviceListing("postgres", "Postgres", null, false),
];

// GET /mcp/app-templates (App managers): Linear signs in with OAuth, Postgres takes an API key.
const TEMPLATES = [
  { key: "notion", authKind: "oauth", endpointUrl: "https://mcp.notion.example.test/mcp", oauthClientMode: "either" },
  { key: "linear", authKind: "oauth", endpointUrl: "https://mcp.linear.example.test/mcp", oauthClientMode: "either" },
  { key: "postgres", authKind: "headers", endpointUrl: "https://mcp.postgres.example.test/mcp", oauthClientMode: "either" },
];

// This Server's connected services (GET /mcp/apps): Notion, made from Raft's listing.
const NOTION_APP = {
  kind: "mcp",
  id: "notion-app",
  name: "Notion",
  description: "Notion description.",
  logoUrl: null,
  homepageUrl: null,
  category: "Productivity & Collaboration",
  distribution: "server_local",
  source: { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" },
  status: { health: "reachable", toolCount: 3, connectionCount: 1, actionNeeded: 0 },
};

/**
 * The Server's reads, the listings filtered by the request's category and
 * search as the server does; the list's requests are kept. Adding a
 * connected service (POST /mcp/apps) and a Raft App
 * (POST /integrations/marketplace/:id/install) answer as the server does.
 */
function serveDiscover({
  marketplace = [STAMP, RETRO] as unknown[],
  addService,
}: {
  marketplace?: unknown[];
  /** How POST /mcp/apps answers, when not at once with the made App. */
  addService?: () => Promise<unknown>;
} = {}) {
  const gets: string[] = [];
  const listingParams: Record<string, unknown>[] = [];
  const posts: { url: string; body: unknown }[] = [];
  api.get = (async (url: string, config?: { params?: Record<string, unknown> }) => {
    gets.push(url);
    if (url === LISTINGS) {
      const params = config?.params ?? {};
      // The scope's count reads the unfiltered total (with the default sort); the list's own reads are kept.
      if (!("sort" in params)) listingParams.push(params);
      const q = typeof params.q === "string" ? params.q.toLowerCase() : "";
      const items = LISTED
        .filter((listing) => !params.category || listing.category === params.category)
        .filter((listing) => !q || listing.name.toLowerCase().includes(q));
      return { data: { items, nextCursor: null, total: items.length } };
    }
    if (url === "/integrations/marketplace") return { data: marketplace };
    if (url === "/integrations/clients") return { data: [] };
    if (url === "/integrations/overview") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: [NOTION_APP] } };
    // How each listing's template signs in, which the add dialog reads before it asks anything.
    if (url === "/mcp/app-templates") return { data: { templates: TEMPLATES } };
    if (url === "/mcp/oauth/attempts/attempt-1") return { data: { attemptId: "attempt-1", status: "connected", connectionId: "conn-1" } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    if (url.startsWith("/mcp/apps/")) throw { response: { status: 404, data: { error: "not found" } } };
    // An installed App's notification choices, which its detail reads: none to show here.
    if (url.endsWith("/app-notifications")) throw { response: { status: 404, data: { error: "not found" } } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") return { data: { enabled: false } };
    posts.push({ url, body });
    if (url === "/mcp/apps") {
      if (addService) return addService();
      const templateKey = (body as { source: { templateKey: string } }).source.templateKey;
      const template = TEMPLATES.find((entry) => entry.key === templateKey)!;
      return { data: { id: `${templateKey}-app`, profile: { name: (body as { profile: { name: string } }).profile.name }, server: { authKind: template.authKind, endpointUrl: template.endpointUrl } } };
    }
    if (url === "/mcp/apps/linear-app/connections/oauth/start") return { data: { authorizationUrl: "https://linear.example.test/authorize", attemptId: "attempt-1", connectionId: "conn-1" } };
    return { data: {} };
  }) as typeof api.post;
  return { gets, listingParams, posts };
}

/** The page's router, for a link followed while the page is open. */
const router: { navigate: NavigateFunction | null; search: string } = { navigate: null, search: "" };

function RouterProbe() {
  const navigate = useNavigate();
  const { search } = useLocation();
  useEffect(() => {
    router.navigate = navigate;
    router.search = search;
  }, [navigate, search]);
  return null;
}

function renderApps(entry = "/s/launch/apps?tab=discover") {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <RouterProbe />
        <IntegrationsSection variant="page" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

/** Discover's cards once the listings are read. */
async function loadedDiscover(): Promise<HTMLElement> {
  const discover = await screen.findByTestId("connected-apps-marketplace-tab");
  await within(discover).findByTestId("connected-apps-marketplace-collection");
  return discover;
}

/** A card's cover button: the card itself, named after the App. */
const card = (discover: HTMLElement, name: string) => within(discover).getByRole("button", { name });
/** The card itself (its cover button's card), by the listing's id. */
const cardOf = (discover: HTMLElement, listingId: string) => within(discover).getByTestId(`apps-marketplace-row-${listingId}`);

/** The open detail: the Apps page's side panel, a region named after the App. */
async function openDetail(name: string): Promise<HTMLElement> {
  return screen.findByRole("region", { name });
}

test("a link's ?tab=discover opens Discover: every listing as the same card, Add on what isn't added, Added on what is", async () => {
  setViewer("owner");
  serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  assert.ok(screen.queryByTestId("connected-apps-yours-tab") === null);
  const collection = within(discover).getByTestId("connected-apps-marketplace-collection");
  assert.deepEqual(
    Array.from(collection.children).map((item) => item.getAttribute("data-testid")),
    ["app:stamp", "mcp:notion", "mcp:linear", "app:retro", "mcp:postgres"].map((id) => `apps-marketplace-row-${id}`),
  );
  // Added once this Server has it; Add, named after the App, otherwise.
  for (const id of ["app:stamp", "mcp:notion"]) {
    assert.ok(within(cardOf(discover, id)).getByTestId("app-card-added"), id);
    assert.ok(within(cardOf(discover, id)).queryByTestId("app-card-add") === null, id);
  }
  for (const name of ["Linear", "Retro Board", "Postgres"]) assert.ok(within(discover).getByRole("button", { name: `Add ${name}` }), name);
  // Who makes it, then how widely it is used; Raft's listing when no maker is named. No App type, no state.
  assert.equal(within(cardOf(discover, "mcp:linear")).getByTestId("app-card-source").textContent, "By Linear · 100+ servers");
  assert.equal(within(cardOf(discover, "mcp:postgres")).getByTestId("app-card-source").textContent, "Listed by Raft · 100+ servers");
  assert.ok(!/MCP|Raft App/u.test(collection.textContent ?? ""), collection.textContent ?? "");
  assert.ok(within(collection).queryByTestId("app-card-status") === null);
  assert.ok(within(collection).queryByTestId("app-card-attention-dot") === null);
});

test("a card opens the App's details first; a Raft App not added has Add at the top right, which opens the card's add confirmation over them", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();

  fireEvent.click(card(discover, "Retro Board"));
  const detail = await openDetail("Retro Board");
  assert.equal(probe.posts.length, 0, "opening the details adds nothing");
  // Add is in the head, before ×, named after the App.
  const actions = within(detail).getByTestId("connected-app-detail-actions");
  const add = within(actions).getByRole("button", { name: "Add Retro Board" });
  // What adding approves is in the same details, below.
  assert.ok(within(detail).getByTestId("connected-app-detail-add-approves"));

  // Add opens the one add confirmation (the card's, #wg-apps-ux:#24), over the details: it asks who can use it.
  fireEvent.click(add);
  const confirm = await screen.findByRole("dialog", { name: "Add Retro Board" });
  assert.equal(confirm.getAttribute("data-testid"), "apps-install-confirm");
  assert.ok(within(confirm).getByTestId("apps-install-agent-access"));
  assert.ok(within(confirm).getByTestId("app-add-approves"));
  // The details stay under it (hidden from assistive tech while the dialog is open).
  assert.ok(screen.getByRole("region", { name: "Retro Board", hidden: true }));
  assert.equal(probe.posts.length, 0, "opening it adds nothing");

  // Cancel goes back to the details, nothing added.
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));
  assert.ok(screen.getByRole("region", { name: "Retro Board" }));
  assert.equal(probe.posts.length, 0);

  // Its Add installs, for the agents picked there.
  fireEvent.click(within(within(screen.getByRole("region", { name: "Retro Board" })).getByTestId("connected-app-detail-actions")).getByRole("button", { name: "Add Retro Board" }));
  const again = await screen.findByTestId("apps-install-confirm");
  fireEvent.click(within(again).getByTestId("apps-install-agent-access-selected"));
  fireEvent.click(within(again).getByTestId("apps-install-confirm-add"));
  await waitFor(() => assert.deepEqual(probe.posts.map((post) => post.url), ["/integrations/marketplace/retro/install"]));
  assert.equal((probe.posts[0]!.body as { agentAccess?: string }).agentAccess, "selected");
  await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));
});

test("\"Also add @bot\" checked, Messages and Files say what its bot reads, in the details and in the add confirmation; unchecked, Can't see", async () => {
  setViewer("owner");
  serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  const note = (scope: HTMLElement, line: "messages" | "files") => within(scope).getByTestId(`connected-app-privacy-${line}-text`).textContent;
  const READS = "MessagesOnly in channels @retro is invited to, and DMs sent to it";
  const CANT = "MessagesCan’t see";

  fireEvent.click(card(discover, "Retro Board"));
  const detail = await openDetail("Retro Board");
  const sees = within(detail).getByTestId("connected-app-privacy-sees");
  // Checked as it opens: its bot joins with Add.
  assert.equal(note(sees, "messages"), READS);
  assert.equal(note(sees, "files"), "FilesOnly in channels @retro is invited to, and DMs sent to it");
  assert.equal(within(sees).getByTestId("connected-app-privacy-messages").getAttribute("data-yes"), "true");
  fireEvent.click(within(detail).getByTestId("connected-app-bot-install-checkbox"));
  await waitFor(() => assert.equal(note(sees, "messages"), CANT));
  assert.equal(note(sees, "files"), "FilesCan’t see");

  // The confirmation the details' Add opens keeps the choice, and its lines follow its own checkbox.
  fireEvent.click(within(within(detail).getByTestId("connected-app-detail-actions")).getByRole("button", { name: "Add Retro Board" }));
  const confirm = await screen.findByTestId("apps-install-confirm");
  const approves = within(confirm).getByTestId("app-add-approves");
  assert.equal(note(approves, "messages"), CANT);
  fireEvent.click(within(confirm).getByTestId("connected-app-bot-install-checkbox"));
  await waitFor(() => assert.equal(note(approves, "messages"), READS));
  assert.equal(within(approves).getByTestId("connected-app-privacy-files").getAttribute("data-yes"), "true");
});

test("one App's details at a time: another card, of any kind and on either scope, takes the panel; Back closes it", async () => {
  setViewer("owner");
  serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  // A Raft App's listing, then a connected service's: one panel, the second's.
  fireEvent.click(card(discover, "Retro Board"));
  await openDetail("Retro Board");
  await waitFor(() => assert.equal(router.search, "?marketplace_app=retro"));
  // Its card shows selected (the card names the App by its record id).
  const retroCard = () => discover.querySelector<HTMLElement>("[data-app-key='retro']");
  assert.ok(retroCard()?.hasAttribute("data-selected"), "its card shows selected");
  fireEvent.click(card(discover, "Linear"));
  await openDetail("Linear");
  assert.equal(screen.getAllByTestId("app-detail-panel").length, 1);
  assert.ok(screen.queryByRole("region", { name: "Retro Board" }) === null);
  assert.ok(!retroCard()?.hasAttribute("data-selected"));
  // It took the entry's place: Back closes it and goes back to the list, not to Retro Board.
  await act(async () => {
    await router.navigate?.(-1);
  });
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  // (The link's ?tab= left the address once applied.)
  assert.equal(router.search, "");

  // A listing, then Yours and an installed App's card: still one panel, the installed App's.
  fireEvent.click(card(await loadedDiscover(), "Retro Board"));
  await openDetail("Retro Board");
  fireEvent.click(screen.getByTestId("connected-apps-tab-yours"));
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  fireEvent.click(await within(yours).findByRole("button", { name: "Stamp" }));
  await openDetail("Stamp");
  assert.equal(screen.getAllByTestId("app-detail-panel").length, 1);
  assert.ok(screen.getByTestId("connected-app-installed-uninstall"));
});

test("an added Raft App's card opens its details with no Add", async () => {
  setViewer("owner");
  serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(card(discover, "Stamp"));
  const detail = await openDetail("Stamp");
  // Its head's actions are its website's (App detail v6), never an Add.
  assert.ok(within(detail).queryByRole("button", { name: "Add Stamp" }) === null);
  assert.ok(within(detail).getByRole("button", { name: "Remove Stamp" }));
});

test("a Raft App's card Add opens its install confirmation, not its details: what installing approves, its bot, then Add", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(within(discover).getByRole("button", { name: "Add Retro Board" }));
  const confirm = await screen.findByRole("dialog", { name: "Add Retro Board" });
  assert.equal(confirm.getAttribute("data-testid"), "apps-install-confirm");
  // No details: the confirmation alone, with the set installing approves and the bot's option.
  assert.ok(screen.queryByTestId("connected-app-detail-body") === null);
  assert.ok(within(confirm).getByText("Also add @retro to Launch Server"));
  assert.equal(probe.posts.length, 0, "opening it adds nothing");

  // Cancel closes it with nothing added.
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));
  assert.equal(probe.posts.length, 0);

  // Add installs exactly what it showed, the bot unchecked as the admin left it.
  fireEvent.click(within(discover).getByRole("button", { name: "Add Retro Board" }));
  const again = await screen.findByRole("dialog", { name: "Add Retro Board" });
  fireEvent.click(within(again).getByTestId("connected-app-bot-install-checkbox"));
  fireEvent.click(within(again).getByTestId("apps-install-confirm-add"));
  await waitFor(() => assert.deepEqual(probe.posts.map((post) => post.url), ["/integrations/marketplace/retro/install"]));
  assert.equal((probe.posts[0]!.body as { bot?: boolean }).bot, false);
  await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));
  // The card itself still opens the details, not the confirmation.
  fireEvent.click(card(discover, "Retro Board"));
  assert.ok(await openDetail("Retro Board"));
  assert.ok(screen.queryByTestId("apps-install-confirm") === null);
});

/** The sign-in popup is blocked here (jsdom has none): the dialog waits, and the result page's message ends the wait. */
async function signInConnects() {
  await act(async () => {
    const channel = new BroadcastChannel("raft-managed-mcp-oauth-result");
    channel.postMessage({ type: "raft-managed-mcp-oauth-result", attemptId: "attempt-1" });
    channel.close();
  });
}

test("a connected service's card Add opens Add {app}: who makes it and what it does, then Sign in makes it and signs its account in (v33 B1 add-notion)", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  const open = window.open;
  window.open = (() => null) as typeof window.open;
  try {
    renderApps();
    const discover = await loadedDiscover();
    fireEvent.click(within(discover).getByRole("button", { name: "Add Linear" }));
    const dialog = await screen.findByTestId("apps-add-service-dialog");
    assert.ok(within(dialog).getByText("Add Linear"));
    // Nothing is added before its sign-in.
    assert.equal(probe.posts.length, 0);
    assert.equal(within(dialog).getByTestId("apps-add-service-source").textContent, "By Linear · mcp.linear.example.test");
    assert.ok(within(dialog).getByText("Linear description."));
    // The Server flag mcp_personal_accounts is off here: a shared account, everyone's, so nothing to choose.
    assert.ok(within(dialog).queryByTestId("apps-add-service-account-type") === null);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Sign in with Linear" }));
    await waitFor(() => assert.deepEqual(probe.posts.map((post) => post.url), ["/mcp/apps", "/mcp/apps/linear-app/connections/oauth/start"]));
    assert.deepEqual((probe.posts[0]!.body as { source: unknown }).source, { kind: "template", templateKey: "linear" });
    assert.deepEqual(probe.posts[1]!.body, { name: "Linear", makeDefault: true, oauthClient: null });
    assert.ok(await within(dialog).findByTestId("apps-add-service-waiting"));
    await signInConnects();
    // Signed in: the dialog closes on the details of what was made, in the side panel, on Overview, its Accounts first.
    const detail = await screen.findByTestId("mcp-app-detail");
    assert.equal(detail.getAttribute("data-tab"), "overview");
    await waitFor(() => assert.ok(screen.queryByTestId("apps-add-service-dialog") === null));
    assert.ok(screen.queryByTestId("apps-discover-service-detail") === null);
  } finally {
    window.open = open;
  }
});

test("a connected service that takes an API key: its Add dialog's button is Add, and the key is entered on its page", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(within(discover).getByRole("button", { name: "Add Postgres" }));
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  fireEvent.click(await within(dialog).findByRole("button", { name: "Add" }));
  await waitFor(() => assert.deepEqual(probe.posts.map((post) => post.url), ["/mcp/apps"]));
  assert.equal((await screen.findByTestId("mcp-app-detail")).getAttribute("data-tab"), "overview");
  assert.ok(screen.queryByTestId("apps-add-service-dialog") === null);
});

test("a connected service not added: its details have who makes it, its Intro and Basic information, Add at the top right, and no Tools", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(card(discover, "Linear"));
  const detail = await openDetail("Linear");
  assert.equal(probe.posts.length, 0, "opening the details adds nothing");
  assert.ok(within(detail).getByTestId("apps-discover-service-detail"));
  assert.equal(within(detail).getByTestId("apps-discover-detail-source").textContent, "By Linear");
  assert.ok(within(detail).getByText("Linear description."));
  // App detail v6 (#wg-apps-ux:#27): Intro and Basic information, flat, as the installed detail's; no "Listed by" row.
  assert.ok(within(detail).getByText("Introduction"));
  assert.ok(within(detail).getByText("Basic information"));
  assert.equal(within(detail).getByTestId("connected-app-information-developer").textContent, "DeveloperLinear");
  assert.ok(within(detail).queryByText("Listed by") === null);
  // Its homepage is linked once, in the head, as the installed detail's (Basic information names its site).
  assert.equal(within(detail).getAllByRole("link", { name: /linear\.example\.test/u }).length, 1);
  // R40: no Tools before a sign-in, no "Try it" (the listing has no examples), no selling points.
  for (const absent of ["Tools", "Try it", "What it does in Raft"]) assert.ok(within(detail).queryByText(absent) === null, absent);
  assert.ok(!/MCP/u.test(detail.textContent ?? ""), detail.textContent ?? "");

  // Its Add, named after the App, opens the same Add dialog over the details; Cancel adds nothing and leaves them.
  fireEvent.click(within(within(detail).getByTestId("connected-app-detail-actions")).getByRole("button", { name: "Add Linear" }));
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  assert.ok(within(dialog).getByText("Add Linear"));
  fireEvent.click(within(dialog).getByTestId("apps-add-service-cancel"));
  await waitFor(() => assert.ok(screen.queryByTestId("apps-add-service-dialog") === null));
  assert.equal(probe.posts.length, 0);
  assert.ok(screen.getByTestId("apps-discover-service-detail"));
});

test("a connected service with no maker named says Raft listed it; an added one opens its details for an owner", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(card(discover, "Postgres"));
  const detail = await openDetail("Postgres");
  assert.equal(within(detail).getByTestId("apps-discover-detail-source").textContent, "Listed by Raft");
  // No maker named: Basic information says Raft is who it is from.
  assert.equal(within(detail).getByTestId("connected-app-information-developer").textContent, "DeveloperRaft");
  fireEvent.click(within(detail).getByRole("button", { name: "Close app detail" }));
  await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Postgres" }) === null));

  fireEvent.click(card(discover, "Notion"));
  assert.ok(await screen.findByTestId("mcp-app-detail"));
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
  assert.ok(probe.gets.includes("/mcp/apps/notion-app"), probe.gets.join(", "));
  assert.ok(screen.queryByTestId("apps-discover-service-detail") === null);
});

test("a member has no Discover: no scope switch, and a link's ?tab=discover opens Yours", async () => {
  setViewer("member");
  const probe = serveDiscover();
  renderApps();
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Stamp");
  assert.ok(screen.queryByTestId("connected-apps-marketplace-tab") === null);
  assert.ok(screen.queryByTestId("connected-apps-tabs") === null);
  assert.ok(screen.queryByTestId("connected-apps-scope-select") === null);
  assert.ok(screen.queryByTestId("connected-apps-tab-discover") === null);
  assert.ok(screen.queryByTestId("apps-recommended") === null);
  assert.ok(screen.queryByTestId("register-app-menu-trigger") === null);
  // Nothing of Discover is read for a member: no listings, not even their count.
  assert.ok(!probe.gets.includes(LISTINGS), probe.gets.join(", "));
  assert.equal(probe.posts.length, 0);
});

test("Discover's count is the listings' total, read once as the page opens: its answer counts even when it comes after the page's Apps", async () => {
  setViewer("owner");
  serveDiscover();
  // The count's read answers only once the page's own Apps have loaded, as on staging's e2e (5) (#triage:#741):
  // reading it again then dropped this answer, and the count (and the toolbar's fit with it) came a whole read late.
  const serve = api.get;
  const countReads: unknown[] = [];
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  api.get = (async (url: string, config?: { params?: Record<string, unknown> }) => {
    if (url === LISTINGS && config?.params && "sort" in config.params) {
      countReads.push(config.params);
      await held;
    }
    return serve(url, config);
  }) as typeof api.get;
  renderApps("/s/launch/apps");
  await screen.findByTestId("apps-page-count");
  await act(async () => {
    answer();
    await held;
  });
  await waitFor(() => assert.equal(screen.getByTestId("connected-apps-tab-discover-count").textContent, String(LISTED.length)));
  assert.equal(countReads.length, 1);
});

test("Discover's one filter is its Category, sent to the server; no Type, no Sort, no Source", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  for (const absent of ["apps-filter-type", "apps-filter-sort", "apps-filter-origin"]) assert.ok(screen.queryByTestId(absent) === null, absent);
  assert.deepEqual(probe.listingParams.at(-1), {});

  fireEvent.click(screen.getByRole("combobox", { name: en["settings.connectedApps.categoryAll"] }));
  const option = await screen.findByRole("option", { name: en["settings.connectedApps.categoryCommunication"] });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await waitFor(() => assert.deepEqual(probe.listingParams.at(-1), { category: "Communication" }));
  await waitFor(() => assert.deepEqual(
    Array.from(within(discover).getByTestId("connected-apps-marketplace-collection").children).map((item) => item.getAttribute("data-testid")),
    ["apps-marketplace-row-app:retro"],
  ));
  assert.ok(screen.getByTestId("apps-filter-clear-all"));
});

test("a search that matches nothing names it, and Clear all brings every listing back", async () => {
  setViewer("owner");
  const probe = serveDiscover();
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search connected apps" }), { target: { value: "calendar" } });
  const noMatch = await within(discover).findByTestId("apps-no-match", undefined, { timeout: 3_000 });
  assert.ok(within(noMatch).getByText("No marketplace apps match this view"));
  assert.ok(noMatch.textContent?.includes("“calendar”"), noMatch.textContent ?? "");
  assert.deepEqual(probe.listingParams.at(-1), { q: "calendar" });
  fireEvent.click(within(noMatch).getByTestId("apps-no-match-clear-all"));
  await waitFor(() => assert.equal(within(discover).getByTestId("connected-apps-marketplace-collection").children.length, LISTED.length));
});

test("Recommended for the Server tops Discover, as the same card: it opens the details, and its Add the install confirmation", async () => {
  setViewer("owner");
  const recommended = raftApp("stamp-official", "Stamp", { clientId: "stamp", official: true, serverId: "raft-official", publisherServerName: "Raft" });
  serveDiscover({ marketplace: [recommended, RETRO] });
  renderApps();
  const discover = await loadedDiscover();
  const section = await within(discover).findByTestId("apps-recommended");
  assert.ok(within(section).getByRole("heading", { name: "Recommended for Launch Server" }));
  assert.ok(within(discover).getByRole("heading", { name: "All apps" }));
  const stamp = within(section).getByTestId("apps-recommended-stamp");
  // No line that says why: who makes it, like every card.
  assert.equal(within(stamp).getByTestId("app-card-source").textContent, "By Raft");
  assert.ok(within(stamp).getByTestId("app-card-official"));
  fireEvent.click(within(stamp).getByRole("button", { name: "Add Stamp" }));
  assert.ok(await screen.findByRole("dialog", { name: "Add Stamp" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));
  fireEvent.click(within(stamp).getByRole("button", { name: "Stamp" }));
  assert.ok(await openDetail("Stamp"));

  // A search or a category hides it.
  fireEvent.click(screen.getByRole("button", { name: "Close app detail" }));
  await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Stamp" }) === null));
  fireEvent.change(screen.getByRole("searchbox", { name: "Search connected apps" }), { target: { value: "retro" } });
  await waitFor(() => assert.ok(within(discover).queryByTestId("apps-recommended") === null));

  // Yours no longer has it.
  fireEvent.click(screen.getByTestId("connected-apps-tab-yours"));
  await screen.findByTestId("connected-apps-yours-tab");
  assert.ok(screen.queryByTestId("apps-recommended") === null);
});

const ADD_REFUSED = "The service refused the template.";
const refused = { response: { status: 400, data: { error: ADD_REFUSED } } };

test("a connected service that can't be made says why in its Add dialog, and nowhere else", async () => {
  setViewer("owner");
  const probe = serveDiscover({ addService: () => Promise.reject(refused) });
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(within(discover).getByRole("button", { name: "Add Postgres" }));
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  fireEvent.click(await within(dialog).findByRole("button", { name: "Add" }));
  assert.equal((await within(dialog).findByTestId("apps-add-service-error")).textContent, ADD_REFUSED);
  assert.equal(probe.posts.length, 1);
  // Not in the page's banner, not on the card, and no details opened.
  assert.equal(screen.getAllByText(ADD_REFUSED).length, 1);
  assert.ok(within(cardOf(discover, "mcp:postgres")).queryByRole("alert") === null);
  assert.ok(screen.queryByTestId("mcp-app-detail") === null);
  // The button is back for another try.
  assert.equal((within(dialog).getByTestId("apps-add-service-submit") as HTMLButtonElement).disabled, false);
});

test("a Raft App added from its card's confirmation, then uninstalled: a link to it opens its details, not the old confirmation", async () => {
  setViewer("owner");
  const retro = { ...RETRO };
  const marketplace: unknown[] = [STAMP, retro];
  const probe = serveDiscover({ marketplace });
  const installed = { installationId: "retro-install", installStatus: "active", installedAt: "2026-11-01T00:00:00.000Z" };
  const notInstalled = { installationId: null, installStatus: null, installedAt: null };
  const post = api.post;
  api.post = (async (url: string, body?: unknown) => {
    const answer = await post(url, body);
    if (url === "/integrations/marketplace/retro/install") Object.assign(retro, installed);
    return answer;
  }) as typeof api.post;
  const deletes: string[] = [];
  api.delete = (async (url: string) => {
    deletes.push(url);
    return { data: {} };
  }) as typeof api.delete;
  const before = window.location.href;
  try {
    renderApps();
    const discover = await loadedDiscover();
    fireEvent.click(within(discover).getByRole("button", { name: "Add Retro Board" }));
    const confirm = await screen.findByRole("dialog", { name: "Add Retro Board" });
    fireEvent.click(within(confirm).getByTestId("apps-install-confirm-add"));
    await waitFor(() => assert.deepEqual(probe.posts.map((entry) => entry.url), ["/integrations/marketplace/retro/install"]));
    await waitFor(() => assert.ok(screen.queryByTestId("apps-install-confirm") === null));

    // Uninstalled from Yours' installed detail; meanwhile a link names it.
    fireEvent.click(screen.getByTestId("connected-apps-tab-yours"));
    const yours = await screen.findByTestId("connected-apps-yours-tab");
    fireEvent.click(await within(yours).findByRole("button", { name: "Retro Board" }));
    fireEvent.click(await screen.findByTestId("connected-app-installed-uninstall"));
    Object.assign(retro, notInstalled);
    fireEvent.click(await screen.findByTestId("connected-app-uninstall-confirm-button"));
    await waitFor(() => assert.deepEqual(deletes, ["/integrations/marketplace/retro/install"]));
    await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Retro Board" }) === null));

    // A link to it, followed once the lists are read again: it opens as its details.
    await act(async () => {
      await router.navigate?.("/s/launch/apps?marketplace_app=retro");
    });
    const detail = await openDetail("Retro Board");
    assert.ok(within(detail).getByTestId("connected-app-detail-body"));
    assert.ok(screen.queryByTestId("apps-install-confirm") === null);
  } finally {
    window.history.replaceState(null, "", before);
  }
});

test("added for Selected agents (the App suggests it): its installed details open on the agent list's dialog; uninstalling says the choice isn't kept", async () => {
  setViewer("owner");
  const agentsBefore = useAgentStore.getState().agents;
  useAgentStore.setState({
    agents: ["scout", "atlas"].map((id, index) => ({
      id, name: id, displayName: id[0]!.toUpperCase() + id.slice(1), avatarUrl: null, createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      creatorType: "user", creatorId: "user-1", creator: null, deletedAt: null,
    })),
  } as never);
  const retro: Record<string, unknown> = { ...RETRO, agentAccessDefault: "selected" };
  const probe = serveDiscover({ marketplace: [STAMP, retro] });
  const post = api.post;
  api.post = (async (url: string, body?: unknown) => {
    const answer = await post(url, body);
    if (url === "/integrations/marketplace/retro/install") {
      Object.assign(retro, {
        installationId: "retro-install", installStatus: "active", installedAt: "2026-11-01T00:00:00.000Z",
        agentAccess: { allAgents: false, mode: "selected", agentIds: [], exceptAgentIds: ["scout", "atlas"], turnedOff: [], switchableAgentIds: ["scout", "atlas"] },
      });
    }
    return answer;
  }) as typeof api.post;
  const before = window.location.href;
  // The Marketplace listing's App carries the suggestion too.
  const listed = LISTED.find((entry) => entry.id === "app:retro") as { app: Record<string, unknown> };
  listed.app = retro;
  try {
    renderApps();
    const discover = await loadedDiscover();
    fireEvent.click(within(discover).getByRole("button", { name: "Add Retro Board" }));
    const confirm = await screen.findByRole("dialog", { name: "Add Retro Board" });
    assert.equal(within(confirm).getByRole("radio", { name: /Selected agents/u }).getAttribute("aria-checked"), "true", "as the App suggests");
    fireEvent.click(within(confirm).getByTestId("apps-install-confirm-add"));
    await waitFor(() => assert.deepEqual(probe.posts.map((entry) => entry.url), ["/integrations/marketplace/retro/install"]));
    assert.equal((probe.posts[0]!.body as { agentAccess?: string }).agentAccess, "selected");
    // The details open with the agent list in its dialog over them (the details inert under it meanwhile).
    const list = await screen.findByRole("dialog", { name: "Choose agents for Retro Board" });
    assert.deepEqual(within(list).getAllByTestId(/^agent-access-switch-/u).map((item) => item.getAttribute("aria-checked")), ["false", "false"]);
    fireEvent.click(within(list).getByRole("button", { name: "Close" }));
    await waitFor(() => assert.ok(screen.queryByTestId("agent-access-dialog") === null));
    const detail = await openDetail("Retro Board");
    assert.equal(within(detail).getByTestId("agent-access-card").getAttribute("data-reach"), "selected");

    fireEvent.click(await screen.findByTestId("connected-app-installed-uninstall"));
    const uninstall = await screen.findByRole("dialog", { name: "Remove Retro Board from Launch Server?" });
    assert.match(uninstall.textContent ?? "", /Which agents can use it won’t be kept\./u);
  } finally {
    listed.app = RETRO;
    useAgentStore.setState({ agents: agentsBefore } as never);
    window.history.replaceState(null, "", before);
  }
});

test("while a connected service is being made its Add dialog can't close; once made, its page opens", async () => {
  setViewer("owner");
  let answer!: (value: unknown) => void;
  serveDiscover({ addService: () => new Promise((resolve) => { answer = resolve; }) });
  renderApps();
  const discover = await loadedDiscover();
  fireEvent.click(within(discover).getByRole("button", { name: "Add Postgres" }));
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  fireEvent.click(await within(dialog).findByRole("button", { name: "Add" }));
  await waitFor(() => assert.equal((within(dialog).getByTestId("apps-add-service-cancel") as HTMLButtonElement).disabled, true));
  fireEvent.keyDown(dialog, { key: "Escape" });
  assert.ok(screen.getByTestId("apps-add-service-dialog"));
  await act(async () => {
    answer({ data: { id: "postgres-app", profile: { name: "Postgres" }, server: { authKind: "headers", endpointUrl: "https://mcp.postgres.example.test/mcp" } } });
  });
  assert.equal((await screen.findByTestId("mcp-app-detail")).getAttribute("data-tab"), "overview");
  await waitFor(() => assert.ok(screen.queryByTestId("apps-add-service-dialog") === null));
});
