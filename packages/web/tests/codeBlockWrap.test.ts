// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Code in a message scrolls its long lines, as in an editor or on GitHub; the toggle before Copy
// ("Wrap lines", Lucide wrap-text) wraps them, and the choice is remembered in this browser for
// every message's code block (raft-ui CodeBlock, "Behavior"; artin, #triage #158).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { createElement, Fragment } from "react";

import { renderWithIntl } from "./helpers/intl";
import CodeBlock from "../src/components/markdown/CodeBlock";
import {
  CODE_BLOCK_WRAP_STORAGE_KEY,
  readCodeBlockWrap,
  resetCodeBlockWrapForTests,
} from "../src/store/codeBlockWrapPreference";

// jsdom has no ResizeObserver and no layout. Like a browser's, this observer reports each element
// when it starts observing it; a `pre` is 400px wide and a character 8px, so a long line overflows
// unless the pre wraps it (its wrap class, with no inline `white-space: pre` measuring it).
const originalResizeObserver = globalThis.ResizeObserver;
class ReportingResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
  unobserve(): void {}
  disconnect(): void {}
}
const isPre = (element: HTMLElement) => element.dataset.slot === "code-block-pre";
const scrollWidthBefore = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
const clientWidthBefore = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");

beforeEach(() => {
  globalThis.ResizeObserver = ReportingResizeObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return isPre(this) ? 400 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (!isPre(this)) return 0;
      const wraps = this.classList.contains("whitespace-pre-wrap") && this.style.whiteSpace !== "pre";
      const longest = Math.max(...(this.textContent ?? "").split("\n").map((line) => line.length));
      return wraps ? 400 : Math.max(400, longest * 8);
    },
  });
  window.localStorage.removeItem(CODE_BLOCK_WRAP_STORAGE_KEY);
  resetCodeBlockWrapForTests();
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
  if (scrollWidthBefore) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidthBefore);
  if (clientWidthBefore) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidthBefore);
  window.localStorage.removeItem(CODE_BLOCK_WRAP_STORAGE_KEY);
});

const COMMAND =
  'curl -X POST https://api.raft.chat/v1/channels/general/messages -H "Authorization: Bearer $RAFT_TOKEN"';

function Blocks() {
  const block = (className: string, wrapToggle: boolean) =>
    createElement(CodeBlock, { key: className, className, code: COMMAND, wrapToggle, children: COMMAND });
  return createElement(Fragment, null, block("first", true), block("second", true), block("file", false));
}

const pre = (name: string) => document.querySelector<HTMLElement>(`pre.${name}`)!;
const wraps = (name: string) => pre(name).classList.contains("whitespace-pre-wrap");
const toggles = () => screen.getAllByRole("button", { name: "Wrap lines" });

test("message code scrolls by default, with an unpressed Wrap lines toggle; a file view has none", () => {
  renderWithIntl(createElement(Blocks));
  const shown = toggles();
  assert.equal(shown.length, 2);
  for (const toggle of shown) assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(wraps("first"), false);
  assert.equal(wraps("second"), false);
  assert.equal(wraps("file"), false);
});

test("pressing one toggle wraps every message block, and the choice is kept in localStorage", () => {
  renderWithIntl(createElement(Blocks));
  fireEvent.click(toggles()[0]!);
  assert.equal(wraps("first"), true);
  assert.equal(wraps("second"), true);
  assert.equal(wraps("file"), false);
  for (const toggle of toggles()) assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(window.localStorage.getItem(CODE_BLOCK_WRAP_STORAGE_KEY), "wrap");
  assert.equal(readCodeBlockWrap(), "wrap");

  fireEvent.click(toggles()[1]!);
  assert.equal(wraps("first"), false);
  assert.equal(wraps("second"), false);
  for (const toggle of toggles()) assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(window.localStorage.getItem(CODE_BLOCK_WRAP_STORAGE_KEY), "scroll");
});

test("a stored value that is not a choice reads as scroll", () => {
  window.localStorage.setItem(CODE_BLOCK_WRAP_STORAGE_KEY, "sideways");
  renderWithIntl(createElement(Blocks));
  assert.equal(wraps("first"), false);
  assert.equal(toggles()[0]!.getAttribute("aria-pressed"), "false");
});

test("a remembered choice wraps message code when it first renders", () => {
  window.localStorage.setItem(CODE_BLOCK_WRAP_STORAGE_KEY, "wrap");
  renderWithIntl(createElement(Blocks));
  assert.equal(wraps("first"), true);
  assert.equal(toggles()[0]!.getAttribute("aria-pressed"), "true");
  assert.equal(wraps("file"), false);
});
