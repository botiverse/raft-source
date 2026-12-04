// Worker v1 (docs/contracts/worker-snapshot.md): how the Workers panel keeps
// its rows. Read on open; a nudge with a new digest reads again, one with the
// same digest only says the rows are fresh; with no snapshot for over 30 s the
// rows are stale; with the flag off nothing is read at all.
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import "./helpers/domSetup";
import { useAgentWorkers } from "../src/components/agent/agentWorkers";

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));
const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    listeners,
    on: (event: string, listener: (data: unknown) => void) => { listeners.set(event, (listeners.get(event) ?? new Set()).add(listener)); },
    off: (event: string, listener: (data: unknown) => void) => { listeners.get(event)?.delete(listener); },
    emit: (event: string, data?: unknown) => { for (const listener of listeners.get(event) ?? []) listener(data); },
  };
});
vi.mock("../src/api/socket", () => ({ getSocket: () => socket }));
const noteAgentWorkersChanged = (data: unknown) => socket.emit("agent:workers:changed", data);

const row = { agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task", since: "2026-11-23T10:00:00.000Z", state: "running" };
const known = (ageMs: number, workers: unknown[] = [row], digest = "d0000001") => ({ data: { status: "known", receivedAt: "2026-11-23T10:05:00.000Z", ageMs, stale: ageMs > 30_000, digest, workers } });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.get.mockReset();
});

test("flag off: nothing is read and nothing is listened to", () => {
  renderHook(() => useAgentWorkers("agent-1", false));
  expect(fixture.get).not.toHaveBeenCalled();
  expect(socket.listeners.get("agent:workers:changed")?.size ?? 0).toBe(0);
});

test("read on open; a nudge reads again unless the last read already has its digest; a reconnect reads again", async () => {
  fixture.get.mockResolvedValue(known(2_000, [row], "d0000001"));
  const { result } = renderHook(() => useAgentWorkers("agent-1", true));
  await waitFor(() => expect(result.current.status).toBe("known"));
  expect(fixture.get).toHaveBeenCalledWith("/agents/agent-1/workers");
  expect(result.current.workers.length).toBe(1);
  expect(result.current.stale).toBe(false);
  // The read's own digest (seeded from it): a late nudge for it reads nothing.
  act(() => noteAgentWorkersChanged({ agentId: "agent-1", digest: "d0000001", receivedAt: "2026-11-23T10:05:15.000Z" }));
  act(() => noteAgentWorkersChanged({ agentId: "agent-2", digest: "d0000009", receivedAt: "2026-11-23T10:05:15.000Z" }));
  expect(fixture.get).toHaveBeenCalledTimes(1);
  // A change: read again, and the new digest is the one held.
  fixture.get.mockResolvedValue(known(0, [], "d0000002"));
  act(() => noteAgentWorkersChanged({ agentId: "agent-1", digest: "d0000002", receivedAt: "2026-11-23T10:05:30.000Z" }));
  await waitFor(() => expect(result.current.workers.length).toBe(0));
  expect(fixture.get).toHaveBeenCalledTimes(2);
  act(() => noteAgentWorkersChanged({ agentId: "agent-1", digest: "d0000002", receivedAt: "2026-11-23T10:05:31.000Z" }));
  expect(fixture.get).toHaveBeenCalledTimes(2);
  // A reconnect reads again (no nudge is replayed).
  act(() => socket.emit("connect"));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledTimes(3));
});

test("stale is the server's word from the latest read, held until newer data; locally only once the reads stop for long", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.get.mockResolvedValue(known(31_000));
  const { result } = renderHook(() => useAgentWorkers("agent-1", true));
  await waitFor(() => expect(result.current.status).toBe("known"));
  expect(result.current.stale).toBe(true);
  // Its now moved with the read: the stale row's age is the read's, not an old tick's.
  expect(result.current.nowMs - (result.current.receivedAtMs ?? 0)).toBeGreaterThanOrEqual(31_000);
  // Newer data: fresh.
  fixture.get.mockResolvedValue(known(1_000));
  act(() => socket.emit("connect"));
  await waitFor(() => expect(result.current.stale).toBe(false));
  // A snapshot up to a heartbeat old between two reads stays live...
  await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
  expect(result.current.stale).toBe(false);
  // ...but with no read for longer than 30 s + the 30 s re-read, it is stale here too.
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
  expect(result.current.stale).toBe(true);
});

test("another agent: nothing of the last one's is kept, and it reads its own", async () => {
  fixture.get.mockResolvedValue(known(0, [row], "d0000001"));
  const hook = renderHook(({ agentId }) => useAgentWorkers(agentId, true), { initialProps: { agentId: "agent-1" } });
  await waitFor(() => expect(hook.result.current.workers.length).toBe(1));
  let release!: (value: unknown) => void;
  fixture.get.mockReturnValue(new Promise((resolve) => { release = resolve; }));
  hook.rerender({ agentId: "agent-2" });
  await waitFor(() => expect(hook.result.current.status).toBe("loading"));
  expect(hook.result.current.workers.length).toBe(0);
  expect(fixture.get).toHaveBeenLastCalledWith("/agents/agent-2/workers");
  // agent-1's digest no longer counts as held: a nudge for agent-2 with it reads.
  release(known(0, [], "d0000003"));
  await waitFor(() => expect(hook.result.current.status).toBe("known"));
  fixture.get.mockResolvedValue(known(0, [], "d0000001"));
  const reads = fixture.get.mock.calls.length;
  act(() => noteAgentWorkersChanged({ agentId: "agent-2", digest: "d0000001", receivedAt: "2026-11-23T10:06:00.000Z" }));
  await waitFor(() => expect(fixture.get.mock.calls.length).toBe(reads + 1));
});

test("an answer already older than 30 s is stale at once; unknown has no rows", async () => {
  fixture.get.mockResolvedValue(known(45_000));
  const old = renderHook(() => useAgentWorkers("agent-1", true));
  await waitFor(() => expect(old.result.current.status).toBe("known"));
  expect(old.result.current.stale).toBe(true);
  cleanup();
  fixture.get.mockResolvedValue({ data: { status: "unknown" } });
  const unknown = renderHook(() => useAgentWorkers("agent-1", true));
  await waitFor(() => expect(unknown.result.current.status).toBe("unknown"));
  expect(unknown.result.current.workers.length).toBe(0);
});

test("open on screen with Worker rows: read every 30 s while visible; closed, or with no rows: no timed reads", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.get.mockResolvedValue(known(0));
  const open = renderHook(() => useAgentWorkers("agent-1", true, true));
  await waitFor(() => expect(open.result.current.workers.length).toBe(1));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const before = fixture.get.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fixture.get.mock.calls.length).toBe(before + 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fixture.get.mock.calls.length).toBe(before + 2);
  open.unmount();

  const closed = renderHook(() => useAgentWorkers("agent-1", true, false));
  await waitFor(() => expect(closed.result.current.status).toBe("known"));
  const closedBefore = fixture.get.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
  expect(fixture.get.mock.calls.length).toBe(closedBefore);
  closed.unmount();

  fixture.get.mockResolvedValue(known(0, []));
  const empty = renderHook(() => useAgentWorkers("agent-1", true, true));
  await waitFor(() => expect(empty.result.current.status).toBe("known"));
  const emptyBefore = fixture.get.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
  expect(fixture.get.mock.calls.length).toBe(emptyBefore);
});
