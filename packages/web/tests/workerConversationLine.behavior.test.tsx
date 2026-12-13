// Worker observability, step 4 (docs/contracts/worker-events.md, the
// conversation's line; Kirby/Sage/Tenny decisions 2026-11-25): above a thread's
// or task conversation's composer, read on open and kept by
// `conversation:worker:state`; gone on `none`; ONE line for several agents with
// a popover; an agent typing here shows as typing instead; a stall and a person
// waiting 2 minutes are warnings, a long tool call is not; the joint / privacy
// version names no Worker or tool; Live agent activity off keeps it, reduced;
// one line in the slot (typing wins); agents named from the conversation's
// members; the line and its popover rows open the popover and the agent.
// Flag off: nothing read, nothing shown.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ConversationWorkerState } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentTypingLine, AgentTypingListEnd } from "../src/components/message/AgentTypingLine";
import { useConversationWorkerStore } from "../src/components/message/conversationWorkerState";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), flagOn: true, handlers: new Map<string, Set<(data: unknown) => void>>() }));
vi.mock("../src/api/client", () => ({ default: { get: fixture.get } }));
vi.mock("../src/api/socket", () => ({
  getSocket: () => ({
    connected: true,
    on: (event: string, handler: (data: unknown) => void) => {
      if (!fixture.handlers.has(event)) fixture.handlers.set(event, new Set());
      fixture.handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (data: unknown) => void) => { fixture.handlers.get(event)?.delete(handler); },
  }),
}));
const nav = vi.hoisted(() => ({ toAgent: vi.fn() }));
vi.mock("../src/hooks/useAppNavigate", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAppNavigate: () => nav,
}));
vi.mock("../src/store/serverFeatureFlags", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useServerFeatureFlag: (key: string) => {
    const enabled = key === WORKER_V1_FEATURE_FLAG_KEY && fixture.flagOn;
    return { resolved: true, enabled, state: enabled ? "enabled" : "disabled", variant: null };
  },
}));

const NOW = Date.parse("2026-11-25T10:12:00.000Z");
const THREAD = { channelId: "ch-1", parentMessageId: "root-1" } as const;

/** The line listens once its socket module has loaded (a tick after mount): pushes before that would be lost. */
async function listening() {
  await waitFor(() => expect(fixture.handlers.get("conversation:worker:state")?.size ?? 0).toBeGreaterThan(0));
}

function push(state: ConversationWorkerState) {
  act(() => { for (const handler of fixture.handlers.get("conversation:worker:state") ?? []) handler(state); });
}

const state = (overrides: Partial<ConversationWorkerState> = {}): ConversationWorkerState => ({
  channelId: "ch-1",
  parentMessageId: "root-1",
  agentId: "agent-sage",
  worker: "w3",
  state: "handling",
  sinceAt: "2026-11-25T10:00:00.000Z",
  ...overrides,
});

function mount(workerAgents?: ReadonlyMap<string, { name: string; displayName: string }>) {
  return render(
    <TestIntlProvider>
      <div className="relative">
        <AgentTypingLine channelId="ch-1" parentMessageId="root-1" workerConversation={THREAD} workerAgents={workerAgents} />
      </div>
    </TestIntlProvider>,
  );
}

/** The line: who · tail, and its tone. */
const line = () => {
  const el = screen.queryByTestId("worker-conversation-line");
  return el ? [el.textContent, el.getAttribute("data-tone")] : null;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fixture.flagOn = true;
  useAgentStore.setState({ agents: [{ id: "agent-sage", name: "Sage", displayName: "Sage" }, { id: "agent-kirby", name: "Kirby", displayName: "Kirby" }] as never });
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useAgentTypingStore.setState({ byChannel: {} });
  useConversationWorkerStore.setState({ byConversation: {}, pushedAtMs: {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.get.mockReset();
  nav.toAgent.mockReset();
  fixture.handlers.clear();
});

test("flag off: nothing read, nothing listened to, no line", () => {
  fixture.flagOn = false;
  mount();
  expect(fixture.get).not.toHaveBeenCalled();
  expect(fixture.handlers.get("conversation:worker:state")?.size ?? 0).toBe(0);
  expect(line()).toBeNull();
});

test("one agent: Sage's line, counting up; a push changes it; none removes it; another conversation's push changes nothing", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state({ doing: "tool", tool: "Bash" })] } });
  mount();
  await listening();
  expect(fixture.get).toHaveBeenCalledWith("/conversations/worker-state", { params: { channelId: "ch-1", parentMessageId: "root-1" } });
  await waitFor(() => expect(line()).toEqual(["Worker w3 of @Sage is handling this · 12m · running Bash", "default"]));
  push(state({ state: "waiting", waitingSinceAt: "2026-11-25T10:09:00.000Z", waitingFrom: "alice" }));
  expect(line()).toEqual(["Worker w3 of @Sage is handling this · @alice waiting 3m", "warning"]);
  push(state({ state: "waiting", waitingSinceAt: "2026-11-25T10:11:00.000Z" }));
  expect(line()).toEqual(["Worker w3 of @Sage is handling this · someone waiting 1m", "default"]);
  push(state({ worker: undefined, state: "handed_back", waitingSinceAt: "2026-11-25T10:05:00.000Z", waitingFrom: "alice" }));
  expect(line()).toEqual(["@alice's message went back to @Sage · waiting 7m", "warning"]);
  push(state({ worker: undefined, state: "handed_back", waitingSinceAt: "2026-11-25T10:05:00.000Z" }));
  expect(line()).toEqual(["A message went back to @Sage · waiting 7m", "warning"]);
  push(state({ parentMessageId: "root-2", state: "none" }));
  expect(line()).not.toBeNull();
  push(state({ state: "none" }));
  expect(line()).toBeNull();
});

test("stalled is a warning (from quietSinceAt); 10 minutes in a tool is not; joint/privacy names no Worker or tool", async () => {
  fixture.get.mockResolvedValue({ data: { states: [] } });
  mount();
  await listening();
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  push({ ...state({ state: "stalled", doing: "model" }), quietSinceAt: "2026-11-25T09:59:00.000Z" } as ConversationWorkerState);
  expect(line()).toEqual(["Worker w3 of @Sage · no activity for 13m", "warning"]);
  push({ ...state({ doing: "tool", tool: "Bash" }), quietSinceAt: "2026-11-25T10:00:00.000Z" } as ConversationWorkerState);
  expect(line()).toEqual(["Worker w3 of @Sage · in Bash for 12m", "default"]);
  // An older server (no quietSinceAt): the stall counts from 10 minutes before this page saw it.
  push(state({ state: "stalled", doing: "model" }));
  expect(line()).toEqual(["Worker w3 of @Sage · no activity for 10m", "warning"]);
  push(state({ worker: undefined }));
  expect(line()).toEqual(["A Worker of @Sage is handling this · 12m", "default"]);
  // Joint/privacy stalled: a warning only when the state says since when.
  push(state({ worker: undefined, state: "stalled" }));
  expect(line()).toEqual(["A Worker of @Sage is handling this · 12m", "default"]);
  push({ ...state({ worker: undefined, state: "stalled" }), quietSinceAt: "2026-11-25T10:00:00.000Z" } as ConversationWorkerState);
  expect(line()).toEqual(["A Worker of @Sage · no activity for 12m", "warning"]);
});

test("Live agent activity off: the line stays, reduced (no tool)", async () => {
  useAppearanceStore.setState({ showLiveAgentActivityBar: false });
  fixture.get.mockResolvedValue({ data: { states: [{ ...state({ doing: "tool", tool: "Bash" }), quietSinceAt: "2026-11-25T09:50:00.000Z" }] } });
  mount();
  await listening();
  await waitFor(() => expect(line()).toEqual(["Worker w3 of @Sage is handling this · 12m", "default"]));
});

test("several agents: ONE line, the longest time or the most urgent warning; it opens a popover with one row per agent", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state({ sinceAt: "2026-11-25T10:05:00.000Z" }), state({ agentId: "agent-kirby", worker: "w1" })] } });
  mount();
  await listening();
  await waitFor(() => expect(line()).toEqual(["2 Workers are handling this · 12m", "default"]));
  push(state({ agentId: "agent-kirby", worker: "w1", state: "waiting", waitingSinceAt: "2026-11-25T10:09:00.000Z", waitingFrom: "alice" }));
  expect(line()).toEqual(["2 Workers are handling this · @alice waiting 3m", "warning"]);
  fireEvent.click(screen.getByTestId("worker-conversation-trigger"));
  await waitFor(() => expect(screen.getAllByTestId("worker-conversation-popover-row").length).toBe(2));
  expect(screen.getByTestId("worker-conversation-popover").textContent).toContain("Workers handling this conversation");
  expect(screen.getAllByTestId("worker-conversation-popover-row").map((row) => row.textContent)).toEqual([
    "Kirbyw1Worker w1 of @Kirby is handling this · @alice waiting 3m",
    "Sagew3Worker w3 of @Sage is handling this · 7m",
  ]);
});

test("while anyone types here the typing line has the slot; the Worker line comes back after", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state(), state({ agentId: "agent-kirby", worker: "w1" })] } });
  mount();
  await listening();
  await waitFor(() => expect(line()?.[0]).toBe("2 Workers are handling this · 12m"));
  act(() => {
    useAgentTypingStore.setState({ byChannel: { "ch-1": [{ agentId: "agent-sage", callId: "c1", channelId: "ch-1", parentMessageId: "root-1", startedAt: NOW, deadline: NOW + 60_000 }] } });
  });
  expect(line()).toBeNull();
  expect(screen.getByTestId("agent-typing-line").textContent).toContain("Sage");
  act(() => { useAgentTypingStore.setState({ byChannel: {} }); });
  expect(line()).toEqual(["2 Workers are handling this · 12m", "default"]);
});

test("one agent's line opens the popover too; a row opens that agent's page and closes the popover", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state()] } });
  mount();
  await listening();
  await waitFor(() => expect(line()).not.toBeNull());
  fireEvent.click(screen.getByTestId("worker-conversation-trigger"));
  await waitFor(() => expect(screen.getAllByTestId("worker-conversation-popover-row").length).toBe(1));
  fireEvent.click(screen.getByTestId("worker-conversation-popover-row").querySelector("button")!);
  expect(nav.toAgent).toHaveBeenCalledWith("agent-sage");
  await waitFor(() => expect(screen.queryAllByTestId("worker-conversation-popover").length).toBe(0));
});

test("an agent is named from the conversation's members (another server's too); one nobody can name is 'A Worker'", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state({ agentId: "agent-otto", worker: undefined }), state({ agentId: "agent-ghost", worker: undefined, state: "waiting", waitingSinceAt: "2026-11-25T10:09:00.000Z" })] } });
  mount(new Map([["agent-otto", { name: "otto", displayName: "Otto" }]]));
  await listening();
  await waitFor(() => expect(line()?.[0]).toBe("2 Workers are handling this · someone waiting 3m"));
  fireEvent.click(screen.getByTestId("worker-conversation-trigger"));
  await waitFor(() => expect(screen.getAllByTestId("worker-conversation-popover-row").length).toBe(2));
  const rows = screen.getAllByTestId("worker-conversation-popover-row");
  expect(rows.map((row) => row.textContent)).toEqual([
    "A Worker of an agent hereA Worker is handling this · someone waiting 3m",
    "OttoA Worker of @otto is handling this · 12m",
  ]);
  // Nobody to open for the one that can't be named.
  expect(rows[0]!.querySelector("button")).toBeNull();
  expect(screen.queryAllByText(/@Agent/).length).toBe(0);
});

test("a reconnect reads again", async () => {
  fixture.get.mockResolvedValueOnce({ data: { states: [] } }).mockResolvedValueOnce({ data: { states: [state()] } });
  mount();
  await listening();
  await waitFor(() => expect(fixture.get).toHaveBeenCalledTimes(1));
  act(() => { for (const handler of fixture.handlers.get("connect") ?? []) handler(undefined); });
  await waitFor(() => expect(line()).not.toBeNull());
});

test("a push that lands while the open read is out wins over that older read", async () => {
  let answer!: (value: unknown) => void;
  fixture.get.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  mount();
  await listening();
  vi.setSystemTime(NOW + 1_000);
  push(state({ state: "none" }));
  push(state({ agentId: "agent-kirby", worker: "w1", doing: "tool", tool: "Bash" }));
  await act(async () => { answer({ data: { states: [state(), state({ agentId: "agent-kirby", worker: "w1" })] } }); });
  // Sage's none and Kirby's tool came after the read was sent: the read's older Sage line and tool-less Kirby line lose.
  expect(line()).toEqual(["Worker w1 of @Kirby is handling this · 12m · running Bash", "default"]);
});

test("a conversation opened again shows nothing until its own read answers (no stale line from the last time)", async () => {
  fixture.get.mockResolvedValueOnce({ data: { states: [state()] } });
  const first = mount();
  await listening();
  await waitFor(() => expect(line()).not.toBeNull());
  first.unmount();
  let answer!: (value: unknown) => void;
  fixture.get.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  mount();
  await listening();
  expect(line()).toBeNull();
  await act(async () => { answer({ data: { states: [state({ agentId: "agent-kirby", worker: "w1" })] } }); });
  expect(line()).toEqual(["Worker w1 of @Kirby is handling this · 12m", "default"]);
});

test("the list's end keeps one row: the Worker line or the typing line, never both", async () => {
  fixture.get.mockResolvedValue({ data: { states: [state({ agentId: "agent-kirby", worker: "w1" })] } });
  render(
    <TestIntlProvider>
      <div className="relative">
        <AgentTypingLine channelId="ch-1" parentMessageId="root-1" workerConversation={THREAD} />
        <AgentTypingListEnd channelId="ch-1" parentMessageId="root-1" workerConversation={THREAD} />
      </div>
    </TestIntlProvider>,
  );
  await waitFor(() => expect(line()).not.toBeNull());
  expect(screen.getByTestId("agent-typing-list-end").className).toContain("h-7.5");
  act(() => {
    useAgentTypingStore.setState({ byChannel: { "ch-1": [{ agentId: "agent-sage", callId: "c1", channelId: "ch-1", parentMessageId: "root-1", startedAt: NOW, deadline: NOW + 60_000 }] } });
  });
  expect(line()).toBeNull();
  expect(screen.getByTestId("agent-typing-list-end").className).toContain("h-7.5");
  expect(document.querySelector("[data-agent-typing-rows]")).toBeNull();
});

test("an agent nobody can name: stalled keeps the warning, a hand-back still shows, a long tool call is the working line", async () => {
  fixture.get.mockResolvedValue({ data: { states: [] } });
  mount();
  await listening();
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  push({ ...state({ agentId: "agent-ghost", worker: undefined, state: "stalled", doing: "model" }), quietSinceAt: "2026-11-25T10:00:00.000Z" } as ConversationWorkerState);
  expect(line()).toEqual(["A Worker · no activity for 12m", "warning"]);
  push(state({ agentId: "agent-ghost", worker: undefined, state: "handed_back", waitingSinceAt: "2026-11-25T10:09:00.000Z", waitingFrom: "alice" }));
  expect(line()).toEqual(["A message went back to its agent · waiting 3m", "warning"]);
  push({ ...state({ agentId: "agent-ghost", worker: undefined, doing: "tool", tool: "Bash" }), quietSinceAt: "2026-11-25T09:58:00.000Z" } as ConversationWorkerState);
  expect(line()).toEqual(["A Worker is handling this · 12m · running Bash", "default"]);
  expect(screen.queryAllByText(/@Agent/).length).toBe(0);
});
