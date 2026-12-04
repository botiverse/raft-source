import "./helpers/domSetup";

// #587 rule 1: the page checks a waiting status itself (on return to the tab,
// and every N seconds while visible), and a manual check spins at once.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import { useStatusRecheck } from "../src/hooks/useStatusRecheck";

let visibility: DocumentVisibilityState = "visible";
beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

test("polls only while waiting and visible", async () => {
  const check = vi.fn(async () => undefined);
  const { rerender } = renderHook(({ waiting }) => useStatusRecheck({ check, waiting, intervalMs: 10_000 }), { initialProps: { waiting: true } });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  assert.equal(check.mock.calls.length, 1);
  visibility = "hidden";
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  assert.equal(check.mock.calls.length, 1);
  visibility = "visible";
  rerender({ waiting: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  assert.equal(check.mock.calls.length, 1);
});

test("checks when the tab comes back, even when nothing is waiting", async () => {
  const check = vi.fn(async () => undefined);
  renderHook(() => useStatusRecheck({ check, waiting: false }));
  fireEvent(document, new window.Event("visibilitychange"));
  await flush();
  assert.equal(check.mock.calls.length, 1);
});

test("a manual check spins at once; a quick automatic one does not", async () => {
  const resolvers: (() => void)[] = [];
  const check = vi.fn((_manual: boolean) => new Promise<void>((r) => { resolvers.push(r); }));
  const { result } = renderHook(() => useStatusRecheck({ check, waiting: false }));
  fireEvent(document, new window.Event("visibilitychange"));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  assert.equal(result.current.checking, false);
  assert.deepEqual(check.mock.calls.map(([manual]) => manual), [false]);
  // A press while the automatic check runs spins at once and is not dropped:
  // a fresh manual check runs when the current one settles.
  act(() => { result.current.recheck(); });
  assert.equal(result.current.checking, true);
  await act(async () => { resolvers[0]!(); await vi.advanceTimersByTimeAsync(0); });
  assert.deepEqual(check.mock.calls.map(([manual]) => manual), [false, true]);
  assert.equal(result.current.checking, true);
  await act(async () => { resolvers[1]!(); await vi.advanceTimersByTimeAsync(0); });
  assert.equal(result.current.checking, false);
  assert.equal(check.mock.calls.length, 2);
});

test("a slow automatic check spins after a second", async () => {
  let resolve!: () => void;
  const check = vi.fn(() => new Promise<void>((r) => { resolve = r; }));
  const { result } = renderHook(() => useStatusRecheck({ check, waiting: false }));
  fireEvent(document, new window.Event("visibilitychange"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  assert.equal(result.current.checking, true);
  await act(async () => { resolve(); await vi.advanceTimersByTimeAsync(0); });
  assert.equal(result.current.checking, false);
});

test("focus and visibilitychange together run one check; the initial check runs on mount", async () => {
  const check = vi.fn(async (_manual: boolean) => { await new Promise((r) => setTimeout(r, 200)); });
  renderHook(() => useStatusRecheck({ check, waiting: false, initial: true }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  assert.equal(check.mock.calls.length, 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  fireEvent(document, new window.Event("visibilitychange"));
  fireEvent(window, new window.Event("focus"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  assert.equal(check.mock.calls.length, 2);
});

test("an automatic trigger well after the running check started is queued, not dropped", async () => {
  const resolvers: (() => void)[] = [];
  const check = vi.fn((_manual: boolean) => new Promise<void>((r) => { resolvers.push(r); }));
  renderHook(() => useStatusRecheck({ check, waiting: false }));
  fireEvent(document, new window.Event("visibilitychange"));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  fireEvent(window, new window.Event("focus"));
  await act(async () => { resolvers[0]!(); await vi.advanceTimersByTimeAsync(0); });
  assert.deepEqual(check.mock.calls.map(([manual]) => manual), [false, false]);
});
