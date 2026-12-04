// DOM nodes never go to node:assert as values (lint: raft-test/no-dom-node-in-assert).
// One Esc closes one thing, the innermost open layer, whatever phase the layers listen in. A docked panel's layer
// listens in the capture phase (a tooltip in it takes Escape at the document first); a menu's in the bubble phase (a
// field in it that takes Esc keeps it). The capture pass used to run first and ask only capture layers, so a panel
// under a menu opened over it took the Esc: the shortcut help panel closed and the menu stayed open.
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";
import { pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { ShortcutHelpColumn } from "../src/features/keyboard-shortcuts/ShortcutHelpColumn";
import { useShortcutHelpStore } from "../src/features/keyboard-shortcuts/shortcutHelpStore";
import { TestIntlProvider } from "./helpers/intl";

const closers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  for (const close of closers.splice(0)) close();
  useShortcutHelpStore.setState(useShortcutHelpStore.getInitialState(), true);
});

/** A menu as the app's anchored menus open one: a bubble-phase "menu" layer that takes Esc even when it was prevented. */
function openMenu(onEscape: () => boolean | void): () => void {
  const close = pushShortcutLayer("menu", { ignoreDefaultPrevented: true, onEscape: () => onEscape });
  closers.push(close);
  return close;
}

test("a capture-phase panel under a menu opened over it: the menu takes the first Esc, the panel the next", () => {
  const target = document.createElement("button");
  document.body.append(target);
  const heard: string[] = [];
  closers.push(pushShortcutLayer("panel", { phase: "capture", onEscape: () => () => { heard.push("panel"); } }));
  const closeMenu = openMenu(() => {
    heard.push("menu");
    closeMenu();
  });

  fireEvent.keyDown(target, { key: "Escape" });
  assert.deepEqual(heard, ["menu"], "the first Esc went to the menu alone");
  fireEvent.keyDown(target, { key: "Escape" });
  assert.deepEqual(heard, ["menu", "panel"], "the next one to the panel");
  target.remove();
});

test("a menu over the panel that declines Esc passes it to the panel on the same press", () => {
  const target = document.createElement("button");
  document.body.append(target);
  const heard: string[] = [];
  closers.push(pushShortcutLayer("panel", { phase: "capture", onEscape: () => () => { heard.push("panel"); } }));
  openMenu(() => {
    heard.push("menu declined");
    return false;
  });

  const event = fireEvent.keyDown(target, { key: "Escape" });
  assert.deepEqual(heard, ["menu declined", "panel"]);
  assert.equal(event, false, "the panel's Esc is marked taken");
  target.remove();
});

test("a capture-phase layer opened over a menu still takes the Esc first", () => {
  const target = document.createElement("button");
  document.body.append(target);
  const heard: string[] = [];
  openMenu(() => { heard.push("menu"); });
  closers.push(pushShortcutLayer("selection", { phase: "capture", onEscape: () => () => { heard.push("selection"); } }));

  fireEvent.keyDown(target, { key: "Escape" });
  assert.deepEqual(heard, ["selection"]);
  target.remove();
});

test("Esc in the shortcut help panel with a menu open over it closes the menu; the next Esc closes the panel", async () => {
  useShortcutHelpStore.getState().openWithFocus();
  await act(async () => {
    render(
      <MemoryRouter>
        <ShortcutHelpColumn />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const list = await screen.findByTestId("shortcut-help-scroll");
  assert.ok(document.activeElement === list, "the panel's list has the focus");
  let menuOpen = true;
  const closeMenu = openMenu(() => {
    menuOpen = false;
    closeMenu();
  });

  await act(async () => {
    fireEvent.keyDown(list, { key: "Escape" });
  });
  assert.equal(menuOpen, false, "the first Esc closed the menu");
  assert.equal(useShortcutHelpStore.getState().open, true, "and left the panel open");

  await act(async () => {
    fireEvent.keyDown(list, { key: "Escape" });
  });
  assert.equal(useShortcutHelpStore.getState().open, false, "the second Esc closed the panel");
});
