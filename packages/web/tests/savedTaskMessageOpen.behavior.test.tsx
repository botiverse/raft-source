import "./helpers/domSetup";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import SavedPanel from "../src/components/saved/SavedPanel";
import { useSavedStore } from "../src/store/savedStore";
import type { SavedEntry } from "../src/store/savedStore";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import { renderWithIntl } from "./helpers/intl";
import { appShortcutPhase } from "./helpers/shortcutAppPhase";
import { useShortcut } from "../src/features/shortcuts/useShortcut";

// artin: a saved message from a task's own conversation (task v2) opened as
// its conversation id, `/channel/<task conversation>`: the bare `#task-…`
// sub-conversation with only a Join that can't work, no way to reply. It opens
// the task over its channel, at the message, as search and Activity open one.

const originalSaved = useSavedStore.getState();
const originalServer = useServerStore.getState();
const originalThread = useThreadStore.getState();

const TASK_ENTRY: SavedEntry = {
  messageId: "msg-3",
  channelId: "ch-task-7",
  channelName: "task-959a9d55",
  channelType: "task",
  content: "the saved task message",
  senderType: "user",
  senderId: "user-1",
  senderName: "Lagoon",
  senderAvatarUrl: null,
  createdAt: "2026-11-14T03:02:00.000Z",
  savedAt: "2026-11-14T03:03:00.000Z",
  parentChannelId: "ch-general",
  parentChannelName: "general",
  parentChannelType: "channel",
  parentMessageId: null,
  taskId: "task-7",
  taskNumber: 7,
  taskTitle: "Hands feedback",
};

let shown = "";
function LocationProbe() {
  const location = useLocation();
  shown = `${location.pathname}${location.search}`;
  return null;
}

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never });
  useSavedStore.setState({
    saved: [TASK_ENTRY],
    total: 1,
    hasMore: false,
    loading: false,
    loadSaved: async () => true,
  });
});

afterEach(() => {
  cleanup();
  useSavedStore.setState(originalSaved, true);
  useServerStore.setState(originalServer, true);
  useThreadStore.setState(originalThread, true);
});

test("a saved task message opens the task over its channel, at the message, not the task's own channel page", async () => {
  renderWithIntl(
    <MemoryRouter initialEntries={["/s/raft/saved"]}>
      <Routes>
        <Route path="/s/raft/saved" element={<SavedPanel />} />
        <Route path="*" element={null} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
  const row = screen.getByText("the saved task message").closest("[data-saved-row]");
  if (!row) throw new Error("no saved row");
  assert.equal(row.textContent?.includes("#general"), true, "the row names the task's channel");
  assert.equal(row.textContent?.includes("task-959a9d55"), false, "not the conversation's internal name");
  await act(async () => {
    fireEvent.click(row);
  });
  assert.equal(shown.startsWith("/s/raft/channel/ch-general?"), true, `opened ${shown}`);
  assert.equal(new URLSearchParams(shown.split("?")[1]).get("task"), "ch-general:task:task-7");
  const taskModal = useThreadStore.getState().taskModal;
  assert.equal(taskModal?.taskId, "task-7");
  assert.equal(taskModal?.threadChannelId, "ch-task-7");
  assert.equal(taskModal?.focusedMessageId, "msg-3");
});

// A saved message's Remove button keeps every key pressed on it from the page today (it stops their propagation in
// the bubble phase, before the shortcut registry's document listener), so ⌘K (search) and ⌘/ (shortcut help) don't
// fire there; on the row they do. Locked before the registry's dispatch phase changes (#triage:#727): moving either
// shortcut to the capture phase would make it fire on the button, and that has to be a decision, not a side effect.
const fired: string[] = [];
/**
 * The app's ⌘K and ⌘/ handlers (MainLayout's "search", ShortcutHelpColumn's "open-help"), standing in: registered
 * through the same useShortcut, at the same global scope and in the app's phase (read from shortcutBubblePhaseDebt.ts),
 * so a key reaches them exactly when it would reach the app's.
 */
function GlobalShortcuts() {
  useShortcut("search", () => { fired.push("search"); }, { phase: appShortcutPhase("src/components/layout/MainLayout.tsx useShortcut(search)") });
  useShortcut("open-help", () => { fired.push("open-help"); }, { phase: appShortcutPhase("src/features/keyboard-shortcuts/ShortcutHelpColumn.tsx useShortcut(open-help)") });
  return null;
}

/** Ctrl+K and Ctrl+/ (jsdom is not a Mac: ⌘ is Ctrl), each dispatched on `target`; the commands that fired. */
function pressGlobalKeys(target: Element): string[] {
  fired.length = 0;
  act(() => {
    fireEvent.keyDown(target, { key: "k", code: "KeyK", ctrlKey: true });
    fireEvent.keyDown(target, { key: "/", code: "Slash", ctrlKey: true });
  });
  return [...fired];
}

test("⌘K and ⌘/ don't fire on a saved message's Remove button; on the row itself they do", () => {
  renderWithIntl(
    <MemoryRouter initialEntries={["/s/raft/saved"]}>
      <GlobalShortcuts />
      <Routes>
        <Route path="/s/raft/saved" element={<SavedPanel />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
  const remove = screen.getByRole("button", { name: "Remove from Saved" });
  remove.focus();
  assert.deepEqual(pressGlobalKeys(remove), [], "the Remove button keeps ⌘K and ⌘/");

  const row = screen.getByText("the saved task message").closest("[data-saved-row]")!;
  assert.deepEqual(pressGlobalKeys(row), ["search", "open-help"], "control: on the row they fire");
});
