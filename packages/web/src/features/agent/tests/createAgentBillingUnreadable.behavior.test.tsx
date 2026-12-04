import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AGENT_LIMIT_REACHED_CODE, PRO_SEAT_ADD_FEATURE_FLAG_KEY, getCreatableRuntimeOptions } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { CreateAgentDialog } from "../CreateAgentDialog";
import { resetPaywallShownForTest } from "../../../analytics/paywall";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMachineStore } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { minimalRuntimeFormV2Response, RUNTIME_FORM_V2_MARKER } from "../../../../tests/helpers/runtimeFormV2";

/**
 * Create Agent when this viewer can't read billing (#triage:#614): a member's
 * GET /billing/subscription is refused, so billing stays null. The dialog then
 * has no numbers of its own and must not cap agents by the Pro plan's old
 * 10-agent figure: the server decides (seats under seat_v1, none for agents
 * under person_v2), and its refusal, if any, is what the member sees.
 */

configure({ asyncUtilTimeout: 5_000 });
/** Create Agent is a heavy dialog: on a cold, loaded CI runner one step can take several seconds. */
const SLOW = { timeout: 15_000 };

const originalGet = api.get;
const originalPost = api.post;
const originalServerState = useServerStore.getState();

/** A Pro server seen by a member: billing unreadable (null), `agents` agents already there. */
function seedMemberOnPro(agents: number) {
  useServerStore.setState({
    current: { id: "server-1", name: "Lumen Studio", slug: "lumen", avatarUrl: null, ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role: "member", createdAt: "2026-07-14T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => undefined,
  } as never);
  useMachineStore.setState({
    machines: [{ id: "machine-1", name: "Mac", description: null, status: "online", statusVersion: 1, apiKeyPrefix: null, runtimes: ["cursor"], hostname: "mac.local", os: "darwin", daemonVersion: "0.72.6", lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z" }],
  } as never);
  useChannelStore.setState({ channels: [] } as never);
  useAgentStore.setState({
    agents: Array.from({ length: agents }, (_, i) => ({ id: `agent-${String(i)}`, name: `bot${String(i)}`, displayName: `Bot ${String(i)}`, status: "active" })),
    loading: false,
  } as never);
  api.get = (async (url: string) => url.endsWith("/members")
    ? { data: [] }
    : url.endsWith("/runtime-options")
    ? { data: { context: "new_agent", machineId: "machine-1", options: getCreatableRuntimeOptions().filter((r) => r.id !== "grok").map((r) => ({ runtimeId: r.id, capabilityStatus: r.id === "cursor" ? "available" : "not_installed", admissionStatus: "available_for_new", admissionReason: null, current: false, availableForNew: true, manageableForCurrentAgent: false, canSelectInThisContext: r.id === "cursor", ...RUNTIME_FORM_V2_MARKER })) } }
    : minimalRuntimeFormV2Response(url) ?? { data: { models: [{ id: "auto", label: "Auto" }] } }) as never;
}

/** POST /agents answers with `answer` (thrown when it is an error). */
function stubCreate(answer: () => unknown): string[] {
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    if (url === "/agents") return { data: answer() };
    return { data: {} };
  }) as never;
  return posts;
}

function refusal(capacityLimit: Record<string, unknown>, error: string): never {
  throw Object.assign(new Error("Request failed with status code 403"), {
    response: { status: 403, data: { error, code: AGENT_LIMIT_REACHED_CODE, capacityLimit } },
  });
}

function renderCreateAgent() {
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog prefilledName="scout" onClose={() => undefined} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

const createButton = () => screen.getAllByRole("button").find((el) => (el.textContent ?? "").trim() === "Create");
const hasLimitNotice = () => [...document.querySelectorAll('[data-slot="banner"]')].some((el) => /limit reached/i.test(el.textContent ?? ""));

async function enabledCreate() {
  return waitFor(() => {
    const button = createButton();
    assert.ok(button && !(button as HTMLButtonElement).disabled, "Create stays enabled");
    return button;
  }, SLOW);
}

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  useServerStore.setState(originalServerState, true);
  useAuthStore.setState({ user: null } as never);
  resetServerFeatureFlagsForTests();
  resetPaywallShownForTest();
});

test("a member on Pro with 10 agents and unreadable billing: no client-side cap, the create goes to the server", async () => {
  seedMemberOnPro(10);
  const posts = stubCreate(() => ({ id: "agent-new", name: "scout" }));
  renderCreateAgent();

  const create = await enabledCreate();
  assert.equal(hasLimitNotice(), false, "no at-limit notice from the plan's figure");
  fireEvent.click(create);
  await waitFor(() => assert.ok(posts.includes("/agents"), "the create reaches the server"), SLOW);
});

test("a member's create the server refuses on an agent limit: the server's own message is shown", async () => {
  seedMemberOnPro(25);
  const message = "Agent limit reached (25/25 on Pro plan). Upgrade for more.";
  const posts = stubCreate(() => refusal({ limitType: "agent", limit: 25, usage: 25, nextUsage: 26, humans: 3, agents: 25, pricing: "seat_v1" }, message));
  renderCreateAgent();

  fireEvent.click(await enabledCreate());
  await waitFor(() => assert.ok(screen.getByText(message, { exact: false })), SLOW);
  assert.ok(posts.includes("/agents"));
  assert.equal(screen.queryByTestId("add-seats-dialog") === null, true, "an agent cap is not a seat: no Add seats");
});

test("a member's create the server refuses for seats (flag on): they ask an owner, with the refusal's numbers", async () => {
  seedMemberOnPro(12);
  setServerFeatureFlagForTests("server-1", PRO_SEAT_ADD_FEATURE_FLAG_KEY, true);
  stubCreate(() => refusal({ limitType: "universal", limit: 4, usage: 4.2, nextUsage: 4.3, humans: 3, agents: 12, pricing: "seat_v1" }, "Seat limit reached (4.2/4 on Pro plan). Upgrade for more."));
  renderCreateAgent();

  fireEvent.click(await enabledCreate());
  const dialog = await waitFor(() => screen.getByTestId("add-seats-dialog"), SLOW);
  // 3 people + 12 agents = 4.2 of 4 seats: one more agent needs 1 more seat, and only an owner adds it.
  const text = dialog.textContent ?? "";
  assert.match(text, /Creating scout needs 1 more seat/);
  assert.match(text, /All 4 seats on Lumen Studio are in use, and only an owner can add seats\./);
});

// Refusal shapes (#wg-ax:#13 P3 slice B1): the plan link follows the code, so a
// reworded sentence keeps it; an older Server's codeless sentence still gets it.
const viewPlans = () => screen.queryAllByText("View plans").length > 0;

test("a create refused with agent_limit_reached and a reworded sentence: the server's sentence with View plans", async () => {
  seedMemberOnPro(25);
  const message = "This server has no room for another agent.";
  stubCreate(() => refusal({ limitType: "agent", limit: 25, usage: 25, nextUsage: 26, humans: 3, agents: 25, pricing: "seat_v1" }, message));
  renderCreateAgent();

  fireEvent.click(await enabledCreate());
  await waitFor(() => assert.ok(screen.getByText(message, { exact: false })), SLOW);
  assert.equal(viewPlans(), true, "the code alone makes it a plan gate");
});

test("an older Server's codeless limit sentence still gets View plans; another refusal does not", async () => {
  seedMemberOnPro(25);
  let body: Record<string, unknown> = { error: "Agent limit reached (25/25 on Pro plan). Upgrade for more." };
  stubCreate(() => {
    throw Object.assign(new Error("Request failed with status code 400"), { response: { status: 400, data: body } });
  });
  renderCreateAgent();

  fireEvent.click(await enabledCreate());
  await waitFor(() => assert.ok(screen.getByText("Agent limit reached", { exact: false })), SLOW);
  assert.equal(viewPlans(), true);

  body = { error: "That agent name is already taken: choose another name.", code: "agent_name_taken" };
  fireEvent.click(await enabledCreate());
  await waitFor(() => assert.ok(screen.getByText("already taken", { exact: false })), SLOW);
  assert.equal(viewPlans(), false);
});
