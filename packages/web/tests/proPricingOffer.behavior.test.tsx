import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../src/api/client";
import UpgradeDialogHost from "../src/components/billing/UpgradeDialog";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { BillingInfo, Server, ServerMember } from "../src/store/serverStore";
import { useUpgradeDialogStore } from "../src/store/upgradeDialogStore";
import { TestIntlProvider } from "./helpers/intl";

// Per-person pricing (task #proj-commercial:#35): the upgrade dialog quotes Pro
// from the pricing the server resolved. An owner reads it in billing; a member
// can't read billing, so the dialog asks GET /billing/pricing, and quotes nothing
// until it knows. Never a seat_v1 price on a guess.
const SERVER_ID = "server-1";
const OWNER: ServerMember = { userId: "user-owner", name: "Ava", displayName: "Ava", role: "owner", email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };

function seed(role: ServerMember["role"], billing: BillingInfo | null) {
  useServerStore.setState({
    current: { id: SERVER_ID, slug: "acme", name: "Acme", plan: "free", role, ownerId: OWNER.userId } as Server,
    members: [OWNER],
    billing,
    loadBilling: async () => {},
    loadMembers: async () => {},
  });
  resolveServerFeatureFlagsForTests(SERVER_ID);
  vi.spyOn(api, "post").mockImplementation(async () => ({ data: null }));
}

/** GET /billing/pricing answers once `answer` is called; other GETs answer nothing. */
function stubPricingRoute(): { asked: string[]; answer: (result: { pricing: string } | { status: number }) => void } {
  const asked: string[] = [];
  let settle: (result: { pricing: string } | { status: number }) => void = () => {};
  const pending = new Promise<{ pricing: string } | { status: number }>((resolve) => { settle = resolve; });
  vi.spyOn(api, "get").mockImplementation((async (url: string, config?: { headers?: Record<string, string> }) => {
    if (url !== "/billing/pricing") return { data: null };
    asked.push(config?.headers?.["X-Server-Id"] ?? "");
    const result = await pending;
    if ("status" in result) throw Object.assign(new Error("HTTP"), { response: { status: result.status } });
    return { data: result };
  }) as never);
  return { asked, answer: (result) => act(() => settle(result)) as unknown as void };
}

function openDialog() {
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/c/launch"]}>
        <UpgradeDialogHost />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  act(() => useUpgradeDialogStore.getState().open("history_30d", SERVER_ID));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useUpgradeDialogStore.setState({ request: null });
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

test("a member's dialog asks the server which pricing it is on, quotes nothing until then, then $17.60 per person", async () => {
  seed("member", null);
  const route = stubPricingRoute();
  openDialog();
  await waitFor(() => assert.ok(screen.getByTestId("upgrade-dialog-ask-owner")));
  assert.ok(screen.getByTestId("upgrade-dialog-seat-price-pending"), "no price before the answer");
  assert.ok(screen.queryByTestId("upgrade-dialog-seat-price") === null, "no price yet");
  assert.deepEqual(route.asked, [SERVER_ID]);

  route.answer({ pricing: "person_v2" });
  await waitFor(() => assert.equal(screen.getByTestId("upgrade-dialog-seat-price").textContent, "$17.60"));
});

test("a server without the pricing route predates per-person pricing: the member's dialog quotes seat_v1", async () => {
  seed("member", null);
  const route = stubPricingRoute();
  openDialog();
  await waitFor(() => assert.ok(screen.getByTestId("upgrade-dialog-seat-price-pending")));
  route.answer({ status: 404 });
  await waitFor(() => assert.equal(screen.getByTestId("upgrade-dialog-seat-price").textContent, "$8.80"));
});

test("a failed answer that isn't a 404 is asked once more; the member's dialog is priced by the second answer", async () => {
  seed("member", null);
  const asked: number[] = [];
  vi.spyOn(api, "get").mockImplementation((async (url: string) => {
    if (url !== "/billing/pricing") return { data: null };
    asked.push(asked.length + 1);
    if (asked.length === 1) throw Object.assign(new Error("HTTP"), { response: { status: 500 } });
    return { data: { pricing: "person_v2" } };
  }) as never);
  openDialog();
  await waitFor(() => assert.ok(screen.getByTestId("upgrade-dialog-seat-price-pending")));
  await waitFor(() => assert.equal(screen.getByTestId("upgrade-dialog-seat-price").textContent, "$17.60"), { timeout: 4_000 });
  assert.deepEqual(asked, [1, 2]);
});

test("an owner's dialog quotes from billing, without asking the pricing route", async () => {
  const billing = {
    plan: "free", displayName: "Free", serverPlan: "free", source: "server", pricing: "person_v2", stripeConfigured: true,
    capacity: { maxHumans: -1, maxAgents: -1, maxUniversalSeats: -1 },
    usage: { humans: 3, agents: 14, universalSeats: 3 },
    provisioned: { trialFreePackQuantity: 0, humans: 0, agents: 0, proPackQuantity: 0 },
    price: null, subscription: null,
    permissions: { canReadBillingSummary: true, canManageBilling: true },
  } as unknown as BillingInfo;
  seed("owner", billing);
  const route = stubPricingRoute();
  openDialog();
  await waitFor(() => assert.equal(screen.getByTestId("upgrade-dialog-seat-price").textContent, "$17.60"));
  assert.equal(screen.getByTestId("upgrade-dialog-total").textContent, "$633.60 / year");
  assert.deepEqual(route.asked, []);
});
