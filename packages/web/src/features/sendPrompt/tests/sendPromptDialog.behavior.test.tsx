import "../../../../tests/helpers/domSetup";

// The send-prompt dialog drawn as the DM with the agent (cindyz's design):
// the chat composer prefilled with the prompt, no Cancel / Send row, the
// edit gone on reopening, and the same two events as before.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../../../api/client";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { SendPromptDialog } from "../SendPromptDialog";
import { SEND_PROMPT_DRAFT_KEY } from "../sendPromptDraft";

const events = vi.hoisted(() => ({ opened: [] as unknown[][], closed: [] as unknown[][] }));
vi.mock("../../../analytics/sendPrompt", () => ({
  trackSendPromptOpened: (...args: unknown[]) => events.opened.push(args),
  trackSendPromptClosed: (...args: unknown[]) => events.closed.push(args),
}));

const PROMPT = "Make this week's launch plan as an Artifact.";
const originalGet = api.get;
const originalOpenDM = useChannelStore.getState().openDM;
const originalSendMessage = useMessageStore.getState().sendMessage;
let getCalls: string[] = [];

function agent(id: string, name: string) {
  return { id, name, displayName: name, avatarUrl: "pixel:robot", description: `${name} helps`, serverRole: "member", deletedAt: null };
}

function message(id: string, senderType: "agent" | "user", senderId: string, content: string, minute: number) {
  return { id, channelId: "dm-cindy", senderType, senderId, senderName: senderId, content, createdAt: `2026-11-20T08:${String(minute).padStart(2, "0")}:00.000Z`, seq: minute };
}

beforeEach(() => {
  events.opened.length = 0;
  events.closed.length = 0;
  getCalls = [];
  useAuthStore.setState({ user: { id: "user-1", name: "mia", displayName: "Mia", avatarUrl: null } } as never);
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", officialOnboardingAgentId: "cindy", role: "member", plan: "pro" } } as never);
  useAgentStore.setState({ agents: [agent("cindy", "Cindy"), agent("atlas", "Atlas")], loading: false } as never);
  useChannelStore.setState({ channels: [], dmChannels: [{ id: "dm-cindy", name: "dm-cindy", type: "dm", peerType: "agent", peerId: "cindy" }], channelActivity: { "dm-cindy": "2026-11-20T08:05:00.000Z" } } as never);
  useMessageStore.getState().clearDraft(SEND_PROMPT_DRAFT_KEY);
  api.get = (async (url: string) => {
    getCalls.push(url);
    return { data: { messages: [message("m1", "agent", "cindy", "Welcome! Where do you want to start?", 2), message("m2", "user", "user-1", "Make a channel for the launch", 5)] } };
  }) as typeof api.get;
});

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useChannelStore.setState({ openDM: originalOpenDM });
  useMessageStore.setState({ sendMessage: originalSendMessage });
});

function renderDialog(onClose = () => {}) {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/general"]}>
        <SendPromptDialog prompt={PROMPT} onClose={onClose} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

function composer(): HTMLTextAreaElement {
  return screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
}

test("opens as the DM with the suggested agent: its head, the last messages read-only, the composer prefilled", async () => {
  renderDialog();
  assert.match(screen.getByTestId("send-prompt-agent").textContent ?? "", /Cindy/);
  await waitFor(() => assert.equal(composer().value, PROMPT));
  assert.ok(await screen.findByText("Last 2 messages"));
  assert.ok(screen.getByText("Welcome! Where do you want to start?"));
  assert.deepEqual(getCalls, ["/messages/channel/dm-cindy?limit=5"]);
  // No button row: no Cancel, and the one Send is the composer's.
  assert.ok(screen.queryByRole("button", { name: "Cancel" }) === null, "no Cancel");
  assert.equal(screen.getAllByRole("button", { name: "Send" }).length, 1);
  assert.ok(screen.getByTestId("send-prompt-composer").contains(screen.getByRole("button", { name: "Send" })));
  // The composer's tools are off: no attachments, no As task.
  assert.ok(screen.queryByRole("button", { name: "Attach media" }) === null, "no Attach media");
  assert.ok(screen.queryByRole("button", { name: "Attach file" }) === null, "no Attach file");
  assert.ok(screen.queryByTestId("composer-as-task-toggle") === null, "no As task");
  assert.deepEqual(events.opened, [["official_onboarding"]]);
});

test("an account that sends with ⌘/Ctrl+Enter gets no shortcut hint here: the Send button is the action", async () => {
  useAuthStore.setState({ user: { id: "user-1", name: "mia", displayName: "Mia", avatarUrl: null, composerSendKey: "mod_enter" } } as never);
  renderDialog();
  await waitFor(() => assert.equal(composer().value, PROMPT));
  assert.ok(screen.queryByTestId("composer-send-key-hint") === null, "no ⌘Enter / Ctrl+Enter hint");
  assert.ok(screen.getByTestId("send-prompt-composer").contains(screen.getByRole("button", { name: /^Send/ })));
});

test("an agent with no DM yet shows the first message, and no DM is fetched or created", async () => {
  useAgentStore.setState({ agents: [agent("atlas", "Atlas")] } as never);
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", officialOnboardingAgentId: null } } as never);
  useChannelStore.setState({ dmChannels: [], channelActivity: {} } as never);
  renderDialog();
  assert.ok(await screen.findByText("This will be your first message to this agent."));
  assert.deepEqual(getCalls, []);
});

test("an edit is not kept: closing reports it, reopening starts from the announcement's words", async () => {
  const onClose = vi.fn();
  const first = renderDialog(onClose);
  await waitFor(() => assert.equal(composer().value, PROMPT));
  fireEvent.change(composer(), { target: { value: `${PROMPT} Add a risks column.` } });
  fireEvent.click(screen.getByTestId("send-prompt-close"));
  assert.equal(onClose.mock.calls.length, 1);
  assert.deepEqual(events.closed, [["cancelled", true, false]]);
  first.unmount();
  assert.equal(useMessageStore.getState().drafts[SEND_PROMPT_DRAFT_KEY], undefined);

  renderDialog();
  await waitFor(() => assert.equal(composer().value, PROMPT));
});

test("send opens the DM, sends the text there and reports it unchanged", async () => {
  const openDM = vi.fn(async () => ({ id: "dm-cindy" }));
  const sendMessage = vi.fn(async () => ({}));
  useChannelStore.setState({ openDM } as never);
  useMessageStore.setState({ sendMessage } as never);
  const onClose = vi.fn();
  renderDialog(onClose);
  await waitFor(() => assert.equal(composer().value, PROMPT));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  });
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
  assert.deepEqual(openDM.mock.calls, [["cindy"]]);
  assert.deepEqual(sendMessage.mock.calls, [["dm-cindy", PROMPT]]);
  assert.deepEqual(events.closed, [["sent", false, false]]);
});

test("a failed send keeps the dialog and gives the text back; nothing is reported", async () => {
  useChannelStore.setState({ openDM: vi.fn(async () => ({ id: "dm-cindy" })) } as never);
  useMessageStore.setState({ sendMessage: vi.fn(async () => { throw new Error("offline"); }) } as never);
  const onClose = vi.fn();
  renderDialog(onClose);
  await waitFor(() => assert.equal(composer().value, PROMPT));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  });
  await waitFor(() => assert.equal(composer().value, PROMPT));
  assert.equal(onClose.mock.calls.length, 0);
  assert.deepEqual(events.closed, []);
});

test("Esc while a send is in flight doesn't close or report a cancel", async () => {
  let finish: () => void = () => {};
  useChannelStore.setState({ openDM: vi.fn(async () => ({ id: "dm-cindy" })) } as never);
  useMessageStore.setState({ sendMessage: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) } as never);
  const onClose = vi.fn();
  renderDialog(onClose);
  await waitFor(() => assert.equal(composer().value, PROMPT));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  });
  fireEvent.click(screen.getByTestId("send-prompt-close"));
  assert.equal(onClose.mock.calls.length, 0);
  await act(async () => finish());
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
  assert.deepEqual(events.closed, [["sent", false, false]]);
});

test("an existing DM whose messages fail to load says so, not 'first message'", async () => {
  api.get = (async () => { throw new Error("500"); }) as typeof api.get;
  renderDialog();
  assert.ok(await screen.findByText("Couldn't load your recent messages with this agent."));
  assert.ok(screen.queryByText("This will be your first message to this agent.") === null, "no first-message line");
});

test("the suggested agent leaving the list: the next one stands in and the composer stays", async () => {
  renderDialog();
  await waitFor(() => assert.equal(composer().value, PROMPT));
  act(() => useAgentStore.setState({ agents: [agent("atlas", "Atlas")] } as never));
  await waitFor(() => assert.match(screen.getByTestId("send-prompt-agent").textContent ?? "", /Atlas/));
  assert.ok(composer());
});
