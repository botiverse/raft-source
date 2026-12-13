/**
 * WorkspaceShellEntry (#proj-workspace:#479): the shell's chunk, which carries the tab modules, is fetched only when
 * the flag is on and the entry renders it, never by the after-first-screen background fetch (fetchDeferredUi) for a
 * person without the flag.
 */
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const shellChunk = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../src/workspace/shell/WorkspaceShell", () => {
  shellChunk.loads += 1;
  return { WorkspaceShell: () => <div data-testid="workspace-shell-stub" /> };
});

import { __resetDeferredUiForTest, fetchDeferredUi } from "../src/boot/deferredUi";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";

beforeEach(() => {
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
});

afterEach(() => {
  cleanup();
  __resetDeferredUiForTest();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

it("flag off: the shell's chunk is never fetched, not even by the background fetch after the first screen", async () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const { container } = render(<WorkspaceShellEntry />);
  fetchDeferredUi();
  // The background fetch runs when idle (whenIdle: requestIdleCallback, else the next task).
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(container.innerHTML).toBe("");
  expect(shellChunk.loads).toBe(0);
});

it("flag on: the entry fetches the chunk and renders the shell", async () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  render(<WorkspaceShellEntry />);
  await screen.findByTestId("workspace-shell-stub");
  expect(shellChunk.loads).toBe(1);
});
