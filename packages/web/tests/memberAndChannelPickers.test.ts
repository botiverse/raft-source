import assert from "node:assert/strict";
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import { createElement, useState } from "react";
import type { ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TestIntlProvider } from "./helpers/intl";
import MemberPicker, { useMemberPickerCandidates } from "../src/components/pickers/MemberPicker";
import type { MemberKind, MemberPickerCandidate } from "../src/components/pickers/MemberPicker";
import ChannelPicker, { useChannelPickerCandidates } from "../src/components/pickers/ChannelPicker";
import type { ChannelPickerScope } from "../src/components/pickers/ChannelPicker";
import type { Channel } from "../src/store/channelStore";
import { useAgentStore } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import type { Agent } from "../src/store/agentStore";
import { channelSide } from "../src/components/pickers/channelDestinationLabel";
import { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { setToastManager } from "../src/components/toastBridge";

const renderIntl = (element: ReactElement) =>
  render(createElement(TestIntlProvider, null, element));

afterEach(() => {
  cleanup();
  resetServerFeatureFlagsForTests();
  useChannelStore.setState({ loungeChannels: [] } as never);
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {}, channelLocalMembership: {} } as never);
  useServerStore.setState({ current: null, servers: [], members: [] } as never);
});

const candidates: MemberPickerCandidate[] = [
  { kind: "agent", id: "agent-wug", name: "Wug", secondary: null, avatarUrl: null },
  { kind: "agent", id: "agent-zed", name: "Zed", secondary: null, avatarUrl: null },
  { kind: "human", id: "user-mei", name: "Mei", secondary: null, avatarUrl: null },
];

function renderMemberPicker(options: {
  kinds?: MemberKind[];
  value: string[];
  multiple: boolean;
  maxItems?: number;
}) {
  const changes: string[][] = [];
  renderIntl(createElement(MemberPicker, {
    presentation: "selectable",
    candidates,
    kinds: options.kinds ?? ["human", "agent"],
    value: options.value,
    onChange: (next: string[]) => { changes.push(next); },
    multiple: options.multiple,
    ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
  }));
  return changes;
}

function isDisabled(element: HTMLElement): boolean {
  return element.hasAttribute("disabled")
    || element.getAttribute("aria-disabled") === "true"
    || element.hasAttribute("data-disabled");
}

test("MemberPicker kinds filter lists only the requested kinds", () => {
  renderMemberPicker({ kinds: ["agent"], value: [], multiple: true });
  assert.equal(screen.queryByText("Agents") !== null, true);
  assert.equal(screen.queryByText("Humans") === null, true);
  assert.equal(screen.queryByText("Wug") !== null, true);
  assert.equal(screen.queryByText("Mei") === null, true);

  cleanup();
  renderMemberPicker({ kinds: ["human"], value: [], multiple: true });
  assert.equal(screen.queryByText("Agents") === null, true);
  assert.equal(screen.queryByText("Mei") !== null, true);
  assert.equal(screen.queryByText("Wug") === null, true);
});

test("MemberPicker multiple appends and removes ids", () => {
  const changes = renderMemberPicker({ value: ["agent-wug"], multiple: true });
  fireEvent.click(screen.getByRole("checkbox", { name: "Mei" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Wug" }));
  assert.deepEqual(changes, [["agent-wug", "user-mei"], []]);
});

test("MemberPicker single is a radio group: one value, replaced, never capped", () => {
  const changes = renderMemberPicker({ value: ["agent-wug"], multiple: false });
  assert.equal(screen.queryByRole("checkbox") === null, true);
  assert.equal(screen.getByRole("radio", { name: "Wug" }).getAttribute("aria-checked"), "true");
  // A single picker has no cap: every other row stays choosable.
  assert.equal(isDisabled(screen.getByRole("radio", { name: "Mei" })), false);
  fireEvent.click(screen.getByRole("radio", { name: "Mei" }));
  assert.deepEqual(changes, [["user-mei"]]);
});

test("MemberPicker maxItems blocks unselected candidates at the cap", () => {
  const changes = renderMemberPicker({ value: ["agent-wug"], multiple: true, maxItems: 1 });
  assert.equal(isDisabled(screen.getByRole("checkbox", { name: "Mei" })), true);
  assert.equal(isDisabled(screen.getByRole("checkbox", { name: "Wug" })), false);
  fireEvent.click(screen.getByRole("checkbox", { name: "Mei" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Wug" }));
  assert.deepEqual(changes, [[]]);
});

test("MemberPicker removable lists only selected candidates", () => {
  const changes: string[][] = [];
  renderIntl(createElement(MemberPicker, {
    presentation: "removable",
    removeLabel: (name: string) => `Remove ${name}`,
    candidates,
    kinds: ["human", "agent"],
    value: ["agent-zed", "user-mei"],
    onChange: (next: string[]) => { changes.push(next); },
    multiple: true,
  }));
  assert.equal(screen.queryByText("Wug") === null, true);
  assert.equal(screen.queryByText("Zed") !== null, true);
  fireEvent.click(screen.getByRole("button", { name: "Remove Mei" }));
  assert.deepEqual(changes, [["agent-zed"]]);
});

test("useMemberPickerCandidates server scope reads the local directory", () => {
  useServerStore.setState({
    members: [{ userId: "user-mei", name: "mei", displayName: "Mei", description: null, avatarUrl: null }],
  } as never);
  useAgentStore.setState({
    agents: [
      { id: "agent-wug", name: "wug", displayName: "Wug", avatarUrl: null, description: null, deletedAt: null },
      { id: "agent-gone", name: "gone", displayName: "Gone", avatarUrl: null, description: null, deletedAt: "2026-10-01T00:00:00.000Z" },
    ],
  } as never);
  function Harness() {
    const serverCandidates = useMemberPickerCandidates({ scope: "server" });
    return createElement(MemberPicker, {
      presentation: "selectable",
      candidates: serverCandidates,
      kinds: ["human", "agent"],
      value: [],
      onChange: () => {},
      multiple: true,
    });
  }
  renderIntl(createElement(Harness));
  assert.equal(screen.queryByText("Wug") !== null, true);
  assert.equal(screen.queryByText("Mei") !== null, true);
  assert.equal(screen.queryByText("Gone") === null, true);
});

function channel(overrides: Partial<Channel> & { id: string; name: string }): Channel {
  return {
    description: null,
    type: "channel",
    createdAt: "2026-10-01T00:00:00.000Z",
    joined: true,
    ...overrides,
  } as Channel;
}

const channels = [
  channel({ id: "c-general", name: "general" }),
  channel({ id: "c-design", name: "design" }),
];

function renderChannelPicker(options: { value: string[]; multiple: boolean; single?: "choose" | "radio"; maxItems?: number; disabled?: boolean }) {
  const changes: Array<{ next: string[]; toggled: string }> = [];
  renderIntl(createElement(ChannelPicker, {
    channels,
    value: options.value,
    onChange: (next: string[], toggled: Channel) => { changes.push({ next, toggled: toggled.id }); },
    ...(options.multiple
      ? { multiple: true as const, ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}) }
      : options.single === "radio"
        ? { multiple: false as const, single: "radio" as const, onChange: (next: string[]) => { changes.push({ next, toggled: next[0] ?? "" }); } }
        : { multiple: false as const, single: "choose" as const }),
    ...(options.disabled !== undefined ? { disabled: options.disabled } : {}),
  }));
  return changes;
}

test("ChannelPicker multiple toggles checkbox rows", () => {
  const changes = renderChannelPicker({ value: ["c-general"], multiple: true });
  const general = screen.getByRole("checkbox", { name: "#general" });
  assert.equal(general.getAttribute("aria-checked"), "true");
  fireEvent.click(screen.getByRole("checkbox", { name: "#design" }));
  fireEvent.click(general);
  assert.deepEqual(changes, [
    { next: ["c-general", "c-design"], toggled: "c-design" },
    { next: [], toggled: "c-general" },
  ]);
});

test("ChannelPicker single rows are buttons that choose one channel", () => {
  const changes = renderChannelPicker({ value: ["c-general"], multiple: false, single: "choose" });
  assert.equal(screen.queryByRole("checkbox") === null, true);
  fireEvent.keyDown(screen.getByRole("button", { name: "#design" }), { key: "Enter" });
  assert.deepEqual(changes, [{ next: ["c-design"], toggled: "c-design" }]);
});

test("ChannelPicker single radio holds one channel in a form", () => {
  const changes = renderChannelPicker({ value: ["c-general"], multiple: false, single: "radio" });
  assert.equal(screen.queryByRole("button") === null, true);
  assert.equal(screen.getByRole("radio", { name: "general" }).getAttribute("aria-checked"), "true");
  assert.equal(screen.getByRole("radio", { name: "design" }).getAttribute("aria-checked"), "false");
  fireEvent.click(screen.getByText("design"));
  assert.deepEqual(changes, [{ next: ["c-design"], toggled: "c-design" }]);
});

test("a single radio picker's None row clears it; the radio sits at the row's end", () => {
  const changes: Array<{ next: string[] }> = [];
  renderIntl(createElement(ChannelPicker, {
    channels, value: ["c-general"], multiple: false, single: "radio", noneLabel: "None",
    onChange: (next: string[]) => { changes.push({ next }); },
  }));
  const rows = screen.getAllByRole("radio");
  assert.equal(rows[0]?.getAttribute("aria-checked"), "false");
  assert.equal(rows[0]?.closest("label")?.textContent, "None");
  // The radio comes after the name, at the row's end, as a checkbox does.
  const general = screen.getByRole("radio", { name: "general" });
  const name = screen.getByText("general");
  assert.equal(Boolean(name.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING), true);
  fireEvent.click(screen.getByText("None"));
  assert.deepEqual(changes, [{ next: [] }]);

  cleanup();
  const memberChanges: string[][] = [];
  renderIntl(createElement(MemberPicker, {
    presentation: "selectable", candidates, kinds: ["human", "agent"], value: ["agent-wug"], multiple: false, noneLabel: "None",
    onChange: (next: string[]) => { memberChanges.push(next); },
  }));
  assert.equal(screen.getAllByRole("radio")[0]?.closest("label")?.textContent, "None");
  fireEvent.click(screen.getByText("None"));
  assert.deepEqual(memberChanges, [[]]);
});

test("ChannelPicker maxItems and disabled block rows", () => {
  const changes = renderChannelPicker({ value: ["c-general"], multiple: true, maxItems: 1 });
  const design = screen.getByRole("checkbox", { name: "#design" });
  assert.equal(design.getAttribute("aria-disabled"), "true");
  assert.equal(design.getAttribute("tabindex"), "-1");
  fireEvent.click(design);
  assert.deepEqual(changes, []);

  cleanup();
  const disabledChanges = renderChannelPicker({ value: [], multiple: true, disabled: true });
  fireEvent.click(screen.getByRole("checkbox", { name: "#general" }));
  assert.deepEqual(disabledChanges, []);
});

// A channel the caller can get but doesn't hold yet: drawn as any row, and a
// press gets it, then toggles it as its own row would.
test("ChannelPicker pending rows look like channel rows; a press gets the channel and selects it, a keyboard press moves focus to its row, null selects nothing", async () => {
  const ops = channel({ id: "c-ops", name: "ops" });
  let answer: Channel | null = ops;
  let release: () => void = () => {};
  const resolved: string[] = [];
  const changes: Array<{ next: string[]; toggled: string }> = [];
  function Harness() {
    const [value, setValue] = useState<string[]>(["c-general"]);
    const [held, setHeld] = useState<Channel[]>([channels[0]!]);
    const got = held.some((row) => row.id === "c-ops");
    return createElement(ChannelPicker, {
      channels: held,
      value,
      multiple: true,
      optionAriaLabel: (name: string) => `Pick ${name}`,
      pending: got ? [] : [{
        key: "new-ops",
        title: "ops",
        media: createElement("span", { "data-testid": "ops-media" }),
        end: createElement("span", { "data-testid": "ops-end" }, "hint"),
        resolve: () => new Promise<Channel | null>((resolve) => {
          resolved.push("new-ops");
          release = () => resolve(answer);
        }),
      }],
      onChange: (next: string[], toggled: Channel) => {
        changes.push({ next, toggled: toggled.id });
        setValue(next);
        setHeld((rows) => (rows.some((row) => row.id === toggled.id) ? rows : [...rows, toggled]));
      },
    });
  }

  // Resolves to nothing: busy meanwhile, then nothing selected.
  answer = null;
  renderIntl(createElement(Harness));
  const row = screen.getByTestId("channel-picker-option-new-ops");
  assert.equal(row.getAttribute("role"), "checkbox");
  assert.equal(row.getAttribute("aria-checked"), "false");
  assert.equal(row.getAttribute("aria-label"), "Pick ops");
  assert.equal(row.className, screen.getByTestId("channel-picker-option-c-general").className.replace("font-bold", "font-medium"), "the channel rows' look");
  assert.ok(row.querySelector("[data-testid='ops-media']") && row.querySelector("[data-testid='ops-end']"));
  fireEvent.click(row);
  await waitFor(() => assert.equal(row.getAttribute("aria-busy"), "true"));
  assert.equal(row.getAttribute("aria-disabled"), "true");
  fireEvent.click(row);
  assert.deepEqual(resolved, ["new-ops"], "no second press while it resolves");
  release();
  await waitFor(() => assert.equal(row.getAttribute("aria-busy"), null));
  assert.deepEqual(changes, []);

  // From the keyboard: the channel is selected as its row would be, and focus moves to that row.
  answer = ops;
  row.focus();
  fireEvent.keyDown(row, { key: "Enter" });
  await waitFor(() => assert.equal(resolved.length, 2));
  release();
  await waitFor(() => assert.deepEqual(changes, [{ next: ["c-general", "c-ops"], toggled: "c-ops" }]));
  await waitFor(() => assert.equal(document.activeElement?.getAttribute("data-testid"), "channel-picker-option-c-ops"));
  assert.equal(document.activeElement?.getAttribute("aria-checked"), "true");
  assert.ok(screen.queryByTestId("channel-picker-option-new-ops") === null);
});

test("useChannelPickerCandidates scopes joined and visible channels", () => {
  useChannelStore.setState({
    channels: [
      channel({ id: "c-joined", name: "joined" }),
      channel({ id: "c-open", name: "open", joined: false }),
      channel({ id: "c-archived", name: "archived", archivedAt: "2026-10-02T00:00:00.000Z" }),
      channel({ id: "c-thread", name: "thread", type: "thread" }),
    ],
  } as never);
  function Harness({ scope }: { scope: ChannelPickerScope }) {
    const scoped = useChannelPickerCandidates(scope);
    return createElement(ChannelPicker, { channels: scoped, value: [], onChange: () => {}, multiple: true });
  }
  const optionIds = () => screen.queryAllByRole("checkbox")
    .map((row) => row.getAttribute("data-testid") ?? "")
    .join(",");

  renderIntl(createElement(Harness, { scope: "joined" }));
  assert.equal(optionIds(), "channel-picker-option-c-joined");

  cleanup();
  renderIntl(createElement(Harness, { scope: "visible" }));
  assert.equal(optionIds(), "channel-picker-option-c-joined,channel-picker-option-c-open");
});

test("useChannelPickerCandidates lists the Lounges held here after the channels while Lounges are on: \"joined\" those one may post in, \"visible\" every active one", () => {
  const lounge = (id: string, overrides: Partial<Channel> = {}) => channel({ id, name: `_lounge-${id}`, loungeAgentId: `agent-${id}`, joined: false, ...overrides });
  useChannelStore.setState({
    channels: [channel({ id: "c-joined", name: "joined" })],
    loungeChannels: [lounge("open"), lounge("readonly", { canPost: false }), lounge("archived", { archivedAt: "2026-10-02T00:00:00.000Z" })],
  } as never);
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
  let ids: string[] = [];
  function Harness({ scope }: { scope: ChannelPickerScope }) {
    ids = useChannelPickerCandidates(scope).map((candidate) => candidate.id);
    return null;
  }
  renderIntl(createElement(Harness, { scope: "joined" }));
  assert.deepEqual(ids, ["c-joined"], "Lounges off: channels only");

  cleanup();
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  renderIntl(createElement(Harness, { scope: "joined" }));
  assert.deepEqual(ids, ["c-joined", "open"]);
  cleanup();
  renderIntl(createElement(Harness, { scope: "visible" }));
  assert.deepEqual(ids, ["c-joined", "open", "readonly"]);

  // A Guest has no Lounges.
  cleanup();
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "guest" } } as never);
  renderIntl(createElement(Harness, { scope: "joined" }));
  assert.deepEqual(ids, ["c-joined"]);
});

test("Create task's channel select lists the Lounges held here where one may write tasks, by their titles, after the channels", async () => {
  const { useCreateTaskChannel } = await import("../src/components/task/createTaskForm");
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
  useAgentStore.setState({ agents: [{ id: "agent-kate", name: "kate", displayName: "Kate", status: "active" }] } as never);
  useChannelStore.setState({
    channels: [channel({ id: "c-general", name: "general" })],
    loungeChannels: [
      channel({ id: "lounge-kate", name: "_lounge-kate-1234", loungeAgentId: "agent-kate", joined: false }),
      channel({ id: "lounge-ro", name: "_lounge-ro-5678", loungeAgentId: "agent-ro", joined: false, canPost: false }),
    ],
  } as never);
  let options: { value: string; label: string }[] = [];
  let picked: string | null = null;
  function Harness() {
    const form = useCreateTaskChannel(undefined, "lounge-kate");
    options = form.channelOptions;
    picked = form.pickedChannelId;
    return null;
  }
  renderIntl(createElement(Harness));
  assert.deepEqual(options, [{ value: "c-general", label: "#general" }], "Lounges off: channels only");

  cleanup();
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  renderIntl(createElement(Harness));
  assert.deepEqual(options, [{ value: "c-general", label: "#general" }, { value: "lounge-kate", label: "Kate's Lounge" }]);
  assert.equal(picked, "lounge-kate", "a Lounge the page starts from is the one picked");
});

test("forward list: destinations picked from search count toward the 10-destination cap", async () => {
  const { default: ForwardComposerTargetList } = await import("../src/components/message/ForwardComposerTargetList");
  const { localSelectionKey } = await import("../src/components/message/forwardComposerModel");
  const targets = Array.from({ length: 12 }, (_, i) => channel({ id: `c-${i}`, name: `room-${i}` }));
  const selected = new Map<string, { key: string; label: string }>();
  // Three destinations picked from search (not in the local list) …
  for (const id of ["s-1", "s-2", "s-3"]) selected.set(`search:${id}`, { key: `search:${id}`, label: id });
  // … and seven local rows: 10 in all, so every other local row is blocked.
  for (const target of targets.slice(0, 7)) {
    const key = localSelectionKey("server-1", target.id);
    selected.set(key, { key, label: target.name });
  }
  renderIntl(createElement(ForwardComposerTargetList, {
    currentServerId: "server-1",
    isSearchMode: false,
    lowerQuery: "",
    searchResults: [],
    searchLoading: false,
    searchFailed: false,
    filteredTargets: targets,
    channelTargets: targets,
    dmTargets: [],
    channelLocalMembership: {},
    selectedDestinations: selected as never,
    joinInFlight: false,
    isMobile: false,
    mobileMultiSelect: false,
    chooseDestination: () => {},
    retrySearch: () => {},
  }));
  assert.equal(screen.getByTestId("forward-target-c-6").getAttribute("aria-disabled"), "false");
  assert.equal(screen.getByTestId("forward-target-c-7").getAttribute("aria-disabled"), "true");
  assert.equal(screen.getByTestId("forward-target-c-11").getAttribute("aria-disabled"), "true");
});

// An agent's private chat and its Lounge are two destinations, each saying
// where it lands (design/patterns/lists.md#an-agents-two-conversations):
// huxijin couldn't tell where a forward to an agent went (#proj-chat:60474c8f).

const SIDES_NOVA = { id: "agent-1", name: "nova", displayName: "Nova", status: "active" } as Agent;

function sidesChannel(overrides: Partial<Channel>): Channel {
  return { id: "c", serverId: "server-1", name: "general", description: null, type: "channel", joined: true, createdAt: "2026-12-01T00:00:00.000Z", ...overrides } as Channel;
}

const AGENT_DM = sidesChannel({ id: "dm-agent", name: "dm-agent", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova", peerDisplayName: "Nova" });
const HUMAN_DM = sidesChannel({ id: "dm-human", name: "dm-human", type: "dm", peerType: "user", peerId: "user-2", peerName: "mei" });
const LOUNGE = sidesChannel({ id: "lounge-1", name: "_lounge-agent-1", loungeAgentId: "agent-1", joined: false });

const sidesNoop = () => {};

function renderSidesPicker(loungesOn: boolean, channels: Channel[]) {
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
  if (loungesOn) setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [SIDES_NOVA] } as never);
  useChannelStore.setState({ dmChannels: [AGENT_DM, HUMAN_DM], loungeChannels: [LOUNGE] } as never);
  // The list draws the hint at the row's end (the Forward list: "Private chat" / "Visible to everyone").
  const rowEnd = (c: Channel) => {
    const side = channelSide(c, loungesOn);
    return side ? createElement("span", { "data-testid": `side-${side}` }, side) : null;
  };
  renderIntl(createElement(ChannelPicker, { channels, value: [], onChange: sidesNoop, multiple: true, optionTestIdPrefix: "row-", rowEnd }));
}

test("with Lounges on, an agent's DM says Private chat and its Lounge is a row of its own", () => {
  renderSidesPicker(true, [AGENT_DM, LOUNGE, HUMAN_DM]);
  const dm = screen.getByTestId("row-dm-agent");
  assert.match(dm.textContent ?? "", /private/);
  assert.equal(dm.getAttribute("aria-label"), "Nova (private chat)");
  const lounge = screen.getByTestId("row-lounge-1");
  assert.match(lounge.textContent ?? "", /Nova's Lounge/);
  assert.match(lounge.textContent ?? "", /lounge/);
  assert.doesNotMatch(lounge.textContent ?? "", /_lounge/);
  assert.equal(lounge.getAttribute("aria-label"), "Nova's Lounge");
  // A person has no Lounge: their DM is unchanged.
  assert.doesNotMatch(screen.getByTestId("row-dm-human").textContent ?? "", /private/);
});

test("with Lounges off, an agent's DM row is as before", () => {
  renderSidesPicker(false, [AGENT_DM, HUMAN_DM]);
  const dm = screen.getByTestId("row-dm-agent");
  assert.equal(dm.getAttribute("aria-label"), "@Nova");
  assert.ok(screen.queryByTestId("side-private") === null, "no private-chat hint");
});

test("the Forward list shows only the chosen kinds, keeps what is ticked, and says when nothing is left", async () => {
  const { default: ForwardComposerTargetList } = await import("../src/components/message/ForwardComposerTargetList");
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [SIDES_NOVA] } as never);
  useChannelStore.setState({ dmChannels: [AGENT_DM, HUMAN_DM], loungeChannels: [LOUNGE] } as never);
  const general = sidesChannel({ id: "ch-general", name: "general" });
  const cleared: string[] = [];
  const props = (kinds: ("private" | "channel" | "conversation" | "lounge")[]) => ({
    currentServerId: "server-1", isSearchMode: false, lowerQuery: "", searchResults: [], searchLoading: false, searchFailed: false,
    filteredTargets: [general, LOUNGE, AGENT_DM, HUMAN_DM], channelTargets: [general], dmTargets: [AGENT_DM, HUMAN_DM],
    loungeTargets: [LOUNGE], channelLocalMembership: {},
    selectedDestinations: new Map([["channel:server-1:ch-general", { key: "channel:server-1:ch-general", label: "#general" }]]),
    joinInFlight: false, isMobile: false, mobileMultiSelect: false, chooseDestination: sidesNoop, retrySearch: sidesNoop,
    kinds, clearKinds: () => { cleared.push("clear"); },
  });
  const view = renderIntl(createElement(ForwardComposerTargetList, props(["private", "lounge"]) as never));
  assert.ok(screen.queryByTestId("forward-target-ch-general") === null, "a channel is hidden");
  assert.ok(screen.queryByTestId("forward-target-lounge-1") !== null, "the Lounge shows");
  assert.ok(screen.queryByTestId("forward-target-dm-agent") !== null, "the agent's private chat shows");
  assert.ok(screen.queryByTestId("forward-target-dm-human") !== null, "a person's DM is a private chat too");
  view.unmount();
  renderIntl(createElement(ForwardComposerTargetList, { ...props(["conversation"]), filteredTargets: [general] } as never));
  assert.ok(screen.queryByTestId("forward-kind-filter-empty") !== null, "nothing left: the empty state");
  fireEvent.click(screen.getByText("Clear filter"));
  assert.deepEqual(cleared, ["clear"]);
});

test("the Forward kind filter shows a tag per kind and names them all, never with \"and\"", async () => {
  const { ForwardKindFilter } = await import("../src/components/message/ForwardKindFilter");
  const all = ["private", "channel", "conversation", "lounge"] as const;
  const view = renderIntl(createElement(ForwardKindFilter, { kinds: all, value: ["lounge", "private"], onChange: sidesNoop }));
  // A tag per kind with its own ×, in the order they were picked (jsdom has no layout, so the
  // responsive fit keeps one and folds the rest into +N); the trigger names them all; a × clears the filter.
  assert.ok(screen.getByRole("button", { name: "Remove Lounges" }));
  assert.equal(screen.getByRole("combobox").getAttribute("aria-label"), "Destinations: Lounges, Private chats");
  assert.ok(screen.getByRole("button", { name: "Clear filter" }));
  assert.equal(screen.getByRole("group", { name: "Destinations" }).getAttribute("data-has-value"), "");
  view.unmount();
  // A kind's name can hold "and" (Threads & tasks): the trigger's name lists the kinds, never joined with "and".
  const withThreads = renderIntl(createElement(ForwardKindFilter, { kinds: all, value: ["conversation", "lounge", "private"], onChange: sidesNoop }));
  assert.equal(screen.getByRole("combobox").getAttribute("aria-label"), "Destinations: Threads & tasks, Lounges, Private chats");
  withThreads.unmount();
  // Unset it is the filter's name, with no clear ×.
  renderIntl(createElement(ForwardKindFilter, { kinds: all, value: [], onChange: sidesNoop }));
  assert.equal(screen.getByRole("combobox").getAttribute("aria-label"), "Destinations");
  assert.ok(screen.queryByRole("button", { name: "Clear filter" }) === null);
});

// Wherever an agent is found, its Lounge is found beside it, whether this
// client holds that Lounge or not (searching "Kate" under the Lounge filter
// found nothing when her Lounge had never been opened here).
test("Forward search: an agent whose Lounge isn't held gets a Lounge row after it, under the Lounge filter too; picking it opens the Lounge and picks its channel", async () => {
  const { default: ForwardComposerTargetList } = await import("../src/components/message/ForwardComposerTargetList");
  const { localSelectionKey } = await import("../src/components/message/forwardComposerModel");
  useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  const kate = { id: "agent-kate", name: "kate", displayName: "Kate", status: "active" } as Agent;
  const gone = { id: "agent-gone", name: "kate-old", displayName: "Kate Old", status: "active", deletedAt: "2026-11-01T00:00:00.000Z" } as Agent;
  useAgentStore.setState({ agents: [kate, gone] } as never);
  const kateLounge = sidesChannel({ id: "lounge-kate", name: "_lounge-kate-1234", loungeAgentId: "agent-kate", joined: false });
  const opened: string[] = [];
  let fail = false;
  useChannelStore.setState({
    dmChannels: [], loungeChannels: [], dmlessLounges: [],
    openLounge: async (agentId: string) => {
      opened.push(agentId);
      if (fail) throw new Error("boom");
      return { channel: kateLounge, joined: false, canPost: true };
    },
  } as never);
  const toasts: string[] = [];
  setToastManager({ add: (toast: { title: string }) => { toasts.push(toast.title); return "t"; } } as never);
  const agentHit = (id: string, title: string) => ({
    type: "agent", channelType: null, id, title, subtitle: "agent", avatarUrl: null, channelId: null,
    joined: null, dmExists: false, canForwardNow: false, requiredAction: "create_dm",
  });
  const chosen: { key: string; label: string; localTarget?: Channel }[] = [];
  const props = (kinds: ("private" | "lounge")[]) => ({
    currentServerId: "server-1", isSearchMode: true, lowerQuery: "kate",
    searchResults: [agentHit("agent-kate", "Kate"), agentHit("agent-gone", "Kate Old")],
    searchLoading: false, searchFailed: false, filteredTargets: [], channelTargets: [], dmTargets: [], loungeTargets: [],
    channelLocalMembership: {}, selectedDestinations: new Map(), joinInFlight: false, isMobile: false, mobileMultiSelect: false,
    chooseDestination: (entry: { key: string; label: string; localTarget?: Channel }) => { chosen.push(entry); },
    retrySearch: sidesNoop, kinds, clearKinds: sidesNoop,
  });
  try {
    const all = renderIntl(createElement(ForwardComposerTargetList, props([]) as never));
    const ids = screen.getAllByRole("checkbox").map((row) => row.getAttribute("data-testid"));
    assert.deepEqual(ids, ["forward-search-target-agent-agent-kate", "forward-target-lounge-agent-agent-kate", "forward-search-target-agent-agent-gone"], "the private chat, then its Lounge; a deleted agent has none");
    const row = screen.getByTestId("forward-target-lounge-agent-agent-kate");
    assert.match(row.textContent ?? "", /Kate's Lounge/);
    assert.match(row.textContent ?? "", /Visible to everyone/);
    assert.ok(row.querySelector("[data-testid='lounge-avatar-badge']") !== null, "the agent's face with the Lounge mark");
    all.unmount();

    // The Lounge filter alone: the agent's private chat is hidden, its Lounge still shows.
    renderIntl(createElement(ForwardComposerTargetList, props(["lounge"]) as never));
    assert.ok(screen.queryByTestId("forward-search-target-agent-agent-kate") === null, "the private chat is filtered out");
    fireEvent.click(screen.getByTestId("forward-target-lounge-agent-agent-kate"));
    await waitFor(() => assert.equal(chosen.length, 1));
    assert.deepEqual(opened, ["agent-kate"]);
    assert.equal(chosen[0]!.key, localSelectionKey("server-1", "lounge-kate"), "the real channel is picked, as its held row would be");
    assert.equal(chosen[0]!.label, "Kate's Lounge");
    assert.equal(chosen[0]!.localTarget?.id, "lounge-kate");

    // From the keyboard: once the Lounge is held, its own row takes the not-held one's place, and the focus moves to it.
    const keyboard = renderIntl(createElement(ForwardComposerTargetList, props(["lounge"]) as never));
    const notHeld = keyboard.getAllByTestId("forward-target-lounge-agent-agent-kate").at(-1)!;
    notHeld.focus();
    fireEvent.keyDown(notHeld, { key: " " });
    await waitFor(() => assert.equal(chosen.length, 2));
    keyboard.rerender(createElement(TestIntlProvider, null, createElement(ForwardComposerTargetList, {
      ...props(["lounge"]),
      loungeTargets: [kateLounge],
      selectedDestinations: new Map([[localSelectionKey("server-1", "lounge-kate"), chosen[1]]]),
    } as never)));
    await waitFor(() => assert.equal((document.activeElement as HTMLElement | null)?.getAttribute("data-testid"), "forward-target-lounge-kate"));
    assert.equal((document.activeElement as HTMLElement).getAttribute("aria-checked"), "true", "focused, and picked");
    keyboard.unmount();

    // Opening it fails: said in a toast, nothing picked.
    fail = true;
    fireEvent.click(screen.getByTestId("forward-target-lounge-agent-agent-kate"));
    await waitFor(() => assert.deepEqual(toasts, ["Couldn't open the Lounge. Try again."]));
    assert.equal(chosen.length, 2, "nothing more picked");
  } finally {
    setToastManager(null);
  }
});
