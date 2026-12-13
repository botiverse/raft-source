// Search fields and the page's shortcuts, locked before the shortcut registry's dispatch phase changes (#triage:#727):
// - A task property's search field (InlineBadgeEditor `searchable`, the task's Assignee): SelectionPopover's field
//   and the popover stop every key but Esc in the bubble phase, before the registry's document listener, so ⌘K
//   (search) and ⌘/ (shortcut help) don't fire there; beside it they do, and Esc still closes the popover. Moving
//   either shortcut to the capture phase would make it fire in the field: a decision, not a side effect.
// - ⌘F / Ctrl+F in Settings (registry "search-settings", raft-design settings.md#searching-settings): pressed anywhere
//   in Settings it focuses Search settings and takes the key; pressed again in the field it is the browser's own
//   find (left unprevented). Outside Settings the key is the browser's.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { useState } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import InlineBadgeEditor from "../src/components/InlineBadgeEditor";
import { SettingsSearch } from "../src/features/settings/search/SettingsSearch";
import { useShortcut } from "../src/features/shortcuts/useShortcut";
import { useServerStore } from "../src/store/serverStore";
import { renderWithIntl } from "./helpers/intl";
import { appShortcutPhase } from "./helpers/shortcutAppPhase";

const originalServer = useServerStore.getState();

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never });
});

afterEach(() => {
  cleanup();
  useServerStore.setState(originalServer, true);
});

const fired: string[] = [];
/**
 * The app's ⌘K and ⌘/ handlers (MainLayout's "search", ShortcutHelpColumn's "open-help"), standing in: registered
 * through the same useShortcut, at the same global scope and in the app's phase (read from shortcutBubblePhaseDebt.ts,
 * so moving the app's moves these too), so a key reaches them exactly when it would reach the app's.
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

function AssigneeEditor() {
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState("");
  return (
    <InlineBadgeEditor
      displayValue="Ann"
      selectedId="ann"
      options={[{ id: "ann", label: "Ann" }, { id: "bo", label: "Bo" }]}
      onSelect={() => {}}
      open={open}
      onToggle={() => setOpen((value) => !value)}
      onRequestClose={() => setOpen(false)}
      badgeClassName="bg-transparent text-foreground"
      dropdownAlign="left"
      dropdownTestId="task-assignee-dropdown"
      searchable
      search={search}
      onSearchChange={setSearch}
      searchPlaceholder="Search people"
      popoverTitle="Assignee"
    />
  );
}

test("⌘K and ⌘/ don't fire in a task property's search field; beside it they do, and Esc still closes the popover", () => {
  renderWithIntl(
    <>
      <GlobalShortcuts />
      <input aria-label="Another field" />
      <AssigneeEditor />
    </>,
  );
  const field = screen.getByPlaceholderText("Search people");
  field.focus();
  assert.deepEqual(pressGlobalKeys(field), [], "the search field keeps ⌘K and ⌘/");

  const other = screen.getByRole("textbox", { name: "Another field" });
  assert.deepEqual(pressGlobalKeys(other), ["search", "open-help"], "control: in a plain field they fire");

  act(() => { fireEvent.keyDown(field, { key: "Escape" }); });
  assert.ok(screen.queryByTestId("task-assignee-dropdown") === null, "Esc goes on to the popover, which closes");
});

function renderSettingsSearchAt(path: string) {
  renderWithIntl(
    <MemoryRouter initialEntries={[path]}>
      <SettingsSearch groups={[]} activeId={null} />
      <button type="button">A setting on the page</button>
    </MemoryRouter>,
  );
  return { input: screen.getByTestId("settings-search-input"), pageButton: screen.getByRole("button", { name: "A setting on the page" }) };
}

/** Ctrl+F (jsdom is not a Mac: ⌘ is Ctrl), dispatched where the focus is; true when the app took the key. */
function pressFind(target: Element): boolean {
  return !fireEvent.keyDown(target, { key: "f", code: "KeyF", ctrlKey: true });
}

// shortcut-test: search-settings
test("Ctrl+F in Settings focuses Search settings; pressed again in the field it is the browser's find", () => {
  const { input, pageButton } = renderSettingsSearchAt("/s/raft/settings/profile");
  pageButton.focus();

  assert.equal(pressFind(pageButton), true, "the first press is taken (no browser find)");
  assert.ok(document.activeElement === input, "the field has the focus");

  assert.equal(pressFind(input), false, "the second press, in the field, is left to the browser's find");
  assert.ok(document.activeElement === input, "the focus stays in the field");
});

test("Ctrl+F outside Settings is the browser's", () => {
  const { input, pageButton } = renderSettingsSearchAt("/s/raft/release-notes");
  pageButton.focus();

  assert.equal(pressFind(pageButton), false, "left to the browser's find");
  assert.ok(document.activeElement !== input, "the field is not focused");
});
