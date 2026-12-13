// A link to Raft's own web app that must leave Raft Desktop (WeChat's Open in browser, #proj-desktop:#64): in
// Desktop the click goes to the system browser and the link isn't followed (Desktop would open the address in the
// app); in a browser (no bridge) the link is followed as before.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { openLinkInSystemBrowser } from "../src/features/objectWindows/systemBrowser";

afterEach(() => {
  vi.unstubAllGlobals();
});

const URL = "https://app.raft.build/s/acme/assistant";

test("Raft Desktop: the system browser opens the page and the link isn't followed", () => {
  const openInSystemBrowser = vi.fn();
  vi.stubGlobal("window", { raftDesktop: { isDesktop: true, openInSystemBrowser } });
  const event = { preventDefault: vi.fn() };
  openLinkInSystemBrowser(event, URL);
  assert.deepEqual(openInSystemBrowser.mock.calls, [[URL]]);
  assert.equal(event.preventDefault.mock.calls.length, 1);
});

test("a browser: the link is followed (a new tab), nothing else", () => {
  vi.stubGlobal("window", {});
  const event = { preventDefault: vi.fn() };
  openLinkInSystemBrowser(event, URL);
  assert.equal(event.preventDefault.mock.calls.length, 0);
});
