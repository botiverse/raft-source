import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AxiosError, AxiosHeaders } from "axios";
import { FEISHU_BRIDGE_FEATURE_FLAG_KEY, IM_BRIDGE_PROVIDER_USER_CAPABILITIES, SLACK_BRIDGE_FEATURE_FLAG_KEYS } from "@botiverse/raft-shared";
import type {
  ImBridgeChannelLinkResponse,
  ImBridgeChannelProvider,
  ImBridgeChannelStateResponse,
  ImBridgeLink,
  ImBridgeProviderEntry,
  ImBridgesOverviewResponse,
} from "@botiverse/raft-shared";

import api from "../../../api/client";
import { EditChannelDialog } from "../../channel/EditChannelDialog";
import { useChannelAuthorityStore, writeChannelAuthorityAnswers } from "../../../store/channelAuthorityStore";
import { nextPatchSeq } from "../../../store/channelDomain";
import { useAuthStore } from "../../../store/authStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { ChannelImBridgeRow } from "../im-bridges/ChannelImBridgeRow";
import { ImBridgeConnectionPage } from "../im-bridges/ImBridgeConnectionPage";
import type { ImBridgeShownChange } from "../im-bridges/ImBridgeConnectionPage";
import { ImBridgeProviderChooser } from "../im-bridges/ImBridgeProviderChooser";
import { ImBridgesOverviewPage } from "../im-bridges/ImBridgesOverviewPage";
import type { ImBridgesClient } from "../im-bridges/imBridgesApi";
import { useChannelStore } from "../../../store/channelStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// IM bridges as one feature (design v3): Settings › IM bridges (one page of connections
// and linked channels) here; channel settings' IM bridge row and dialog join it. One DOM file for the feature: what
// each role sees and can press is the screen itself.

const DESIGN = "11111111-1111-4111-8111-111111111111";
const OPS = "22222222-2222-4222-8222-222222222222";
const ADMIN = "33333333-3333-4333-8333-333333333333";
const REGISTRATION = "66666666-6666-4666-8666-666666666666";
const OTHER_REGISTRATION = "77777777-7777-4777-8777-777777777777";
const BINDING = "44444444-4444-4444-8444-444444444444";

function provider(id: "slack" | "feishu", overrides: Partial<ImBridgeProviderEntry> = {}): ImBridgeProviderEntry {
  return {
    id,
    displayName: id === "slack" ? "Slack" : "Feishu",
    enabled: true,
    canManage: true,
    capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id],
    connection: null,
    error: null,
    ...overrides,
  };
}

function link(overrides: Partial<ImBridgeLink> = {}): ImBridgeLink {
  return {
    provider: "feishu",
    raftChannelId: DESIGN,
    remoteConversation: { id: "oc_design", name: "Design group" },
    status: "syncing",
    reason: null,
    bindingId: BINDING,
    bindingEpoch: 3,
    ...overrides,
  };
}

function fakeClient(overview: () => ImBridgesOverviewResponse, overrides: Partial<ImBridgesClient> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const client: ImBridgesClient = {
    overview: async () => { calls.push(["overview"]); return overview(); },
    channelState: async () => { throw new Error("not used"); },
    conversations: async () => { throw new Error("not used"); },
    link: async (channelId, request) => { calls.push(["link", channelId, request]); return { outcome: "linked", waitingReason: null, link: null }; },
    unlink: async (channelId, seen) => { calls.push(["unlink", channelId, seen]); return { outcome: "unlinked", waitingReason: null, link: null }; },
    pause: async (channelId, seen) => { calls.push(["pause", channelId, seen]); return { outcome: "paused", waitingReason: null, link: null }; },
    resume: async (channelId, seen) => { calls.push(["resume", channelId, seen]); return { outcome: "resumed", waitingReason: null, link: null }; },
    stateFeishuGroupMsgApproval: async () => { throw new Error("not used"); },
    ...overrides,
  };
  return { client, calls };
}

function renderPage(client: ImBridgesClient, onConnectSlack: () => Promise<boolean> = async () => true) {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/settings/im-bridges"]}>
        <ImBridgesOverviewPage client={client} serverSlug="acme" oauthReturnError={null} onConnectSlack={onConnectSlack} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

/** A provider's section that tells the page which connection it shows, as the Feishu card does. */
function ShownSection({ onShownChange, epoch, registrationId = () => REGISTRATION }: {
  onShownChange: ImBridgeShownChange;
  epoch: () => number;
  registrationId?: () => string;
}) {
  // Once, as it is drawn: the page draws it afresh to read the connection again.
  const [shown] = useState(() => ({ registrationId: registrationId(), connectionEpoch: epoch() }));
  useEffect(() => {
    onShownChange(`${shown.registrationId}:${shown.connectionEpoch}`, shown);
  }, [onShownChange, shown]);
  return null;
}

function feishuConnected(overrides: Partial<NonNullable<ImBridgeProviderEntry["connection"]>> = {}): NonNullable<ImBridgeProviderEntry["connection"]> {
  return {
    state: "connected",
    accountName: "Acme Tech",
    health: { state: "healthy", reason: "healthy" },
    linkCount: 0,
    groupMsgStatement: null,
    registrationId: REGISTRATION,
    connectionEpoch: 1,
    ...overrides,
  };
}

beforeEach(() => {
  useChannelStore.setState({
    channels: [
      { id: DESIGN, name: "design", type: "channel" },
      { id: OPS, name: "ops", type: "channel" },
    ] as never,
  });
  useServerStore.setState({
    current: { id: "server-1", slug: "acme", name: "Acme", role: "admin" },
    members: [{ userId: ADMIN, name: "mia", displayName: "Mia", role: "admin" }],
  } as never);
});

afterEach(() => {
  cleanup();
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("an owner or admin sees each connection and every linked channel; Enable sends the same PUT again", async () => {
  const feishuConnection = {
    state: "connected" as const,
    accountName: "Acme Tech",
    health: { state: "healthy" as const, reason: "healthy" },
    linkCount: 2,
    groupMsgStatement: { byUserId: ADMIN, at: "2026-11-28T08:00:00.000Z" },
  };
  const { client, calls } = fakeClient(() => ({
    providers: [provider("slack"), provider("feishu", { connection: feishuConnection })],
    links: [
      link({}),
      link({ raftChannelId: OPS, remoteConversation: { id: "oc_ops", name: "Ops group" }, status: "pending", reason: "provisioning_preflight_pending", bindingId: "55555555-5555-4555-8555-555555555555" }),
    ],
  }));
  renderPage(client);

  const connection = await screen.findByTestId("im-bridges-connection-feishu");
  assert.match(connection.textContent ?? "", /Acme Tech/);
  assert.match(connection.textContent ?? "", /2 channels/);
  assert.match(connection.textContent ?? "", /confirmed by Mia/);

  // A syncing row has no badge; the pending one is Waiting to enable with its Enable.
  const design = screen.getByTestId(`im-bridge-link-${DESIGN}`);
  assert.ok(within(design).queryByTestId("im-bridge-link-badge") === null);
  const ops = screen.getByTestId(`im-bridge-link-${OPS}`);
  assert.equal(within(ops).getByTestId("im-bridge-link-badge").textContent, "Waiting to enable");
  fireEvent.click(within(ops).getByTestId("im-bridge-link-action-enable"));
  await waitFor(() => assert.ok(calls.some(([kind]) => kind === "link")));
  assert.deepEqual(calls.find(([kind]) => kind === "link"), ["link", OPS, { provider: "feishu", conversationId: "oc_ops" }]);
  // Read again after the change: the page shows the stored state.
  await waitFor(() => assert.equal(calls.filter(([kind]) => kind === "overview").length, 2));
});

test("a member reads the same rows with no buttons, and the reason says an owner or admin can fix it", async () => {
  const { client } = fakeClient(() => ({
    providers: [provider("feishu", {
      canManage: false,
      connection: { state: "connected", accountName: "Acme Tech", health: { state: "healthy", reason: "healthy" }, linkCount: 1, groupMsgStatement: null },
    })],
    links: [link({ remoteConversation: { id: "oc_design", name: null }, status: "paused", reason: "provider_bot_removed" })],
  }));
  renderPage(client);

  const row = await screen.findByTestId(`im-bridge-link-${DESIGN}`);
  assert.ok(screen.getByTestId("im-bridges-read-only"));
  assert.ok(within(row).queryByRole("button") === null);
  const reason = within(row).getByTestId("im-bridge-link-reason").textContent ?? "";
  // No group name for a member, and the suffix after the reason (its full stop dropped).
  assert.equal(reason, "The bot was removed from the Feishu group. Add it back, then resume · An owner or admin can fix it");
});

test("a provider whose state can't be read says so on its own row and lists none of its channels", async () => {
  const { client } = fakeClient(() => ({
    providers: [
      provider("slack", { connection: { state: "connected", accountName: "Acme Inc", health: { state: "healthy", reason: "healthy" }, linkCount: 0 } }),
      provider("feishu", { error: "unavailable" }),
    ],
    links: [],
  }));
  renderPage(client);

  const feishu = await screen.findByTestId("im-bridges-connection-feishu");
  assert.match(feishu.textContent ?? "", /Can't read Feishu's status/);
  assert.ok(screen.getByTestId("im-bridges-connection-slack"));
  // No linked channels: the section only offers Connect a channel (Slack is connected).
  const links = screen.getByTestId("im-bridges-links");
  assert.ok(within(links).queryAllByTestId(/^im-bridge-link-/).length === 0);
  assert.ok(within(links).getByTestId("im-bridges-connect-channel"));
});

test("a change refused as im_bridge_link_changed is read again and said once, never redone", async () => {
  const changed = new AxiosError("conflict", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 409,
    statusText: "Conflict",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { ok: false, code: "im_bridge_link_changed" },
  });
  let resumes = 0;
  const { client, calls } = fakeClient(() => ({
    providers: [provider("feishu", {
      connection: { state: "connected", accountName: "Acme Tech", health: { state: "healthy", reason: "healthy" }, linkCount: 1, groupMsgStatement: null },
    })],
    links: [link({ status: "paused", reason: "provider_bot_removed" })],
  }), {
    resume: async () => { resumes += 1; throw changed; },
  });
  renderPage(client);

  const row = await screen.findByTestId(`im-bridge-link-${DESIGN}`);
  fireEvent.click(within(row).getByTestId("im-bridge-link-action-resume"));
  assert.ok(await screen.findByTestId("im-bridges-notice-changed"));
  await waitFor(() => assert.equal(calls.filter(([kind]) => kind === "overview").length, 2));
  assert.equal(resumes, 1);
});

test("a change whose read afterwards fails says the state couldn't be loaded and holds the row until a read succeeds", async () => {
  const changed = new AxiosError("conflict", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 409,
    statusText: "Conflict",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { ok: false, code: "im_bridge_link_changed" },
  });
  let reads = 0;
  const shown = (): ImBridgesOverviewResponse => ({
    providers: [provider("feishu", {
      connection: { state: "connected", accountName: "Acme Tech", health: { state: "healthy", reason: "healthy" }, linkCount: 1, groupMsgStatement: null },
    })],
    links: [link({ status: "paused", reason: "provider_bot_removed" })],
  });
  const { client } = fakeClient(() => {
    reads += 1;
    if (reads === 2) throw new Error("offline");
    return shown();
  }, { resume: async () => { throw changed; } });
  renderPage(client);

  const row = await screen.findByTestId(`im-bridge-link-${DESIGN}`);
  fireEvent.click(within(row).getByTestId("im-bridge-link-action-resume"));
  const unread = await screen.findByTestId("im-bridges-notice-unread");
  assert.match(unread.textContent ?? "", /Someone just changed this channel's link, but the current link couldn't be loaded\./);
  assert.ok(screen.queryByTestId("im-bridges-notice-changed") === null);
  assert.equal((within(screen.getByTestId(`im-bridge-link-${DESIGN}`)).getByTestId("im-bridge-link-action-resume") as HTMLButtonElement).disabled, true);

  fireEvent.click(within(unread).getByRole("button", { name: "Try again" }));
  await waitFor(() => assert.ok(screen.queryByTestId("im-bridges-notice-unread") === null));
  assert.equal((within(screen.getByTestId(`im-bridge-link-${DESIGN}`)).getByTestId("im-bridge-link-action-resume") as HTMLButtonElement).disabled, false);
});

test("Enable's answer for a link still waiting stays on its row while that binding is pending", async () => {
  const pending = link({ raftChannelId: OPS, remoteConversation: { id: "oc_ops", name: "Ops group" }, status: "pending", reason: "provisioning_preflight_pending" });
  const { client } = fakeClient(() => ({
    providers: [provider("feishu", {
      connection: { state: "connected", accountName: "Acme Tech", health: { state: "healthy", reason: "healthy" }, linkCount: 1, groupMsgStatement: null },
    })],
    links: [pending],
  }), {
    link: async () => ({ outcome: "waiting", waitingReason: "bot_not_in_chat", link: pending }),
  });
  renderPage(client);

  const ops = await screen.findByTestId(`im-bridge-link-${OPS}`);
  fireEvent.click(within(ops).getByTestId("im-bridge-link-action-enable"));
  await waitFor(() => assert.match(
    within(screen.getByTestId(`im-bridge-link-${OPS}`)).getByTestId("im-bridge-link-reason").textContent ?? "",
    /Add the bot to the Feishu group/,
  ));
});

test("an owner or admin with nothing connected sees the providers they can connect", async () => {
  const { client } = fakeClient(() => ({ providers: [provider("slack"), provider("feishu")], links: [] }));
  renderPage(client);
  assert.ok(await screen.findByTestId("im-bridges-connectable-slack"));
  assert.ok(screen.getByTestId("im-bridges-connectable-feishu"));
  assert.ok(screen.queryByTestId("im-bridges-links") === null);
});

// Skeleton audit round 15 (#proj-raft-ui:#360): while the page reads, it is already drawn as it stays (the
// Connections heading on the busy page), its placeholder rows come only after 1 second, and the rows that answer
// take their place. No 160px spinner block to swap out.
test("while the page reads: the Connections heading at once, placeholder rows after 1 second, then the rows in their place", async () => {
  vi.useFakeTimers();
  try {
    let answer: (overview: ImBridgesOverviewResponse) => void = () => {};
    const { client } = fakeClient(() => ({ providers: [], links: [] }), {
      overview: () => new Promise<ImBridgesOverviewResponse>((resolve) => { answer = resolve; }),
    });
    renderPage(client);
    const page = screen.getByTestId("im-bridges-overview");
    assert.equal(page.getAttribute("aria-busy"), "true");
    const connections = screen.getByTestId("im-bridges-connections");
    assert.ok(within(connections).getByText("Connections"));
    assert.equal(screen.queryAllByTestId("im-bridges-overview-loading-row").length, 0, "nothing in the rows' place for the first second");
    assert.ok(page.querySelector(".min-h-40") === null, "no tall spinner block");

    act(() => { vi.advanceTimersByTime(1000); });
    const placeholders = screen.getAllByTestId("im-bridges-overview-loading-row");
    assert.equal(placeholders.length, 2);
    for (const row of placeholders) {
      assert.ok(row.hasAttribute("data-skeleton"));
      assert.ok(row.closest("[data-testid=im-bridges-connections]") === connections, "in the Connections section");
    }

    await act(async () => { answer({ providers: [provider("slack"), provider("feishu")], links: [] }); });
    // The same page and section, now with the rows that answered and nothing busy.
    assert.ok(screen.getByTestId("im-bridges-overview") === page, "the same page container stays");
    assert.equal(page.hasAttribute("aria-busy"), false);
    assert.equal(screen.queryAllByTestId("im-bridges-overview-loading-row").length, 0);
    assert.ok(within(connections).getByTestId("im-bridges-connectable-slack"));
    assert.ok(within(connections).getByTestId("im-bridges-connectable-feishu"));
  } finally {
    vi.useRealTimers();
  }
});

test("a Slack connect that didn't start says so under its row, and the button tries again", async () => {
  const { client } = fakeClient(() => ({ providers: [provider("slack"), provider("feishu")], links: [] }));
  let attempts = 0;
  renderPage(client, async () => { attempts += 1; return false; });
  const slack = await screen.findByTestId("im-bridges-connectable-slack");
  fireEvent.click(within(slack).getByRole("button", { name: "Connect" }));
  assert.ok(await within(slack).findByTestId("im-bridges-connectable-slack-failed"));
  fireEvent.click(within(slack).getByRole("button", { name: "Try again" }));
  await waitFor(() => assert.equal(attempts, 2));
});

test("the chooser never offers a provider whose state couldn't be read", async () => {
  render(
    <TestIntlProvider>
      <ImBridgeProviderChooser providers={[provider("slack", { error: "unavailable" }), provider("feishu")]} onContinue={async () => true} onClose={() => undefined} />
    </TestIntlProvider>,
  );
  const chooser = await screen.findByTestId("im-bridge-provider-chooser");
  const slack = within(chooser).getByRole("radio", { name: /Slack/ });
  assert.ok(slack.getAttribute("aria-disabled") === "true" || slack.hasAttribute("disabled"));
  assert.equal(within(chooser).getByRole("radio", { name: /Feishu/ }).getAttribute("aria-checked"), "true");
});

test("the Feishu statement is made for the connection the card shows; a refusal reads it again and asks again", async () => {
  let epoch = 1;
  const { client, calls } = fakeClient(() => ({
    providers: [provider("feishu", {
      connection: feishuConnected({ connectionEpoch: epoch }),
    })],
    links: [],
  }), {
    stateFeishuGroupMsgApproval: async (ref) => {
      calls.push(["statement", ref]);
      if (ref.connectionEpoch === 1) {
        // Someone reconnected meanwhile: the card, read again, shows epoch 2.
        epoch = 2;
        throw new AxiosError("conflict", "ERR_BAD_REQUEST", undefined, undefined, {
          status: 409,
          statusText: "Conflict",
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: { ok: false, code: "feishu_state_changed" },
        });
      }
      return { byUserId: ADMIN, at: "2026-12-08T00:00:00.000Z" };
    },
  });
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ImBridgeConnectionPage provider="feishu" client={client} connectionSection={(onShownChange) => <ShownSection onShownChange={onShownChange} epoch={() => epoch} />} />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  const card = await screen.findByTestId("im-bridge-feishu-statement");
  fireEvent.click(within(card).getByTestId("im-bridge-feishu-statement-approved"));
  await waitFor(() => assert.equal((within(card).getByTestId("im-bridge-feishu-statement-confirm") as HTMLButtonElement).disabled, false));
  fireEvent.click(within(card).getByTestId("im-bridge-feishu-statement-confirm"));
  // Consent starts over for the connection now shown (the section is drawn afresh for it).
  assert.ok(await screen.findByTestId("im-bridge-feishu-statement-error"));
  const confirm = () => screen.getByTestId("im-bridge-feishu-statement-confirm") as HTMLButtonElement;
  await waitFor(() => assert.equal(screen.getByTestId("im-bridge-feishu-statement-approved").getAttribute("aria-checked"), "false"));
  assert.equal(confirm().disabled, true);
  fireEvent.click(screen.getByTestId("im-bridge-feishu-statement-approved"));
  await waitFor(() => assert.equal(confirm().disabled, false));
  fireEvent.click(confirm());
  await waitFor(() => assert.equal(calls.filter(([kind]) => kind === "statement").length, 2));
  assert.deepEqual(calls.filter(([kind]) => kind === "statement").map(([, ref]) => (ref as { connectionEpoch: number }).connectionEpoch), [1, 2]);
});

test("a statement the server took is shown even when the read after it fails; one Try again reads and clears the warning", async () => {
  let reads = 0;
  const { client, calls } = fakeClient(() => {
    reads += 1;
    // 1: on open, 2: the card says what it shows, 3: after Confirm (fails), 4: Try again.
    if (reads === 3) throw new Error("offline");
    return {
      providers: [provider("feishu", {
        connection: feishuConnected({ groupMsgStatement: reads > 3 ? { byUserId: ADMIN, at: "2026-12-08T00:00:00.000Z" } : null }),
      })],
      links: [],
    };
  }, {
    stateFeishuGroupMsgApproval: async (ref) => { calls.push(["statement", ref]); return { byUserId: ADMIN, at: "2026-12-08T00:00:00.000Z" }; },
  });
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ImBridgeConnectionPage provider="feishu" client={client} connectionSection={(onShownChange) => <ShownSection onShownChange={onShownChange} epoch={() => 1} />} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const card = await screen.findByTestId("im-bridge-feishu-statement");
  fireEvent.click(within(card).getByTestId("im-bridge-feishu-statement-approved"));
  await waitFor(() => assert.equal((within(card).getByTestId("im-bridge-feishu-statement-confirm") as HTMLButtonElement).disabled, false));
  fireEvent.click(within(card).getByTestId("im-bridge-feishu-statement-confirm"));

  assert.match((await within(card).findByTestId("im-bridge-feishu-statement-made")).textContent ?? "", /Confirmed by Mia/);
  assert.ok(within(card).queryByTestId("im-bridge-feishu-statement-confirm") === null);
  // The failed read is said once, by the page; its Try again only reads, and clears it.
  const unchecked = await screen.findByTestId("im-bridge-connection-unchecked");
  assert.equal(screen.getAllByRole("button", { name: "Try again" }).length, 1);
  fireEvent.click(within(unchecked).getByRole("button", { name: "Try again" }));
  await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-connection-unchecked") === null));
  assert.equal(screen.queryAllByRole("button", { name: "Try again" }).length, 0);
  assert.match(screen.getByTestId("im-bridge-feishu-statement-made").textContent ?? "", /Confirmed by Mia/);
  assert.equal(calls.filter(([kind]) => kind === "statement").length, 1);
});

test("an overview of another Feishu connection than the card's shows none of its name or statement; Try again reads both", async () => {
  // The card shows a new app (another registration, the same company); the overview, read before it, the old one.
  let cardRegistration = REGISTRATION;
  let reads = 0;
  const { client } = fakeClient(() => {
    reads += 1;
    return {
      providers: [provider("feishu", {
        connection: feishuConnected({ registrationId: OTHER_REGISTRATION, groupMsgStatement: { byUserId: ADMIN, at: "2026-12-08T00:00:00.000Z" } }),
      })],
      links: [],
    };
  });
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ImBridgeConnectionPage
          provider="feishu"
          client={client}
          connectionSection={(onShownChange) => <ShownSection onShownChange={onShownChange} epoch={() => 1} registrationId={() => cardRegistration} />}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const unchecked = await screen.findByTestId("im-bridge-connection-unchecked");
  assert.match(unchecked.textContent ?? "", /Couldn't check the latest state of the Feishu connection/);
  assert.ok(screen.queryByTestId("im-bridge-feishu-statement") === null);
  assert.ok(screen.queryByText("Acme Tech") === null);

  // Try again draws the card afresh (it reads its connection again) and reads the page for what it then shows.
  cardRegistration = OTHER_REGISTRATION;
  const before = reads;
  fireEvent.click(within(unchecked).getByRole("button", { name: "Try again" }));
  assert.match((await screen.findByTestId("im-bridge-feishu-statement-made")).textContent ?? "", /Confirmed by Mia/);
  assert.ok(screen.getByText("Acme Tech"));
  assert.ok(screen.queryByTestId("im-bridge-connection-unchecked") === null);
  assert.ok(reads > before);
});

test("the Feishu card is told the overview's health only for the connection it shows", async () => {
  let cardRegistration = REGISTRATION;
  const given: Array<string | null> = [];
  const { client } = fakeClient(() => ({
    providers: [provider("feishu", {
      connection: feishuConnected({ registrationId: OTHER_REGISTRATION, state: "needs_attention", health: { state: "degraded", reason: "permission_missing" } }),
    })],
    links: [],
  }));
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ImBridgeConnectionPage
          provider="feishu"
          client={client}
          connectionSection={(onShownChange, healthReason) => {
            given.push(healthReason);
            return <ShownSection onShownChange={onShownChange} epoch={() => 1} registrationId={() => cardRegistration} />;
          }}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  // Another app's missing permission is never given to the card showing this one.
  const unchecked = await screen.findByTestId("im-bridge-connection-unchecked");
  assert.ok(!given.includes("permission_missing"));
  cardRegistration = OTHER_REGISTRATION;
  fireEvent.click(within(unchecked).getByRole("button", { name: "Try again" }));
  await waitFor(() => assert.equal(given.at(-1), "permission_missing"));
  assert.ok(screen.queryByTestId("im-bridge-connection-unchecked") === null);
});

test("a Feishu entry the overview couldn't read says Couldn't check, and Try again reads the page again", async () => {
  let reads = 0;
  const { client } = fakeClient(() => {
    reads += 1;
    // 1: on open, 2: the card says what it shows (both unavailable), 3: Try again.
    return {
      providers: [reads < 3 ? provider("feishu", { error: "unavailable" }) : provider("feishu", { connection: feishuConnected() })],
      links: [],
    };
  });
  let drawn = 0;
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ImBridgeConnectionPage
          provider="feishu"
          client={client}
          connectionSection={(onShownChange) => <ShownSection onShownChange={onShownChange} epoch={() => { drawn += 1; return 1; }} />}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const unchecked = await screen.findByTestId("im-bridge-connection-unchecked");
  assert.ok(screen.queryByTestId("im-bridge-feishu-statement") === null);
  fireEvent.click(within(unchecked).getByRole("button", { name: "Try again" }));
  assert.ok(await screen.findByTestId("im-bridge-feishu-statement"));
  assert.ok(screen.queryByTestId("im-bridge-connection-unchecked") === null);
  assert.equal(reads, 3);
  // The card isn't drawn again for a read of this page only.
  assert.equal(drawn, 1);
});

test("a member on a server with nothing connected sees who can connect", async () => {
  const { client } = fakeClient(() => ({ providers: [provider("slack", { canManage: false }), provider("feishu", { canManage: false })], links: [] }));
  renderPage(client);
  const empty = await screen.findByTestId("im-bridges-member-empty");
  assert.match(empty.textContent ?? "", /A server owner or admin can connect Slack or Feishu/);
});

// Channel settings › IM bridge row and its dialog (v3 §4).

function channelProvider(id: "slack" | "feishu", overrides: Partial<ImBridgeChannelProvider> = {}): ImBridgeChannelProvider {
  return {
    id,
    displayName: id === "slack" ? "Slack" : "Feishu",
    usable: true,
    unusableReason: null,
    attentionReason: null,
    accountName: id === "slack" ? "Acme Inc" : "Acme Tech",
    conversationsPath: `/api/channels/${DESIGN}/im-bridge/conversations?provider=${id}`,
    capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id],
    ...overrides,
  };
}

const NOT_CONNECTED = { usable: false, unusableReason: "not_connected" as const, accountName: null, conversationsPath: null };

function conflict(code: string, reason?: string) {
  return new AxiosError("conflict", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 409,
    statusText: "Conflict",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { ok: false, code, ...(reason ? { reason } : {}) },
  });
}

function fakeChannelClient(state: () => ImBridgeChannelStateResponse, overrides: Partial<ImBridgesClient> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const done = (outcome: ImBridgeChannelLinkResponse["outcome"]): ImBridgeChannelLinkResponse => ({ outcome, waitingReason: null, link: null });
  const client: ImBridgesClient = {
    overview: async () => { throw new Error("not used"); },
    channelState: async (channelId) => { calls.push(["channelState", channelId]); return state(); },
    conversations: async (channelId, id) => {
      calls.push(["conversations", channelId, id]);
      return {
        provider: id,
        conversations: [
          { id: "oc_design", name: "Design group", available: true, unavailableReason: null, current: false },
          { id: "oc_ops", name: "Ops group", available: true, unavailableReason: null, current: false },
          { id: "oc_sales", name: "Sales", available: false, unavailableReason: "linked_elsewhere", current: false },
        ],
      };
    },
    link: async (channelId, request) => { calls.push(["link", channelId, request]); return done("linked"); },
    unlink: async (channelId, seen) => { calls.push(["unlink", channelId, seen]); return done("unlinked"); },
    pause: async (channelId, seen) => { calls.push(["pause", channelId, seen]); return done("paused"); },
    resume: async (channelId, seen) => { calls.push(["resume", channelId, seen]); return done("resumed"); },
    stateFeishuGroupMsgApproval: async () => { throw new Error("not used"); },
    ...overrides,
  };
  return { client, calls };
}

function renderRow(client: ImBridgesClient, canManageHint = true) {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/design"]}>
        <ChannelImBridgeRow client={client} channelId={DESIGN} channelLabel="#design" canManageHint={canManageHint} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

const count = (calls: Array<[string, ...unknown[]]>, name: string) => calls.filter(([call]) => call === name).length;

test("an admin connects a channel: choose the group, Connect sends one PUT, and the row reads again", async () => {
  let current: ImBridgeLink | null = null;
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("slack", NOT_CONNECTED), channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        current = link({ remoteConversation: { id: "oc_ops", name: "Ops group" } });
        return { outcome: "linked", waitingReason: null, link: current };
      },
    },
  );
  renderRow(client);

  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "not-linked");
  fireEvent.click(within(row).getByTestId("channel-settings-im-bridge-open"));

  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  // Only one IM can be offered: no IM picker (v3 4.2).
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-provider") === null);
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  assert.match(dialog.textContent ?? "", /Only groups the bot is in are listed/);
  // A group linked to another channel can't be chosen, and says why.
  const sales = within(dialog).getByRole("radio", { name: /Sales/ });
  assert.ok(sales.getAttribute("aria-disabled") === "true" || sales.hasAttribute("disabled"));
  assert.match(dialog.textContent ?? "", /Connected to another channel/);
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));

  await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null));
  assert.deepEqual(calls.find(([call]) => call === "link"), ["link", DESIGN, { provider: "feishu", conversationId: "oc_ops" }]);
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "linked"));
  assert.match(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /Feishu · Ops group/);
  assert.equal(count(calls, "link"), 1);
});

test("saved but not syncing yet keeps the dialog open with what is missing, and Enable sends the same PUT again", async () => {
  const waiting = link({ remoteConversation: { id: "oc_ops", name: "Ops group" }, status: "pending", reason: "provisioning_preflight_pending" });
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        return { outcome: "waiting", waitingReason: "bot_not_in_chat", link: waiting };
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));

  const saved = await within(dialog).findByTestId("im-bridge-dialog-saved");
  assert.match(saved.textContent ?? "", /#design is connected to Ops group\. Add the bot to the Feishu group “Ops group”, then enable\./);
  // Only Close is left at the bottom.
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-submit") === null);
  fireEvent.click(within(saved).getByTestId("im-bridge-dialog-saved-enable"));
  await waitFor(() => assert.equal(count(calls, "link"), 2));
  assert.deepEqual(calls.filter(([call]) => call === "link")[1], ["link", DESIGN, { provider: "feishu", conversationId: "oc_ops" }]);
});

test("a connection that must be fixed first says so in the list's place, and nothing can be connected", async () => {
  const { client, calls } = fakeChannelClient(() => ({
    channelId: DESIGN,
    canManage: true,
    link: null,
    providers: [channelProvider("feishu", { usable: false, unusableReason: "needs_attention", attentionReason: "reauth_required", conversationsPath: null })],
  }));
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  const attention = await within(dialog).findByTestId("im-bridge-dialog-needs-attention");
  assert.match(attention.textContent ?? "", /Fix the Feishu connection to choose a group/);
  assert.ok(within(attention).getByRole("button", { name: "Open Feishu connection" }));
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, true);
  assert.equal(count(calls, "conversations"), 0);
});

test("a pause someone else beat is read again and said once, never redone", async () => {
  let current = link();
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      pause: async (channelId, seen) => {
        calls.push(["pause", channelId, seen]);
        current = link({ status: "paused", reason: "manager_paused", bindingEpoch: 4 });
        throw conflict("im_bridge_link_changed");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  // One IM offered: the title names it (Kirby d5d8de79).
  assert.match(dialog.textContent ?? "", /Change the Feishu group for #design/);
  fireEvent.click(await within(dialog).findByTestId("im-bridge-dialog-pause-resume"));

  await within(dialog).findByTestId("im-bridge-dialog-notice-changed");
  await waitFor(() => assert.equal(within(dialog).getByTestId("im-bridge-dialog-pause-resume").textContent, "Resume sync"));
  assert.deepEqual(calls.filter(([call]) => call === "pause"), [["pause", DESIGN, { bindingId: BINDING, bindingEpoch: 3 }]]);
  assert.equal(count(calls, "resume"), 0);
});

test("a member reads a linked channel's row with no buttons, and nothing when it isn't linked", async () => {
  const paused = link({ status: "paused", reason: "provider_bot_removed", remoteConversation: { id: "oc_design", name: null } });
  const { client } = fakeChannelClient(() => ({ channelId: DESIGN, canManage: false, link: paused, providers: [channelProvider("feishu", { conversationsPath: null })] }));
  renderRow(client, false);
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.querySelectorAll("button").length, 0);
  assert.equal(
    within(row).getByTestId("channel-settings-im-bridge-reason").textContent,
    "The bot was removed from the Feishu group. Add it back, then resume · An owner or admin can fix it",
  );
  cleanup();

  const { client: unlinked, calls } = fakeChannelClient(() => ({ channelId: DESIGN, canManage: false, link: null, providers: [channelProvider("feishu", { conversationsPath: null })] }));
  renderRow(unlinked, false);
  await waitFor(() => assert.equal(count(calls, "channelState"), 1));
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null);
});

test("with no IM connected yet, an admin is pointed to Settings › IM bridges", async () => {
  const { client } = fakeChannelClient(() => ({
    channelId: DESIGN,
    canManage: true,
    link: null,
    providers: [channelProvider("slack", NOT_CONNECTED), channelProvider("feishu", NOT_CONNECTED)],
  }));
  renderRow(client);
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "none-connected");
  assert.match(row.textContent ?? "", /Connect Slack or Feishu in Settings › IM bridges first\./);
  assert.equal(within(row).getByTestId("channel-settings-im-bridge-open").textContent, "Open settings");
});

test("Change to another group asks first, then sends one PUT naming the link shown, which it replaces", async () => {
  let current: ImBridgeLink | null = link();
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        current = link({ remoteConversation: { id: "oc_ops", name: "Ops group" }, bindingId: "77777777-7777-4777-8777-777777777777", bindingEpoch: 1 });
        return { outcome: "linked", waitingReason: null, link: current };
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));

  const confirm = await screen.findByTestId("im-bridge-dialog-replace-confirm");
  assert.match(document.body.textContent ?? "", /Disconnect “Design group” and connect “Ops group”\?/);
  assert.equal(count(calls, "unlink") + count(calls, "link"), 0);
  fireEvent.click(confirm);

  await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null));
  assert.deepEqual(
    calls.filter(([call]) => call === "unlink" || call === "link"),
    [["link", DESIGN, { provider: "feishu", conversationId: "oc_ops", replaces: { bindingId: BINDING, bindingEpoch: 3 } }]],
  );
  await waitFor(() => assert.match(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /Ops group/));
});

test("a change refused as im_bridge_link_changed reads the channel first, then says someone changed it, and sends nothing more (Kirby)", async () => {
  let current: ImBridgeLink | null = link();
  let readBack: (() => void) | null = null;
  const state = (): ImBridgeChannelStateResponse => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] });
  const { client, calls } = fakeChannelClient(state, {
    // After the refusal, the read back waits until the test lets it answer.
    channelState: async (channelId) => {
      calls.push(["channelState", channelId]);
      if (count(calls, "link") > 0) await new Promise<void>((resolve) => { readBack = resolve; });
      return state();
    },
    link: async (channelId, request) => {
      calls.push(["link", channelId, request]);
      // Someone else moved the channel to another group meanwhile.
      current = link({ remoteConversation: { id: "oc_design", name: "Design group" }, bindingEpoch: 5 });
      throw conflict("im_bridge_link_changed");
    },
  });
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  // Read back first: no sentence while the channel is being read again.
  await waitFor(() => assert.ok(readBack !== null));
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-changed") === null);
  readBack!();
  const notice = await within(dialog).findByTestId("im-bridge-dialog-notice-changed");
  assert.equal(notice.textContent, "Someone just changed this channel's link. Check the current link, then decide whether to change it.");
  assert.equal(count(calls, "link"), 1);
  assert.equal(count(calls, "unlink"), 0);
  // What was chosen is dropped: Save waits for a new choice.
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, true);
});

test("a change refused because the Feishu connection was just updated reads the channel, then asks to confirm its access (not \"someone changed it\"); Confirm access opens the connection (Kirby, #87)", async () => {
  const current: ImBridgeLink | null = link();
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        throw conflict("im_bridge_link_changed", "connection_changed");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  const notice = await within(dialog).findByTestId("im-bridge-dialog-notice-connection-changed");
  assert.match(notice.textContent ?? "", /The Feishu connection was just updated\. Confirm its access again before changing the link\./);
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-changed") === null);
  const reads = count(calls, "channelState");
  assert.ok(reads >= 2, "read again after the refusal");
  // The choice stays (the link is as it was), so the change can be made again once confirmed.
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, false);
  fireEvent.click(within(notice).getByTestId("im-bridge-dialog-confirm-access"));
  await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null), "off to the Feishu connection");
  assert.equal(count(calls, "link"), 1);
  assert.equal(count(calls, "unlink"), 0);
});

test("a change the server refuses leaves the link shown as it was: the failure is said, the new choice kept, and Save tries again", async () => {
  let current: ImBridgeLink | null = link();
  let links = 0;
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        links += 1;
        // A refusal with nothing to choose differently (the channel itself can't sync right now).
        if (links === 1) throw conflict("im_bridge_channel_unavailable");
        current = link({ remoteConversation: { id: "oc_ops", name: "Ops group" }, bindingEpoch: 1 });
        return { outcome: "linked", waitingReason: null, link: current };
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  await within(dialog).findByTestId("im-bridge-dialog-notice-failed");
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-changed") === null, "the link read back is the one shown: nothing changed");
  // Still linked to the group shown: Save, with the new group still chosen.
  const submit = within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement;
  await waitFor(() => assert.equal(submit.textContent, "Save"));
  assert.equal(submit.disabled, false);
  fireEvent.click(submit);
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
  await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null));
  assert.equal(count(calls, "unlink"), 0);
  assert.equal(count(calls, "link"), 2);
});

test("a group another channel took meanwhile: the list is read again and shows it taken, the sentence names it, and another must be chosen (Kirby, #87)", async () => {
  const current: ImBridgeLink | null = link();
  let taken = false;
  const base = fakeChannelClient(() => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }));
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      conversations: async (channelId, id) => {
        const answer = await base.client.conversations(channelId, id);
        calls.push(["conversations", channelId, id]);
        return !taken ? answer : {
          ...answer,
          conversations: answer.conversations.map((entry) => entry.id === "oc_ops" ? { ...entry, available: false, unavailableReason: "linked_elsewhere" as const } : entry),
        };
      },
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        taken = true;
        throw conflict("im_bridge_conversation_linked_elsewhere");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  const listed = count(calls, "conversations");
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  const notice = await within(dialog).findByTestId("im-bridge-dialog-notice-taken");
  assert.match(notice.textContent ?? "", /“Ops group” is already connected to another channel\. Choose another one\./);
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-failed") === null);
  await waitFor(() => assert.ok(count(calls, "conversations") > listed, "the list read again"));
  await waitFor(() => {
    const ops = within(dialog).getByRole("radio", { name: /Ops group/ });
    assert.ok(ops.getAttribute("aria-disabled") === "true" || ops.hasAttribute("disabled"));
  });
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, true, "another must be chosen");
  assert.equal(count(calls, "link"), 1);
  assert.equal(count(calls, "unlink"), 0);
});

test("a group this connection can't see or that isn't there: one sentence, never \"try again\", and another must be chosen (Kirby, #87)", async () => {
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: link(), providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        throw conflict("im_bridge_conversation_unavailable");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  const notice = await within(dialog).findByTestId("im-bridge-dialog-notice-unavailable");
  assert.match(notice.textContent ?? "", /This group can't be connected\. Choose another one\./);
  assert.doesNotMatch(dialog.textContent ?? "", /Try again in a moment/);
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, true);
  assert.equal(count(calls, "link"), 1);
});

test("after a taken group, choosing another drops the sentence about it and the taken one stays unselectable (peng c9338beb)", async () => {
  let taken = false;
  const base = fakeChannelClient(() => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("feishu")] }));
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("feishu")] }),
    {
      conversations: async (channelId, id) => {
        const answer = await base.client.conversations(channelId, id);
        calls.push(["conversations", channelId, id]);
        return !taken ? answer : {
          ...answer,
          conversations: answer.conversations.map((entry) => entry.id === "oc_ops" ? { ...entry, available: false, unavailableReason: "linked_elsewhere" as const } : entry),
        };
      },
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        taken = true;
        throw conflict("im_bridge_conversation_linked_elsewhere");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  await within(dialog).findByTestId("im-bridge-dialog-notice-taken");
  await waitFor(() => {
    const ops = within(dialog).getByRole("radio", { name: /Ops group/ });
    assert.ok(ops.getAttribute("aria-disabled") === "true" || ops.hasAttribute("disabled"));
  });

  fireEvent.click(within(dialog).getByRole("radio", { name: /Design group/ }));
  await waitFor(() => assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-taken") === null, "the sentence about the taken group is gone"));
  const ops = within(dialog).getByRole("radio", { name: /Ops group/ });
  assert.ok(ops.getAttribute("aria-disabled") === "true" || ops.hasAttribute("disabled"), "the taken group stays unselectable");
  await waitFor(() => assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, false));
});

test("Slack's conversation that can't be connected is a channel, not a group (Kirby 7f75d471, #87)", async () => {
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("slack")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        throw conflict("im_bridge_conversation_unavailable");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));

  const notice = await within(dialog).findByTestId("im-bridge-dialog-notice-unavailable");
  assert.match(notice.textContent ?? "", /This channel can't be connected\. Choose another one\./);
  assert.equal(count(calls, "link"), 1);

  // Another choice drops it (peng c9338beb); reverse: without a new choice it stays.
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-unavailable"));
  // The list is read again after the refusal: wait for it.
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Design group/ }));
  await waitFor(() => assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-unavailable") === null, "the notice about the refused channel is gone"));
  await waitFor(() => assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, false));
});

test("a replacement whose answer is lost while someone else disconnected the link: said as changed, the choice dropped (peng)", async () => {
  let current: ImBridgeLink | null = link();
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        // Another admin disconnected the link shown; this answer never arrives.
        current = null;
        throw new Error("reply lost");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  await within(dialog).findByTestId("im-bridge-dialog-notice-changed");
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-failed") === null);
  assert.equal((within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement).disabled, true, "the old choice is dropped");
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
  assert.equal(count(calls, "link"), 1);
});

test("a dialog whose own read says this viewer can't manage the channel offers nothing to change", async () => {
  let reads = 0;
  const { client } = fakeChannelClient(() => {
    reads += 1;
    return { channelId: DESIGN, canManage: reads === 1, link: link(), providers: [channelProvider("feishu", reads === 1 ? {} : { conversationsPath: null })] };
  });
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  assert.ok(await within(dialog).findByTestId("im-bridge-dialog-read-only"));
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-actions") === null);
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-submit") === null);
});

test("a replacement whose answer is lost reads again and shows the new group saved and waiting, with Enable", async () => {
  let current: ImBridgeLink | null = link();
  const { client, calls } = fakeChannelClient(
    () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] }),
    {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        current = link({ remoteConversation: { id: "oc_ops", name: "Ops group" }, status: "pending", reason: "bot_not_in_chat", bindingEpoch: 4 });
        throw new Error("reply lost");
      },
    },
  );
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));

  const saved = await within(dialog).findByTestId("im-bridge-dialog-saved");
  assert.match(saved.textContent ?? "", /#design is connected to Ops group\. Add the bot to the Feishu group “Ops group”, then enable\./);
  assert.ok(within(saved).getByTestId("im-bridge-dialog-saved-enable"));
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-submit") === null);
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-notice-changed") === null);
  // The row read again as well.
  await waitFor(() => assert.match(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /Ops group/));
  assert.equal(count(calls, "link"), 1);
});


async function openReviewDialogAndChooseOps(client: ImBridgesClient) {
  renderRow(client);
  fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  return dialog;
}

for (const originalProvider of ["feishu", "slack"] as const) {
  test("on the wire, changing a " + originalProvider + " link to a Feishu group is one PUT naming the link shown (peng)", async () => {
    const { createImBridgesClient } = await import("../im-bridges/imBridgesApi");
    let current = link({ provider: originalProvider, remoteConversation: originalProvider === "slack" ? {id: "C_INITIAL", name: "Old Slack channel"} : {id: "oc_design", name: "Design group"} });
    const getState = () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] });
    const choices = fakeChannelClient(getState);
    const writes: Array<[string, string, unknown]> = [];
    const client = createImBridgesClient({
      get: async (url) => {
        if (url === "/channels/" + DESIGN + "/im-bridge") return { data: getState() };
        assert.equal(url, "/channels/" + DESIGN + "/im-bridge/conversations?provider=feishu");
        return { data: await choices.client.conversations(DESIGN, "feishu") };
      },
      put: async (url, body) => {
        writes.push(["PUT", url, body]);
        current = link({bindingId: OTHER_REGISTRATION, bindingEpoch: 1, remoteConversation: {id: "oc_ops", name: "Ops group"}});
        return { data: { outcome: "linked", waitingReason: null, link: current } };
      },
      post: async (url, body) => { writes.push(["POST", url, body]); throw new Error("Unexpected POST"); },
      delete: async (url, body) => { writes.push(["DELETE", url, body]); throw new Error("Unexpected DELETE"); },
    });
    await openReviewDialogAndChooseOps(client);
    assert.deepEqual(writes, []);
    fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
    await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null));
    assert.deepEqual(writes, [["PUT", "/channels/" + DESIGN + "/im-bridge", { provider: "feishu", conversationId: "oc_ops", replaces: { bindingId: BINDING, bindingEpoch: 3 } }]]);
  });
}

for (const originallyLinked of [false, true]) {
  test("a lost answer whose read back finds no link: a change if there was one, else the failure and Connect again (peng), linked before = " + originallyLinked, async () => {
    let current: ImBridgeLink | null = originallyLinked ? link() : null;
    let readsAfterPut = 0;
    const getState = () => ({ channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu")] });
    const { client, calls } = fakeChannelClient(getState, {
      channelState: async () => {
        if (count(calls, "link") > 0) readsAfterPut += 1;
        return getState();
      },
      link: async (channelId, body) => {
        calls.push(["link", channelId, body]);
        // Another manager removed the original link by the time this client reads the channel.
        current = null;
        throw new Error("Connection closed before the reply");
      },
    });
    const dialog = await openReviewDialogAndChooseOps(client);
    if (originallyLinked) fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
    const submit = within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement;
    await waitFor(() => {
      assert.ok(readsAfterPut >= 2, "both row and dialog finished their reads");
      assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked");
      assert.ok(screen.getByTestId("im-bridge-link-dialog") === dialog);
      assert.ok(submit.isConnected);
      assert.equal(submit.textContent, "Connect");
      assert.ok(within(dialog).queryByTestId("im-bridge-dialog-replace-confirm") === null);
    });
    const result = {
      changed: Boolean(within(dialog).queryByTestId("im-bridge-dialog-notice-changed")),
      failed: Boolean(within(dialog).queryByTestId("im-bridge-dialog-notice-failed")),
      connectEnabled: !submit.disabled,
      writes: calls.filter(([kind]) => kind === "link" || kind === "unlink").length,
    };
    assert.deepEqual(result, {changed: originallyLinked, failed: !originallyLinked, connectEnabled: !originallyLinked, writes: 1});
  });
}

test("the Feishu connection notice and Confirm access follow the IM chosen: gone once Slack is chosen (peng, Kirby)", async () => {
  const current = link();
  const { client, calls } = fakeChannelClient(() => ({
    channelId: DESIGN, canManage: true, link: current, providers: [channelProvider("feishu"), channelProvider("slack")],
  }), {
    link: async (channelId, request) => {
      calls.push(["link", channelId, request]);
      throw conflict("im_bridge_link_changed", "connection_changed");
    },
  });
  const dialog = await openReviewDialogAndChooseOps(client);
  fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
  await within(dialog).findByTestId("im-bridge-dialog-confirm-access");
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-provider"));
  const slackItem = await screen.findByRole("option", { name: /Slack/ });
  fireEvent.pointerDown(slackItem, { pointerType: "mouse" });
  fireEvent.click(slackItem);
  await waitFor(() => assert.match(within(dialog).getByTestId("im-bridge-dialog-provider").textContent ?? "", /Slack/));
  assert.equal(count(calls, "link"), 1);
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-confirm-access") === null, "Slack has no Feishu access confirmation to complete");
});

test("Confirm access from channel settings opens the Feishu connection at its statement, scrolled to and focused once drawn (peng, Kirby)", async () => {
  const {Route, Routes, useLocation} = await import("react-router-dom");
  const {client} = fakeChannelClient(() => ({
    channelId: DESIGN, canManage: true, link: link(), providers: [channelProvider("feishu")],
  }), {
    link: async () => { throw conflict("im_bridge_link_changed", "connection_changed"); },
    overview: async () => ({providers: [provider("feishu", {connection: feishuConnected()})], links: []}),
  });
  const scrolled: Element[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () { scrolled.push(this); };
  function CurrentPath() {
    const location = useLocation();
    return <output data-testid="review-current-path">{location.pathname}{location.search}{location.hash}</output>;
  }
  try {
    render(<TestIntlProvider><MemoryRouter initialEntries={["/s/acme/channel/design"]}>
      <CurrentPath/>
      <Routes>
        <Route path="/s/acme/channel/design" element={<ChannelImBridgeRow client={client} channelId={DESIGN} channelLabel="#design" canManageHint/>}/>
        <Route path="/s/acme/settings/im-bridges/feishu" element={<ImBridgeConnectionPage provider="feishu" client={client} connectionSection={onChange => <ShownSection onShownChange={onChange} epoch={() => 1}/>} />}/>
      </Routes>
    </MemoryRouter></TestIntlProvider>);
    fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
    const dialog = await screen.findByTestId("im-bridge-link-dialog");
    fireEvent.click(await within(dialog).findByRole("radio", {name: /Ops group/}));
    fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
    fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
    fireEvent.click(await within(dialog).findByRole("button", {name: "Confirm access"}));
    const section = await screen.findByTestId("im-bridge-feishu-statement");
    const path = screen.getByTestId("review-current-path").textContent ?? "";
    const hash = path.includes("#") ? path.split("#")[1] : "";
    const anchored = hash.length > 0 && section.contains(document.getElementById(hash));
    assert.ok(anchored || scrolled.some(el => section.contains(el)) || section.contains(document.activeElement),
      "Opened " + path + " with no section target, focus or scroll to the permission statement");
    // Not only addressed: scrolled to, and its title focused.
    await waitFor(() => assert.equal(document.activeElement?.id, "im-bridge-feishu-statement"));
    assert.ok(scrolled.some((element) => element.id === "im-bridge-feishu-statement"));
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

test("Confirm access from Settings › IM bridges opens the Feishu connection at its statement too, focused once drawn (peng, Kirby)", async () => {
  const { Route, Routes, useLocation } = await import("react-router-dom");
  const { client } = fakeChannelClient(() => ({
    channelId: DESIGN, canManage: true, link: link(), providers: [channelProvider("feishu")],
  }), {
    link: async () => { throw conflict("im_bridge_link_changed", "connection_changed"); },
    overview: async () => ({ providers: [provider("feishu", { connection: feishuConnected() })], links: [link()] }),
  });
  const scrolled: Element[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () { scrolled.push(this); };
  function CurrentPath() {
    const location = useLocation();
    return <output data-testid="current-path">{location.pathname}{location.hash}</output>;
  }
  try {
    render(<TestIntlProvider><MemoryRouter initialEntries={["/s/acme/settings/im-bridges"]}>
      <CurrentPath />
      <Routes>
        <Route path="/s/acme/settings/im-bridges" element={<ImBridgesOverviewPage client={client} serverSlug="acme" oauthReturnError={null} onConnectSlack={async () => true} />} />
        <Route path="/s/acme/settings/im-bridges/feishu" element={<ImBridgeConnectionPage provider="feishu" client={client} connectionSection={(onChange) => <ShownSection onShownChange={onChange} epoch={() => 1} />} />} />
      </Routes>
    </MemoryRouter></TestIntlProvider>);
    const row = await screen.findByTestId(`im-bridge-link-${DESIGN}`);
    fireEvent.click(within(row).getByTestId("im-bridge-link-menu"));
    const change = await screen.findByRole("menuitem", { name: /Change/ });
    fireEvent.click(change);
    const dialog = await screen.findByTestId("im-bridge-link-dialog");
    fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
    fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
    fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
    fireEvent.click(await within(dialog).findByTestId("im-bridge-dialog-confirm-access"));

    await waitFor(() => assert.equal(screen.getByTestId("current-path").textContent, "/s/acme/settings/im-bridges/feishu#im-bridge-feishu-statement"));
    await screen.findByTestId("im-bridge-feishu-statement");
    await waitFor(() => assert.equal(document.activeElement?.id, "im-bridge-feishu-statement"));
    assert.ok(scrolled.some((element) => element.id === "im-bridge-feishu-statement"));
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

for (const providerId of ["slack", "feishu"] as const) {
  for (const locale of ["en", "zh-cn"] as const) {
    for (const refusal of ["taken", "unavailable"] as const) {
      test(`reviewer choice recovery: ${providerId} ${locale} ${refusal}`, async () => {
        const { loadLocaleMessagesComplete } = await import("../../../i18n/messages");
        await loadLocaleMessagesComplete(locale);
        const original = link({provider: providerId, remoteConversation: {id: "original", name: "original"}});
        const targetId = providerId === "slack" ? "C_OPS" : "oc_ops";
        const nextId = providerId === "slack" ? "C_PLANNING" : "oc_planning";
        const label = providerId === "slack" ? "#review-ops" : "review-ops";
        const noun = locale === "en" ? (providerId === "slack" ? "channel" : "group") : (providerId === "slack" ? "频道" : "群");
        const expectedMessage = refusal === "taken"
          ? (locale === "en" ? `“${label}” is already connected to another channel. Choose another one.` : `「${label}」已经连到别的频道了，换一个吧。`)
          : (locale === "en" ? `This ${noun} can't be connected. Choose another one.` : `这个${noun}连不上，换一个吧。`);
        const writes: Array<[string, unknown]> = [];
        let current = original;
        let readsAfterRefusal = 0;
        const { client } = fakeChannelClient(
          () => ({channelId: DESIGN, canManage: true, link: current, providers: [channelProvider(providerId)]}),
          {
            conversations: async () => {
              const afterRefusal = writes.length > 0;
              if (afterRefusal) readsAfterRefusal++;
              const offered = [
                { id: nextId, name: "review-planning", available: true, current: false, unavailableReason: null },
              ];
              const tried = {
                id: targetId, name: "review-ops", available: !afterRefusal, current: false,
                unavailableReason: afterRefusal && refusal === "taken" ? "linked_elsewhere" as const : null,
              };
              return {provider: providerId, conversations: afterRefusal && refusal === "unavailable" ? offered : [tried, ...offered]};
            },
            link: async (channelId, request) => {
              writes.push([channelId, request]);
              if (request.conversationId === targetId) {
                throw conflict(refusal === "taken" ? "im_bridge_conversation_linked_elsewhere" : "im_bridge_conversation_unavailable");
              }
              assert.equal(request.conversationId, nextId);
              current = link({provider: providerId, remoteConversation: {id: nextId, name: "review-planning"}, bindingId: OTHER_REGISTRATION, bindingEpoch: 1});
              return {outcome: "linked", waitingReason: null, link: current};
            },
            unlink: async () => { throw new Error("Unexpected DELETE"); },
          },
        );
        render(<TestIntlProvider locale={locale}><MemoryRouter initialEntries={["/s/acme/channel/design"]}>
          <ChannelImBridgeRow client={client} channelId={DESIGN} channelLabel="#design" canManageHint />
        </MemoryRouter></TestIntlProvider>);
        fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
        const dialog = await screen.findByTestId("im-bridge-link-dialog");
        fireEvent.click(await within(dialog).findByRole("radio", {name: /review-ops/}));
        const submit = within(dialog).getByTestId("im-bridge-dialog-submit") as HTMLButtonElement;
        fireEvent.click(submit);
        fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
        const notice = await within(dialog).findByTestId(`im-bridge-dialog-notice-${refusal}`);
        const displayedMessage = notice.textContent;
        const next = await within(dialog).findByRole("radio", {name: /review-planning/});
        await waitFor(() => assert.ok(readsAfterRefusal > 0));
        assert.ok(submit.disabled);
        const refused = within(dialog).queryByRole("radio", {name: /review-ops/});
        if (refusal === "taken") assert.ok(refused && (refused.hasAttribute("disabled") || refused.getAttribute("aria-disabled") === "true"));
        else assert.ok(refused === null);
        assert.equal(writes.length, 1);
        fireEvent.click(next);
        const messageAfterChoosingAlternative = within(dialog).queryByTestId(`im-bridge-dialog-notice-${refusal}`)?.textContent ?? null;
        fireEvent.click(submit);
        fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
        await waitFor(() => assert.ok(screen.queryByTestId("im-bridge-link-dialog") === null));
        assert.match(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /review-planning/);
        const replaces = {bindingId: original.bindingId, bindingEpoch: original.bindingEpoch};
        assert.deepEqual(writes, [
          [DESIGN, {provider: providerId, conversationId: targetId, replaces}],
          [DESIGN, {provider: providerId, conversationId: nextId, replaces}],
        ]);
        assert.equal(messageAfterChoosingAlternative, null, "The previous warning is still shown for a newly selected destination that connected successfully");
        assert.equal(displayedMessage, expectedMessage);
      });
    }
  }
}

for (const refusal of ["unavailable", "taken"] as const) {
  test("reviewer choice recovery: switching IM after " + refusal, async () => {
    const {client, calls} = fakeChannelClient(() => ({
      channelId: DESIGN, canManage: true, link: link(), providers: [channelProvider("feishu"), channelProvider("slack")],
    }), {
      link: async (channelId, request) => {
        calls.push(["link", channelId, request]);
        throw conflict(refusal === "taken" ? "im_bridge_conversation_linked_elsewhere" : "im_bridge_conversation_unavailable");
      },
    });
    const dialog = await openReviewDialogAndChooseOps(client);
    fireEvent.click(await screen.findByTestId("im-bridge-dialog-replace-confirm"));
    const noticeId = "im-bridge-dialog-notice-" + refusal;
    await within(dialog).findByTestId(noticeId);
    fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-provider"));
    const slack = await screen.findByRole("option", {name: /Slack/});
    fireEvent.pointerDown(slack, {pointerType: "mouse"});
    fireEvent.click(slack);
    await waitFor(() => assert.match(within(dialog).getByTestId("im-bridge-dialog-provider").textContent ?? "", /Slack/));
    await within(dialog).findByRole("radio", {name: /Ops group/});
    assert.equal(count(calls, "link"), 1);
    assert.equal(count(calls, "unlink"), 0);
    assert.equal(within(dialog).queryByTestId(noticeId)?.textContent ?? null, null,
      "The new IM shows a refusal for the previous provider's destination");
  });
}

// Feishu's flag off, Slack's on (production today): Feishu is never offered, and nothing asks which IM when only one
// can be chosen (Kirby). The overview lists Feishu with `enabled: false`; a channel's read says `unusableReason:
// "disabled"`.

const FEISHU_OFF = provider("feishu", { enabled: false });
const SLACK_CONNECTED = provider("slack", {
  connection: { state: "connected", accountName: "Acme Inc", health: { state: "healthy", reason: "healthy" }, linkCount: 1 },
});
const DISABLED = { usable: false, unusableReason: "disabled" as const, accountName: null, conversationsPath: null };

test("Feishu off: an admin with nothing connected is offered Slack alone, and Connect goes straight to Slack", async () => {
  const { client } = fakeClient(() => ({ providers: [provider("slack"), FEISHU_OFF], links: [] }));
  let connects = 0;
  renderPage(client, async () => { connects += 1; return true; });
  const slack = await screen.findByTestId("im-bridges-connectable-slack");
  assert.ok(screen.queryByTestId("im-bridges-connectable-feishu") === null);
  assert.ok(screen.queryByTestId("im-bridges-connect-im") === null, "no Connect an IM chooser");
  assert.doesNotMatch(screen.getByTestId("im-bridges-overview").textContent ?? "", /Feishu/);
  fireEvent.click(within(slack).getByRole("button", { name: "Connect" }));
  await waitFor(() => assert.equal(connects, 1));
  assert.ok(screen.queryByTestId("im-bridge-provider-chooser") === null);
});

test("Feishu off: with Slack connected there is no Feishu row, no empty Feishu block and no Connect an IM", async () => {
  const { client } = fakeClient(() => ({
    providers: [SLACK_CONNECTED, FEISHU_OFF],
    links: [link({ provider: "slack", remoteConversation: { id: "C1", name: "design" } })],
  }));
  renderPage(client);
  assert.ok(await screen.findByTestId("im-bridges-connection-slack"));
  assert.ok(screen.queryByTestId("im-bridges-connection-feishu") === null);
  assert.ok(screen.queryByTestId("im-bridges-connect-im") === null);
  assert.ok(screen.getByTestId(`im-bridge-link-${DESIGN}`));
  assert.doesNotMatch(screen.getByTestId("im-bridges-overview").textContent ?? "", /Feishu/);
});

test("Feishu off: a member on a server with nothing connected is told an owner or admin can connect Slack", async () => {
  const { client } = fakeClient(() => ({ providers: [provider("slack", { canManage: false }), { ...FEISHU_OFF, canManage: false }], links: [] }));
  renderPage(client);
  const empty = await screen.findByTestId("im-bridges-member-empty");
  assert.match(empty.textContent ?? "", /A server owner or admin can connect Slack\./);
  assert.doesNotMatch(empty.textContent ?? "", /Feishu/);
});

test("Feishu off: the channel's dialog goes straight to Slack's channels, with no choice of IM", async () => {
  const { client, calls } = fakeChannelClient(() => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("slack"), channelProvider("feishu", DISABLED)] }));
  renderRow(client);
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "not-linked");
  fireEvent.click(within(row).getByTestId("channel-settings-im-bridge-open"));
  const dialog = await screen.findByTestId("im-bridge-link-dialog");
  fireEvent.click(await within(dialog).findByRole("radio", { name: /Ops group/ }));
  assert.ok(within(dialog).queryByTestId("im-bridge-dialog-provider") === null, "no IM picker");
  assert.doesNotMatch(dialog.textContent ?? "", /Feishu/);
  // The title and the lead name the one IM, not "an IM" / "channel or group" (Kirby 7b3f5c0a).
  assert.match(dialog.textContent ?? "", /Connect #design to Slack/);
  assert.match(dialog.textContent ?? "", /Messages here appear in the Slack channel you choose, and theirs appear here\./);
  assert.doesNotMatch(dialog.textContent ?? "", /to an IM|channel or group/);
  assert.deepEqual(calls.filter(([call]) => call === "conversations").map(([, , id]) => id), ["slack"]);
  fireEvent.click(within(dialog).getByTestId("im-bridge-dialog-submit"));
  await waitFor(() => assert.deepEqual(calls.find(([call]) => call === "link"), ["link", DESIGN, { provider: "slack", conversationId: "oc_ops" }]));
});

test("the change title names the one IM offered, and stays general with two (Kirby d5d8de79)", async () => {
  const slackLink = link({ provider: "slack", remoteConversation: { id: "C_OPS", name: "ops" } });
  for (const [providers, title] of [
    [[channelProvider("slack"), channelProvider("feishu", DISABLED)], /Change the Slack channel for #design/],
    [[channelProvider("slack"), channelProvider("feishu")], /Change the IM bridge of #design/],
  ] as const) {
    const { client } = fakeChannelClient(() => ({ channelId: DESIGN, canManage: true, link: slackLink, providers: [...providers] }));
    const view = renderRow(client);
    fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-open"));
    const dialog = await screen.findByTestId("im-bridge-link-dialog");
    assert.match(dialog.textContent ?? "", title);
    view.unmount();
  }
});

test("Feishu off: with Slack not connected the row points to Settings to connect Slack, and names no Feishu", async () => {
  const { client } = fakeChannelClient(() => ({ channelId: DESIGN, canManage: true, link: null, providers: [channelProvider("slack", NOT_CONNECTED), channelProvider("feishu", DISABLED)] }));
  renderRow(client);
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "none-connected");
  assert.match(row.textContent ?? "", /Connect Slack in Settings › IM bridges first\./);
  assert.doesNotMatch(row.textContent ?? "", /Feishu/);
});

test("both providers off: an admin sees no IM bridge row at all", async () => {
  const { client, calls } = fakeChannelClient(() => ({
    channelId: DESIGN,
    canManage: true,
    link: null,
    providers: [channelProvider("slack", DISABLED), channelProvider("feishu", DISABLED)],
  }));
  renderRow(client);
  await waitFor(() => assert.equal(count(calls, "channelState"), 1));
  await waitFor(() => assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null));
});

// Channel settings' one "IM bridge" row inside the real channel settings (EditChannelDialog): read only on a server
// with an IM on and never for a guest, and counted as a row (so the "Channel settings" section is drawn) only once
// its read says there is something for this viewer to see. A member of a channel that isn't linked gets no empty
// section.

const originalApiGet = api.get;
const CS_SERVER_ID = "server-im";
const CS_CHANNEL_ID = "33333333-3333-4333-8333-333333333333";
const CS_BINDING = "44444444-4444-4444-8444-444444444444";
let csReads: string[] = [];

afterEach(() => {
  cleanup();
  api.get = originalApiGet;
  csReads = [];
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useChannelAuthorityStore.setState({ byChannel: {} });
  useAuthStore.setState({ user: null } as never);
  resetServerFeatureFlagsForTests();
});

const csSlack = (overrides: Partial<ImBridgeChannelProvider> = {}): ImBridgeChannelProvider => ({
  id: "slack",
  displayName: "Slack",
  usable: true,
  unusableReason: null,
  attentionReason: null,
  accountName: "Acme Inc",
  conversationsPath: null,
  capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES.slack,
  ...overrides,
});
const CS_FEISHU_OFF: ImBridgeChannelProvider = {
  id: "feishu",
  displayName: "Feishu",
  usable: false,
  unusableReason: "disabled",
  attentionReason: null,
  accountName: null,
  conversationsPath: null,
  capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu,
};

/** Production today: Slack's flag on, Feishu's off. */
function seedChannelSettings({ role, slackOn = true, manager }: { role: "owner" | "admin" | "member" | "guest"; slackOn?: boolean; manager: boolean }) {
  const server = { id: CS_SERVER_ID, slug: "s", name: "S", role, plan: "pro" };
  useAuthStore.setState({ user: { id: "u1", name: "U" }, initialized: true } as never);
  useServerStore.setState({ servers: [server], current: server, members: [], loading: false } as never);
  useChannelStore.setState({
    channels: [{
      id: CS_CHANNEL_ID, serverId: CS_SERVER_ID, name: "launch", description: "", type: "channel",
      archivedAt: null, jointServers: [], joined: true, visitorVisible: false, guestVisible: false, hasExternalRelation: false,
    }],
  } as never);
  writeChannelAuthorityAnswers([{
    id: CS_CHANNEL_ID,
    channelCapabilities: manager
      ? { editChannelMetadata: true, changeChannelVisibility: true }
      : { editChannelMetadata: false, changeChannelVisibility: false },
  }], nextPatchSeq());
  resolveServerFeatureFlagsForTests(CS_SERVER_ID);
  setServerFeatureFlagForTests(CS_SERVER_ID, SLACK_BRIDGE_FEATURE_FLAG_KEYS.master, slackOn);
  setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, false);
}

function answerChannelState(state: ImBridgeChannelStateResponse) {
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url === `/channels/${CS_CHANNEL_ID}/im-bridge`) return { data: state };
    return { data: {} };
  }) as typeof api.get;
}

function renderChannelSettings() {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <EditChannelDialog channelId={CS_CHANNEL_ID} initialName="launch" initialDescription="" onLeaveChannel={async () => {}} onClose={() => {}} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

const channelSettingsBridgeReads = () => csReads.filter((url) => url.includes("/im-bridge")).length;

test("a member of a channel that isn't linked gets no IM bridge row and no empty Channel settings section", async () => {
  seedChannelSettings({ role: "member", manager: false });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: false, link: null, providers: [csSlack({ accountName: null }), CS_FEISHU_OFF] });
  renderChannelSettings();
  await waitFor(() => assert.equal(channelSettingsBridgeReads(), 1));
  // Let the answer land before asserting what it leaves out.
  await act(async () => {});
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null);
  assert.ok(screen.queryByTestId("channel-settings-manage-group") === null, "no section with nothing in it");
});

test("a member of a linked channel reads its IM bridge row in the Channel settings section", async () => {
  seedChannelSettings({ role: "member", manager: false });
  answerChannelState({
    channelId: CS_CHANNEL_ID,
    canManage: false,
    link: {
      provider: "slack",
      raftChannelId: CS_CHANNEL_ID,
      remoteConversation: { id: "C1", name: "launch-team" },
      status: "syncing",
      reason: null,
      bindingId: CS_BINDING,
      bindingEpoch: 1,
    },
    providers: [csSlack({ accountName: null }), CS_FEISHU_OFF],
  });
  renderChannelSettings();
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "linked");
  assert.ok(screen.getByTestId("channel-settings-manage-group").contains(row));
  assert.equal(channelSettingsBridgeReads(), 1, "channel settings and its row share one read");
});

test("an admin with Slack on sees the row; with no IM on, the channel's IM bridge is never read", async () => {
  seedChannelSettings({ role: "admin", manager: true });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack(), CS_FEISHU_OFF] });
  renderChannelSettings();
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "not-linked");
  cleanup();
  csReads = [];

  seedChannelSettings({ role: "admin", manager: true, slackOn: false });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack({ usable: false, unusableReason: "disabled", accountName: null }), CS_FEISHU_OFF] });
  renderChannelSettings();
  await waitFor(() => assert.ok(screen.getByTestId("channel-settings-manage-group")));
  assert.equal(channelSettingsBridgeReads(), 0);
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null);
});

test("a guest's channel settings never read the IM bridge (the server refuses guests)", async () => {
  seedChannelSettings({ role: "guest", manager: false });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: false, link: null, providers: [csSlack(), CS_FEISHU_OFF] });
  renderChannelSettings();
  await waitFor(() => assert.ok(document.querySelector('[data-testid="channel-overflow-title-text"]')));
  assert.equal(channelSettingsBridgeReads(), 0);
  assert.ok(screen.queryByTestId("channel-settings-manage-group") === null);
});

const csFeishuOn = (overrides: Partial<ImBridgeChannelProvider> = {}): ImBridgeChannelProvider => ({
  ...CS_FEISHU_OFF,
  usable: true,
  unusableReason: null,
  accountName: "Acme Feishu",
  ...overrides,
});

test("an IM turned on while channel settings are open is read again: Settings pointer becomes Connect, and back (peng #87)", async () => {
  seedChannelSettings({ role: "admin", manager: true });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack({ usable: false, unusableReason: "not_connected", accountName: null }), CS_FEISHU_OFF] });
  renderChannelSettings();
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "none-connected"));
  assert.equal(channelSettingsBridgeReads(), 1);

  // Feishu's flag turns on and the server now offers it: the row reads again and offers Connect.
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack({ usable: false, unusableReason: "not_connected", accountName: null }), csFeishuOn()] });
  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, true));
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
  assert.ok(screen.getByTestId("channel-settings-im-bridge-open"));
  assert.equal(channelSettingsBridgeReads(), 2, "read again once for the new set of IMs");

  // And off again: back to the Settings pointer, naming Slack only.
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack({ usable: false, unusableReason: "not_connected", accountName: null }), CS_FEISHU_OFF] });
  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, false));
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "none-connected"));
  assert.match(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /Connect Slack in Settings/);
  assert.doesNotMatch(screen.getByTestId("channel-settings-im-bridge").textContent ?? "", /Feishu/);
});

test("every IM off then on: the old read's actions are gone until the new read answers (peng #87)", async () => {
  seedChannelSettings({ role: "admin", manager: true });
  answerChannelState({
    channelId: CS_CHANNEL_ID,
    canManage: true,
    link: { provider: "slack", raftChannelId: CS_CHANNEL_ID, remoteConversation: { id: "C1", name: "launch-team" }, status: "pending", reason: null, bindingId: CS_BINDING, bindingEpoch: 1 },
    providers: [csSlack(), CS_FEISHU_OFF],
  });
  renderChannelSettings();
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.equal(row.dataset.state, "linked");

  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, SLACK_BRIDGE_FEATURE_FLAG_KEYS.master, false));
  await waitFor(() => assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null, "no IM on: no row"));

  // On again, with the read held open: nothing of the old answer is clickable meanwhile.
  let answer: (state: ImBridgeChannelStateResponse) => void = () => {};
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url === `/channels/${CS_CHANNEL_ID}/im-bridge`) return { data: await new Promise<ImBridgeChannelStateResponse>((resolve) => { answer = resolve; }) };
    return { data: {} };
  }) as typeof api.get;
  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, SLACK_BRIDGE_FEATURE_FLAG_KEYS.master, true));
  await waitFor(() => assert.ok(channelSettingsBridgeReads() > 0));
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null, "no row while the new read is out");
  assert.ok(document.querySelector('[data-testid^="channel-settings-im-bridge-step-"]') === null, "no Enable from the old read");

  await act(async () => answer({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack(), CS_FEISHU_OFF] }));
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
});

const csPendingLink = (status: "pending" | "syncing") => ({
  provider: "slack" as const, raftChannelId: CS_CHANNEL_ID, remoteConversation: { id: "C1", name: "launch-team" },
  status, reason: null, bindingId: CS_BINDING, bindingEpoch: status === "pending" ? 1 : 2,
});

test("Enable whose answer lands after a newer read: the row keeps that read, never vanishes (peng #87)", async () => {
  const originalPut = api.put;
  try {
    seedChannelSettings({ role: "admin", manager: true });
    let state: ImBridgeChannelStateResponse = { channelId: CS_CHANNEL_ID, canManage: true, link: csPendingLink("pending"), providers: [csSlack(), CS_FEISHU_OFF] };
    api.get = (async (url: string) => {
      csReads.push(url);
      if (url === `/channels/${CS_CHANNEL_ID}/im-bridge`) return { data: state };
      return { data: {} };
    }) as typeof api.get;
    let answerPut: () => void = () => {};
    const puts: unknown[] = [];
    api.put = (async (_url: string, body: unknown) => {
      puts.push(body);
      await new Promise<void>((resolve) => { answerPut = resolve; });
      return { data: { outcome: "linked", waitingReason: null, link: csPendingLink("syncing") } };
    }) as typeof api.put;
    renderChannelSettings();
    fireEvent.click(await screen.findByTestId("channel-settings-im-bridge-step-enable"));
    await waitFor(() => assert.equal(puts.length, 1));

    // The server enabled it; Feishu turns on meanwhile and the read for the new set shows it syncing.
    state = { ...state, link: csPendingLink("syncing"), providers: [csSlack(), csFeishuOn()] };
    act(() => setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, true));
    await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.status, "syncing"));

    // Then Enable's own answer lands, and its read after.
    const reads = channelSettingsBridgeReads();
    await act(async () => answerPut());
    await waitFor(() => assert.ok(channelSettingsBridgeReads() > reads));
    await act(async () => {});
    assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.status, "syncing", "the row stays");
    assert.equal(puts.length, 1, "one enable");
  } finally {
    api.put = originalPut;
  }
});

test("an IM set that comes back before its read answers is a new ask: the earliest answer's Enable never returns (peng #87)", async () => {
  seedChannelSettings({ role: "admin", manager: true });
  answerChannelState({ channelId: CS_CHANNEL_ID, canManage: true, link: csPendingLink("pending"), providers: [csSlack(), CS_FEISHU_OFF] });
  renderChannelSettings();
  await screen.findByTestId("channel-settings-im-bridge-step-enable");

  // Reads held open from here on.
  const answers: Array<(state: ImBridgeChannelStateResponse) => void> = [];
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url === `/channels/${CS_CHANNEL_ID}/im-bridge`) return { data: await new Promise<ImBridgeChannelStateResponse>((resolve) => answers.push(resolve)) };
    return { data: {} };
  }) as typeof api.get;
  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, true));
  await waitFor(() => assert.equal(answers.length, 1));
  act(() => setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, false));
  await waitFor(() => assert.equal(answers.length, 2));
  assert.ok(document.querySelector('[data-testid="channel-settings-im-bridge-step-enable"]') === null, "Slack only again, but nothing of the first answer");

  await act(async () => answers[1]!({ channelId: CS_CHANNEL_ID, canManage: true, link: null, providers: [csSlack(), CS_FEISHU_OFF] }));
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
  // The overtaken read answering late changes nothing.
  await act(async () => answers[0]!({ channelId: CS_CHANNEL_ID, canManage: true, link: csPendingLink("pending"), providers: [csSlack(), csFeishuOn()] }));
  assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked");
});

async function applyProviderRefresh(slackOn: boolean, feishuOn: boolean) {
  const {refreshServerFeatureFlags} = await import("../../../store/serverFeatureFlags");
  const realPost = api.post;
  api.post = (async (url: string) => {
    assert.equal(url, "/feature-flags/evaluate");
    return {data: {evaluations: [
      {key: SLACK_BRIDGE_FEATURE_FLAG_KEYS.master, enabled: slackOn},
      {key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, enabled: feishuOn},
    ]}};
  }) as typeof api.post;
  try {
    await act(async () => {
      const fresh = await refreshServerFeatureFlags(CS_SERVER_ID);
      assert.equal(fresh.values[SLACK_BRIDGE_FEATURE_FLAG_KEYS.master], slackOn);
      assert.equal(fresh.values[FEISHU_BRIDGE_FEATURE_FLAG_KEY], feishuOn);
    });
  } finally {
    api.post = realPost;
  }
}

test("reviewer: an open channel's connect instructions follow the enabled providers", async () => {
  seedChannelSettings({role: "admin", manager: true});
  setServerFeatureFlagForTests(CS_SERVER_ID, FEISHU_BRIDGE_FEATURE_FLAG_KEY, true);
  const disconnected = {usable: false, unusableReason: "not_connected" as const, accountName: null, conversationsPath: null};
  let feishuOn = true;
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url !== `/channels/${CS_CHANNEL_ID}/im-bridge`) return {data: {}};
    return {data: {
      channelId: CS_CHANNEL_ID, link: null, canManage: true,
      providers: [csSlack(disconnected), feishuOn ? channelProvider("feishu", disconnected) : CS_FEISHU_OFF],
    }};
  }) as typeof api.get;
  renderChannelSettings();
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.match(row.textContent ?? "", /Connect Slack or Feishu in Settings/);
  assert.equal(channelSettingsBridgeReads(), 1);

  // An explicit refresh applies flag removals even to an open settings view.
  feishuOn = false;
  await applyProviderRefresh(true, false);
  await waitFor(() => {
    const current = screen.getByTestId("channel-settings-im-bridge");
    assert.match(current.textContent ?? "", /Connect Slack in Settings/);
    assert.doesNotMatch(current.textContent ?? "", /Feishu/);
  });
});

test("reviewer: the open row offers Connect when Feishu becomes available while Slack stays on", async () => {
  seedChannelSettings({role: "admin", manager: true});
  let feishuOn = false;
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url !== `/channels/${CS_CHANNEL_ID}/im-bridge`) return {data: {}};
    return {data: {channelId: CS_CHANNEL_ID, link: null, canManage: true, providers: [
      csSlack({usable: false, unusableReason: "not_connected", accountName: null}),
      feishuOn ? channelProvider("feishu") : CS_FEISHU_OFF,
    ]}};
  }) as typeof api.get;
  renderChannelSettings();
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge-open").textContent, "Open settings"));
  feishuOn = true;
  await applyProviderRefresh(true, true);
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge-open").textContent, "Connect"));
});

test("reviewer: reopening provider access waits for the fresh channel state before offering a previously pending link's action", async () => {
  seedChannelSettings({role: "admin", manager: true});
  const pending = link({
    provider: "slack", raftChannelId: CS_CHANNEL_ID, remoteConversation: { id: "CSYNTH", name: "previous-channel" },
    status: "pending", reason: "preflight_pending", bindingId: CS_BINDING, bindingEpoch: 1,
  });
  let hold = false;
  let release = () => {};
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  api.get = (async (url: string) => {
    csReads.push(url);
    if (url !== `/channels/${CS_CHANNEL_ID}/im-bridge`) return {data: {}};
    if (hold) await proceed;
    return {data: {channelId: CS_CHANNEL_ID, canManage: true, link: hold ? null : pending, providers: [csSlack(), CS_FEISHU_OFF]}};
  }) as typeof api.get;
  renderChannelSettings();
  const old = await screen.findByTestId("channel-settings-im-bridge");
  assert.match(old.textContent ?? "", /previous-channel/);
  const existingAction = within(old).getByRole("button", { name: "Enable" });
  assert.equal(existingAction.hasAttribute("disabled"), false);

  await applyProviderRefresh(false, false);
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null);
  hold = true;
  await applyProviderRefresh(true, false);
  await waitFor(() => assert.equal(channelSettingsBridgeReads(), 2));
  const reopened = screen.queryByTestId("channel-settings-im-bridge");
  const staleAction = reopened ? within(reopened).queryByRole("button", {name: "Enable"}) : null;
  const offeredPreviousAction = Boolean(staleAction && !staleAction.hasAttribute("disabled"));
  await act(async () => { release(); });
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
  assert.equal(offeredPreviousAction, false, "Enable was clickable on the previous binding before the fresh read returned no link");
});

test("reviewer: the initial result stays retired when a provider change is reversed before either read finishes", async () => {
  seedChannelSettings({role: "admin", manager: true});
  const pending = link({provider: "slack", raftChannelId: CS_CHANNEL_ID, remoteConversation: {id: "CSYNTH", name: "previous-channel"},
    status: "pending", reason: "preflight_pending", bindingId: CS_BINDING, bindingEpoch: 1});
  let readCount = 0;
  const replies: Array<() => void> = [];
  api.get = (async (url: string) => {
    if (url !== `/channels/${CS_CHANNEL_ID}/im-bridge`) return {data: {}};
    const n = ++readCount;
    if (n > 1) await new Promise<void>((done) => replies.push(done));
    return {data: {channelId: CS_CHANNEL_ID, canManage: true, link: n === 1 ? pending : null, providers: [csSlack(), n === 2 ? channelProvider("feishu") : CS_FEISHU_OFF]}};
  }) as typeof api.get;
  renderChannelSettings();
  const row = await screen.findByTestId("channel-settings-im-bridge");
  assert.ok(within(row).getByRole("button", {name: "Enable"}));
  await applyProviderRefresh(true, true);
  await waitFor(() => assert.equal(readCount, 2));
  assert.ok(screen.queryByTestId("channel-settings-im-bridge") === null);
  await applyProviderRefresh(true, false);
  await waitFor(() => assert.equal(readCount, 3));
  const old = screen.queryByTestId("channel-settings-im-bridge");
  const action = old ? within(old).queryByRole("button", {name: "Enable"}) : null;
  const oldActionEnabled = Boolean(action && !action.hasAttribute("disabled"));
  await act(async () => { replies[1](); });
  await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked"));
  await act(async () => { replies[0](); });
  assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.state, "not-linked");
  assert.equal(oldActionEnabled, false, "An earlier Enable returned while the newest channel read was pending");
});

for (const alreadyCommitted of [true, false]) {
test("reviewer: the latest row shows the successful action, committed before the configuration refresh = " + alreadyCommitted, async () => {
  seedChannelSettings({role: "admin", manager: true});
  const target = link({provider: "slack", raftChannelId: CS_CHANNEL_ID, remoteConversation: {id: "CSYNTH", name: "current-channel"},
    status: "pending", reason: "preflight_pending", bindingId: CS_BINDING, bindingEpoch: 1});
  const originalPut = api.put;
  let finish = () => {};
  const reply = new Promise<void>((resolve) => { finish = resolve; });
  let enabled = false;
  let feishuOn = false;
  let puts = 0;
  let gets = 0;
  api.get = (async (url: string) => {
    if (url !== `/channels/${CS_CHANNEL_ID}/im-bridge`) return {data: {}};
    gets++;
    return {data: {channelId: CS_CHANNEL_ID, canManage: true, link: enabled ? {...target, status:"syncing", reason:null} : target, providers: [csSlack(), feishuOn ? channelProvider("feishu") : CS_FEISHU_OFF]}};
  }) as typeof api.get;
  api.put = (async (url: string) => {
    assert.equal(url, `/channels/${CS_CHANNEL_ID}/im-bridge`);
    puts++;
    await reply;
    return {data: {outcome: "linked", waitingReason: null, link: {...target, status:"syncing", reason:null}}};
  }) as typeof api.put;
  try {
    renderChannelSettings();
    const row = await screen.findByTestId("channel-settings-im-bridge");
    fireEvent.click(within(row).getByRole("button", {name: "Enable"}));
    await waitFor(() => assert.equal(puts, 1));
    enabled = alreadyCommitted;
    feishuOn = true;
    await applyProviderRefresh(true, true);
    await waitFor(() => assert.equal(screen.getByTestId("channel-settings-im-bridge").dataset.status, alreadyCommitted ? "syncing" : "pending"));
    enabled = true;
    await act(async () => { finish(); });
    await act(async () => {});
    await waitFor(() => assert.equal(screen.queryByTestId("channel-settings-im-bridge")?.dataset.status, "syncing",
      "The current row did not show the completed action; channel GETs = " + gets));
    assert.equal(puts, 1);
  } finally {
    finish();
    api.put = originalPut;
  }
});
}
