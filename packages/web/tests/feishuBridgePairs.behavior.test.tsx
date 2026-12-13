import "./helpers/domSetup";

// Settings › IM bridges › Feishu, F6b (design "飞书 bridge MVP" 1.1 steps 4-5;
// task #botiverse-raft-IM-bridge:#74): pairing a Raft channel with a group the
// bot is in, the pairs with their state, pause / resume / unpair, and the first
// enable of waiting pairs through a confirmation that takes the person's
// statement that Feishu approved im:message.group_msg. The connection steps
// are in feishuBridgeCard.behavior.test.tsx.
import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import type { FeishuBridgeChannelPair, FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import { FeishuBridgeCard } from "../src/components/settings/FeishuBridgeCard";
import type { FeishuBridgeProvisioningClient } from "../src/components/settings/feishuBridgeProvisioningApi";
import { openCombobox } from "./helpers/combobox";
import { renderWithIntl } from "./helpers/intl";

const REGISTRATION_ID = "5b0c7a52-9a35-4d55-8d3e-3f3f6e0c1a01";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const CHANNELS = [
  { id: id(1), name: "general" },
  { id: id(2), name: "launch" },
  { id: id(3), name: "support" },
  { id: id(4), name: "ops" },
  { id: id(5), name: "new-room" },
];

function pair(n: number, state: FeishuBridgeChannelPair["state"], stateReason: string | null): FeishuBridgeChannelPair {
  return { bindingId: id(n + 5), bindingEpoch: 2, raftChannelId: id(n), feishuChatId: `oc_group0${n}`, state, stateReason };
}

const PAIRS = [
  pair(1, "paused", "provisioning_preflight_pending"),
  pair(2, "active", null),
  pair(3, "paused", "provider_bot_removed"),
];

function refusal(status: number, code: string, headers: Record<string, string> = {}): AxiosError {
  const error = new AxiosError("refused", "ERR_BAD_REQUEST");
  error.response = { status, statusText: "", headers, config: { headers: new AxiosHeaders() }, data: { ok: false, code, error: "server sentence" } };
  return error;
}

function answer(viewer: "manager" | "member", pairs: FeishuBridgeChannelPair[], outboundReady = true, verified = true): FeishuBridgeProvisioningResponse {
  return {
    protocolVersion: 1,
    viewer,
    ...(viewer === "manager" ? { outboundReady } : {}),
    connection: {
      registrationId: REGISTRATION_ID,
      appId: "cli_test01",
      tenantName: "Acme",
      installState: "active",
      connectionEpoch: 3,
      callbackUrl: viewer === "manager" ? "https://api.example.test/api/im-bridges/feishu/events/endpoint-1" : null,
      callbackVerifiedAt: verified ? "2026-12-02T03:05:00.000Z" : null,
      credentials: [],
    },
    pairs,
  };
}

function fakeClient(first: FeishuBridgeProvisioningResponse) {
  return {
    load: vi.fn(async () => first),
    connect: vi.fn(),
    replaceCredentials: vi.fn(),
    disconnect: vi.fn(),
    listChats: vi.fn(async () => ({
      chats: [
        { chatId: "oc_group01", name: "Group one", paired: true },
        { chatId: "oc_group02", name: "Group two", paired: true },
        { chatId: "oc_group03", name: "Group three", paired: true },
        { chatId: "oc_group09", name: "Fresh group", paired: false },
      ],
    })),
    pair: vi.fn(async () => first),
    changePair: vi.fn(async () => first),
    preflight: vi.fn(),
    enable: vi.fn(),
    listDeliveries: vi.fn(async () => ({ deliveries: [], nextAfter: null })),
    decideDelivery: vi.fn(),
  } satisfies FeishuBridgeProvisioningClient;
}

const row = (n: number) => screen.getByTestId(`feishu-bridge-pair-${id(n + 5)}`);

afterEach(() => {
  cleanup();
});

test("each pair shows its state and the actions it allows; pause and unpair name the pair at the epoch shown", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-pairs");
  await waitFor(() => assert.ok(within(row(1)).getByText("#general ↔ Group one")));

  assert.ok(within(row(1)).getByText("Waiting to enable"));
  // Waiting for its first enable: never resumed by hand.
  assert.ok(within(row(1)).queryByRole("button", { name: "Resume" }) === null, "no Resume while waiting");
  assert.ok(within(row(2)).getByText("Syncing"));
  assert.ok(within(row(3)).getByText("Sync paused"));
  assert.ok(within(row(3)).getByText(/The bot was removed from the group/u));

  fireEvent.click(within(row(2)).getByRole("button", { name: "Pause" }));
  await waitFor(() => assert.equal(client.changePair.mock.calls.length, 1));
  assert.deepEqual(client.changePair.mock.calls[0], ["pause", { bindingId: id(7), bindingEpoch: 2 }]);

  // F4a: a bot added back while the switch was off waits for this button.
  fireEvent.click(within(row(3)).getByRole("button", { name: "Resume" }));
  await waitFor(() => assert.equal(client.changePair.mock.calls.length, 2));
  assert.deepEqual(client.changePair.mock.calls[1], ["resume", { bindingId: id(8), bindingEpoch: 2 }]);

  fireEvent.click(within(row(2)).getByRole("button", { name: "Unpair" }));
  const dialog = await screen.findByRole("alertdialog");
  assert.ok(within(dialog).getByText("Unpair #launch?"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Unpair" }));
  await waitFor(() => assert.equal(client.changePair.mock.calls.length, 3));
  assert.deepEqual(client.changePair.mock.calls[2], ["unpair", { bindingId: id(7), bindingEpoch: 2 }]);
});

test("enabling asks for the group_msg statement, sends the chosen pairs as shown, and reports each pair's result", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  client.enable.mockResolvedValue({
    provisioning: answer("manager", PAIRS),
    results: [{ bindingId: id(6), result: "external" }],
  });
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const step = await screen.findByTestId("feishu-bridge-enable");
  fireEvent.click(within(step).getByRole("button", { name: "Enable 1 pair" }));
  const dialog = await screen.findByRole("alertdialog");
  assert.ok(within(dialog).getByText("Enable 1 pair?"));
  assert.ok(within(dialog).getByText(/held since pairing, up to 30 days, will also be added/u));
  const confirm = within(dialog).getByRole("button", { name: "Enable" }) as HTMLButtonElement;
  assert.equal(confirm.disabled, true, "not before the statement");
  fireEvent.click(within(dialog).getByRole("checkbox"));
  assert.equal(confirm.disabled, false);
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(client.enable.mock.calls.length, 1));
  assert.deepEqual(client.enable.mock.calls[0]?.[0], {
    expectedRegistrationId: REGISTRATION_ID,
    expectedConnectionEpoch: 3,
    pairs: [{ bindingId: id(6), expectedBindingEpoch: 2 }],
  });
  await waitFor(() => assert.ok(within(row(1)).getByText("External group: can't enable")));
  // Not offered again: its only waiting pair turned out external, so the enable step folds away (Kirby #74).
  assert.ok(screen.queryByTestId("feishu-bridge-enable") === null, "nothing left to enable");
});

test("no first enable while Raft can't send to Feishu yet", async () => {
  const client = fakeClient(answer("manager", PAIRS, false));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const step = await screen.findByTestId("feishu-bridge-enable");
  assert.equal((within(step).getByRole("button", { name: "Enable 1 pair" }) as HTMLButtonElement).disabled, true);
  assert.ok(within(step).getByText("Can't enable yet. If this doesn't clear, contact Raft support."));
});

test("pairing lists only unpaired groups the bot is in and sends the chosen channel and group", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const form = await screen.findByTestId("feishu-bridge-pair-form");
  assert.ok(within(form).getByText("External groups can't sync, so they aren't listed."));
  await waitFor(() => assert.equal(client.listChats.mock.calls.length, 1));

  openCombobox(within(form).getByRole("combobox", { name: "Raft channel" }));
  fireEvent.click(await screen.findByRole("option", { name: "#new-room" }));
  openCombobox(within(form).getByRole("combobox", { name: "Feishu group" }));
  const options = await screen.findAllByRole("option");
  assert.deepEqual(options.map((option) => option.textContent), ["Fresh group"], "paired groups are not offered");
  fireEvent.click(options[0]!);
  await act(async () => {});
  fireEvent.click(within(form).getByRole("button", { name: "Pair" }));
  await waitFor(() => assert.equal(client.pair.mock.calls.length, 1));
  assert.deepEqual(client.pair.mock.calls[0]?.[0], { raftChannelId: id(5), feishuChatId: "oc_group09" });
});

test("a member reads the pairs without any control and without reading Feishu's groups", async () => {
  const client = fakeClient(answer("member", PAIRS));
  renderWithIntl(<FeishuBridgeCard canManage={false} client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-pairs");
  assert.ok(within(row(1)).getByText("#general ↔ Feishu group"));
  // A member can't resume: told to ask an admin (Kirby #74).
  assert.ok(within(row(3)).getByText(/if syncing doesn't resume, ask a server owner or admin/u));
  assert.ok(screen.queryByTestId("feishu-bridge-pair-form") === null, "no pairing");
  assert.ok(screen.queryByTestId("feishu-bridge-enable") === null, "no enable");
  assert.ok(within(row(2)).queryByRole("button") === null, "no pair controls");
  assert.equal(client.listChats.mock.calls.length, 0);
});

test("a resume refused because the bot isn't in the group is said under that pair, not in a banner", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  client.changePair.mockRejectedValueOnce(refusal(409, "feishu_bot_not_in_chat")).mockRejectedValueOnce(refusal(409, "feishu_membership_unverified"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-pairs");
  fireEvent.click(within(row(3)).getByRole("button", { name: "Resume" }));
  await waitFor(() => assert.ok(within(row(3)).getByText("The bot isn't in this group. Add it back in Feishu, then select Resume.")));
  assert.ok(screen.queryByTestId("feishu-bridge-error") === null, "no banner");
  fireEvent.click(within(row(3)).getByRole("button", { name: "Resume" }));
  await waitFor(() => assert.ok(within(row(3)).getByText("Couldn't check whether the bot is in the group. Try again.")));
});

test("while Feishu re-verifies the callback, the pairs keep their controls and pairing and enabling wait", async () => {
  const client = fakeClient(answer("manager", PAIRS, true, false));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-step-callback");
  assert.ok(within(row(2)).getByRole("button", { name: "Pause" }));
  assert.ok(within(row(2)).getByRole("button", { name: "Unpair" }));
  assert.ok(screen.queryByTestId("feishu-bridge-pair-form") === null, "no pairing");
  assert.ok(screen.queryByTestId("feishu-bridge-enable") === null, "no enable");
  assert.ok(screen.getByText("You can pair more channels or enable sync once Feishu verifies the callback URL."));
});

test("an Unpair confirmation belongs to the epoch it was opened at: a change closes it and says so", async () => {
  // The callback step, so a focus check reads the state while the confirmation is open.
  const client = fakeClient(answer("manager", PAIRS, true, false));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-pairs");
  fireEvent.click(within(row(2)).getByRole("button", { name: "Unpair" }));
  assert.ok(await screen.findByRole("alertdialog"));
  const moved = PAIRS.map((entry) => (entry.bindingId === id(7) ? { ...entry, bindingEpoch: 3 } : entry));
  client.load.mockResolvedValue(answer("manager", moved, true, false));
  fireEvent.focus(window);
  await waitFor(() => assert.ok(screen.queryByRole("alertdialog") === null, "closed"));
  assert.ok(within(row(2)).getByText("This pair just changed. Check it before you unpair."));
  assert.equal(client.changePair.mock.calls.length, 0);
  // A new confirmation names the new epoch.
  fireEvent.click(within(row(2)).getByRole("button", { name: "Unpair" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Unpair" }));
  await waitFor(() => assert.equal(client.changePair.mock.calls.length, 1));
  assert.deepEqual(client.changePair.mock.calls[0], ["unpair", { bindingId: id(7), bindingEpoch: 3 }]);
});

test("enable's own rate limit waits on the enable button only; credentials can still be replaced", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  client.enable.mockRejectedValue(refusal(429, "feishu_pair_check_rate_limited", { "retry-after": "180" }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const step = await screen.findByTestId("feishu-bridge-enable");
  fireEvent.click(within(step).getByRole("button", { name: "Enable 1 pair" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("checkbox"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));
  await waitFor(() => assert.ok(within(step).getByText("Too many requests. Try again in 3 minutes.")));
  assert.equal((within(step).getByRole("button", { name: "Enable 1 pair" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(screen.getByRole("button", { name: "Replace credentials" }));
  const replace = screen.getByTestId("feishu-bridge-replace");
  assert.equal((within(replace).getByRole("button", { name: "Replace credentials" }) as HTMLButtonElement).disabled, false);
});

test("a group unpaired on this page is offered again for pairing", async () => {
  const client = fakeClient(answer("manager", PAIRS));
  client.changePair.mockResolvedValue(answer("manager", PAIRS.filter((entry) => entry.bindingId !== id(7))));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-pairs");
  await waitFor(() => assert.equal(client.listChats.mock.calls.length, 1));
  fireEvent.click(within(row(2)).getByRole("button", { name: "Unpair" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Unpair" }));
  await waitFor(() => assert.equal(client.changePair.mock.calls.length, 1));
  const form = screen.getByTestId("feishu-bridge-pair-form");
  openCombobox(within(form).getByRole("combobox", { name: "Feishu group" }));
  const options = await screen.findAllByRole("option");
  assert.deepEqual(options.map((option) => option.textContent).sort(), ["Fresh group", "Group two"]);
});

test("an external verdict stays with its pair across a later enable of another pair", async () => {
  const two = [pair(1, "paused", "provisioning_preflight_pending"), pair(4, "paused", "provisioning_preflight_pending")];
  const client = fakeClient(answer("manager", two));
  client.enable
    .mockResolvedValueOnce({ provisioning: answer("manager", two), results: [{ bindingId: id(6), result: "external" }, { bindingId: id(9), result: "unverified" }] })
    .mockResolvedValueOnce({ provisioning: answer("manager", [two[0]!, { ...two[1]!, state: "active", stateReason: null, bindingEpoch: 3 }]), results: [{ bindingId: id(9), result: "enabled" }] });
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const enableAll = async (label: string) => {
    fireEvent.click(within(await screen.findByTestId("feishu-bridge-enable")).getByRole("button", { name: label }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));
  };
  await enableAll("Enable 2 pairs");
  await waitFor(() => assert.ok(within(row(1)).getByText("External group: can't enable")));
  // Only the unverified pair is offered next; enabling it leaves the external one excluded and labeled.
  await enableAll("Enable 1 pair");
  await waitFor(() => assert.equal(client.enable.mock.calls.length, 2));
  assert.deepEqual(client.enable.mock.calls[1]?.[0].pairs, [{ bindingId: id(9), expectedBindingEpoch: 2 }]);
  await waitFor(() => assert.ok(screen.queryByTestId("feishu-bridge-enable") === null, "nothing left to offer"));
  assert.ok(within(row(1)).getByText("External group: can't enable"));
});
