import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import api from "../src/api/client";
import { AppUpgradeLinkRoute } from "../src/components/billing/AppUpgradeLinkRoute";
import UpgradeDialogHost from "../src/components/billing/UpgradeDialog";
import { setToastManager } from "../src/components/toastBridge";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";
import { useUpgradeDialogStore } from "../src/store/upgradeDialogStore";
import { APP_UPGRADE_ROUTE, appUpgradeExit } from "../src/utils/appUpgradeLink";
import { TestIntlProvider } from "./helpers/intl";

// Deck's upgrade link (task #30, Tenny; Deck side Gogo): a Free server's
// person opens /servers/<id>/upgrade?from=deck&return=<Deck address>. The
// server opens with its upgrade dialog naming Deck; an owner pays, anyone
// else asks an owner. Stripe returns to Raft (never to Deck); once the server
// is on Pro the page goes back to Deck. This deployment's Deck origins are
// stubbed as production's (VITE_APP_UPGRADE_RETURN_ORIGINS).
const SERVER_ID = "server-1";
const DECK = "https://deck.raft.build/servers/server-1?view=board";
const OWNER: ServerMember = { userId: "user-owner", name: "Ava", displayName: "Ava", role: "owner", email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
const OWNER_BILLING = { plan: "free", source: "server", usage: { humans: 2, agents: 1, universalSeats: 2 }, permissions: { canReadBillingSummary: true, canManageBilling: true } };

type Toast = { title: string; description?: string; type?: string };

function seed(role: ServerMember["role"], plan = "free") {
  const server = { id: SERVER_ID, slug: "acme", name: "Acme", plan, role, ownerId: OWNER.userId } as Server;
  // The server the link lands in is the current one by the time its layout (and the dialog) shows (ServerResolver).
  useServerStore.setState({
    servers: [server],
    current: server,
    members: [OWNER],
    billing: role === "owner" ? OWNER_BILLING as never : null,
    loadBilling: async () => {},
    loadMembers: async () => {},
  });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderAt(entry: string): { toasts: Toast[]; left: Array<{ url: string; replace: boolean }> } {
  const toasts: Toast[] = [];
  const left: Array<{ url: string; replace: boolean }> = [];
  setToastManager({ add: (toast) => { toasts.push({ title: toast.title, description: toast.description, type: toast.type }); } });
  vi.spyOn(appUpgradeExit, "leave").mockImplementation((url, options) => { left.push({ url, replace: options?.replace === true }); });
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path={APP_UPGRADE_ROUTE} element={<AppUpgradeLinkRoute />} />
          <Route path="/s/:serverSlug/*" element={<UpgradeDialogHost />} />
          <Route path="*" element={null} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return { toasts, left };
}

const link = (query: string) => `/servers/${SERVER_ID}/upgrade?${query}`;
const deckLink = link(`from=deck&return=${encodeURIComponent(DECK)}`);

beforeEach(() => {
  vi.stubEnv("VITE_APP_UPGRADE_RETURN_ORIGINS", "deck=https://deck.raft.build,https://deck-aws-dev.raft.build");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setToastManager(null);
  useUpgradeDialogStore.setState({ request: null });
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

test("an owner's link opens the server with the dialog naming Deck, and the checkout returns to Raft carrying Deck's address", async () => {
  seed("owner");
  const bodies: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    bodies.push({ url, body });
    return { data: url === "/billing/checkout" ? { url: "#stripe-checkout" } : null };
  });
  renderAt(deckLink);

  const dialog = await screen.findByTestId("upgrade-dialog");
  assert.equal(screen.getByTestId("location").textContent, "/s/acme", "into the server; the link's address is gone");
  assert.ok(within(dialog).getByText("Upgrade Acme to Pro to use Deck"));
  assert.ok(within(dialog).getByText("Deck is a Pro feature. Pro also lifts the Free limits on message history and external channels and raises the file upload limits."));
  const request = useUpgradeDialogStore.getState().request;
  assert.equal(request?.gate, "general");
  assert.equal(request?.source, "app:deck");
  assert.equal(request?.appReturn, DECK);

  const checkoutButton = await screen.findByTestId("upgrade-dialog-checkout");
  await waitFor(() => assert.ok(!checkoutButton.hasAttribute("disabled") && checkoutButton.getAttribute("aria-disabled") !== "true", "checkout ready"));
  await act(async () => { fireEvent.click(checkoutButton); });
  await waitFor(() => assert.ok(bodies.some((call) => call.url === "/billing/checkout")));
  const body = bodies.find((call) => call.url === "/billing/checkout")?.body as { successUrl: string; cancelUrl: string; openedFrom?: string };
  assert.equal(body.openedFrom, "app:deck", "checkout_started and the Stripe session count it as Deck's");
  for (const address of [body.successUrl, body.cancelUrl]) {
    const url = new URL(address);
    assert.equal(url.origin, window.location.origin, "Stripe comes back to Raft, never straight to Deck");
    assert.equal(url.searchParams.get("upgrade"), "general");
    assert.equal(url.searchParams.get("upgradeSource"), "app:deck");
    assert.equal(url.searchParams.get("upgradeAppReturn"), DECK);
  }
});

// Task #proj-commercial:#40: a checkout that closed an earlier open one (Raft
// Desktop leaves that page open in the browser) says the earlier page no longer works.
test("an owner whose checkout closed an earlier open one is told that page no longer works", async () => {
  seed("owner");
  vi.spyOn(api, "post").mockImplementation(async (url: string) => ({
    data: url === "/billing/checkout" ? { url: "#stripe-checkout", closedEarlierCheckout: true } : null,
  }));
  renderAt(deckLink);
  const checkoutButton = await screen.findByTestId("upgrade-dialog-checkout");
  await waitFor(() => assert.ok(!checkoutButton.hasAttribute("disabled") && checkoutButton.getAttribute("aria-disabled") !== "true", "checkout ready"));
  await act(async () => { fireEvent.click(checkoutButton); });
  const waiting = await screen.findByTestId("upgrade-dialog-waiting");
  assert.equal(
    within(waiting).getByTestId("upgrade-dialog-waiting-note").textContent,
    "The checkout page you opened before this one no longer works, so you can't pay twice. Pay on the one that just opened.",
  );
});

for (const role of ["admin", "member"] as const) {
  test(`a${role === "admin" ? "n" : ""} ${role}'s link opens the dialog that asks an owner, for Deck`, async () => {
    seed(role);
    vi.spyOn(api, "post").mockImplementation(async () => ({ data: null }));
    renderAt(deckLink);
    await waitFor(() => assert.ok(screen.getByTestId("upgrade-dialog-ask-owner")));
    assert.ok(screen.getByText("Upgrade Acme to Pro to use Deck"));
    assert.equal(
      (screen.getByTestId("upgrade-dialog-message") as HTMLTextAreaElement).value,
      "Could we upgrade Acme to Pro? I'd like to use Deck, and it needs Pro.",
    );
    assert.ok(screen.queryByTestId("upgrade-dialog-checkout") === null, "only an owner pays");
  });
}

test("a link to a server the person is not in says so and goes home, with no dialog", async () => {
  seed("owner");
  const { toasts, left } = renderAt(`/servers/server-other/upgrade?from=deck&return=${encodeURIComponent(DECK)}`);
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/"));
  assert.deepEqual(toasts, [{ title: "You're not a member of that server, so you can't upgrade it.", description: undefined, type: "warning" }]);
  assert.equal(useUpgradeDialogStore.getState().request, null);
  assert.deepEqual(left, []);
});

test("a server already on Pro goes straight back to Deck, or into the server without an address to go back to", async () => {
  seed("owner", "pro");
  const { left } = renderAt(deckLink);
  await waitFor(() => assert.deepEqual(left, [{ url: DECK, replace: true }]));
  assert.equal(useUpgradeDialogStore.getState().request, null, "nothing to pay");
  cleanup();
  vi.restoreAllMocks();

  seed("owner", "pro");
  const again = renderAt(link("from=deck"));
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/acme"));
  assert.deepEqual(again.left, []);
});

test("an address not on this deployment's Deck origin, or without an app, is never gone back to", async () => {
  for (const query of [
    `from=deck&return=${encodeURIComponent("https://evil.example/deck")}`,
    `from=deck&return=${encodeURIComponent("http://deck.raft.build/x")}`,
    `return=${encodeURIComponent(DECK)}`,
    `from=other&return=${encodeURIComponent(DECK)}`,
  ]) {
    seed("owner");
    renderAt(link(query));
    await screen.findByTestId("upgrade-dialog");
    const request = useUpgradeDialogStore.getState().request;
    assert.equal(request?.appReturn, undefined, query);
    if (query.startsWith("from=deck")) {
      assert.equal(request?.source, "app:deck", "still Deck's dialog");
    } else {
      assert.equal(request?.source, undefined, "an unknown app: the plain dialog");
      assert.ok(screen.getByText("Upgrade Acme to Pro"), query);
    }
    cleanup();
    vi.restoreAllMocks();
    useUpgradeDialogStore.setState({ request: null });
  }
});

test("back from Stripe paid, the page goes back to Deck once, and the address no longer carries it", async () => {
  seed("owner");
  const { toasts, left } = renderAt(`/s/acme/c/launch?upgrade=general&upgradeSource=app%3Adeck&upgradeAppReturn=${encodeURIComponent(DECK)}`);
  await waitFor(() => assert.equal(useUpgradeDialogStore.getState().request?.stage, "confirming"));
  assert.equal(useUpgradeDialogStore.getState().request?.appReturn, DECK);
  assert.equal(screen.getByTestId("location").textContent, "/s/acme/c/launch", "every return parameter dropped: a reload never leaves again");
  assert.deepEqual(left, [], "not before the plan is Pro");

  act(() => useServerStore.setState({ current: { ...useServerStore.getState().current!, plan: "pro" } }));
  await waitFor(() => assert.equal(toasts.length, 1));
  assert.equal(toasts[0]?.description, "You can use Deck with Acme now.");
  // Billing reloading after the plan changed renders the host again: still one way out.
  act(() => useServerStore.setState({ billing: { ...OWNER_BILLING, plan: "pro" } as never }));
  await act(async () => {});
  assert.deepEqual(left, [{ url: DECK, replace: false }]);
});

test("in Raft Desktop the page stays in its window: paid, or already on Pro, it doesn't leave for Deck", async () => {
  const bridged = globalThis as { raftDesktop?: unknown };
  bridged.raftDesktop = { isDesktop: true };
  try {
    seed("owner");
    const paid = renderAt(`/s/acme/c/launch?upgrade=general&upgradeSource=app%3Adeck&upgradeAppReturn=${encodeURIComponent(DECK)}`);
    await waitFor(() => assert.equal(useUpgradeDialogStore.getState().request?.stage, "confirming"));
    act(() => useServerStore.setState({ current: { ...useServerStore.getState().current!, plan: "pro" } }));
    await waitFor(() => assert.equal(paid.toasts.length, 1));
    assert.deepEqual(paid.left, []);
    cleanup();
    vi.restoreAllMocks();

    seed("owner", "pro");
    const already = renderAt(deckLink);
    await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/acme"));
    assert.deepEqual(already.left, []);
  } finally {
    delete bridged.raftDesktop;
  }
});

test("back from Stripe with an address that isn't Deck's, or not from Deck's dialog, the page stays in Raft", async () => {
  for (const search of [
    `upgrade=general&upgradeSource=app%3Adeck&upgradeAppReturn=${encodeURIComponent("https://evil.example/x")}`,
    `upgrade=general&upgradeSource=agent_card&upgradeAppReturn=${encodeURIComponent(DECK)}`,
    `upgrade=general&upgradeAppReturn=${encodeURIComponent(DECK)}`,
  ]) {
    seed("owner");
    const { toasts, left } = renderAt(`/s/acme/c/launch?${search}`);
    await waitFor(() => assert.equal(useUpgradeDialogStore.getState().request?.stage, "confirming"));
    assert.equal(useUpgradeDialogStore.getState().request?.appReturn, undefined, search);
    assert.equal(screen.getByTestId("location").textContent, "/s/acme/c/launch");
    act(() => useServerStore.setState({ current: { ...useServerStore.getState().current!, plan: "pro" } }));
    await waitFor(() => assert.equal(toasts.length, 1));
    assert.deepEqual(left, [], search);
    cleanup();
    vi.restoreAllMocks();
    useUpgradeDialogStore.setState({ request: null });
  }
});

test("back from a cancelled checkout, Deck's dialog reopens with its choices and still knows the way back", async () => {
  seed("owner");
  renderAt(`/s/acme/c/launch?upgrade=general&upgradeCanceled=1&upgradeSource=app%3Adeck&upgradeAppReturn=${encodeURIComponent(DECK)}`);
  const dialog = await screen.findByTestId("upgrade-dialog");
  assert.ok(within(dialog).getByText("Upgrade Acme to Pro to use Deck"));
  assert.equal(useUpgradeDialogStore.getState().request?.stage, "choose");
  assert.equal(useUpgradeDialogStore.getState().request?.appReturn, DECK);
});
