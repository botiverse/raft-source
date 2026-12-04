// Worker observability: a running turn with no runtime event for 10 minutes
// is quiet; the next event makes it active again.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { WORKER_QUIET_AFTER_MS } from "@botiverse/raft-shared";
import { WorkerQuietWatch } from "./workerQuiet";

afterEach(() => { vi.useRealTimers(); });

function watch() {
  const calls: string[] = [];
  const quiet = new WorkerQuietWatch({
    now: () => Date.now(),
    onQuiet: (since) => { calls.push(`quiet:${since}`); },
    onActive: (since) => { calls.push(`active:${since}`); },
  });
  return { quiet, calls };
}

test("quiet at 10 minutes without an event in a running turn, once; active at the next event", () => {
  vi.useFakeTimers({ now: 0 });
  const { quiet, calls } = watch();
  quiet.setTurnOpen(true);
  vi.advanceTimersByTime(4 * 60_000);
  quiet.event();
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS - 1);
  assert.deepEqual(calls, [], "an event restarts the count");
  vi.advanceTimersByTime(1);
  assert.deepEqual(calls, [`quiet:${4 * 60_000}`]);
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS * 3);
  assert.equal(calls.length, 1, "said once");
  quiet.event();
  assert.deepEqual(calls, [`quiet:${4 * 60_000}`, `active:${4 * 60_000}`]);
  assert.equal(quiet.lastEventAt, 4 * 60_000 + 4 * WORKER_QUIET_AFTER_MS);
});

test("no turn running: never quiet, however long", () => {
  vi.useFakeTimers({ now: 0 });
  const { quiet, calls } = watch();
  quiet.event();
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS * 2);
  quiet.setTurnOpen(true);
  quiet.setTurnOpen(false);
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS * 2);
  assert.deepEqual(calls, []);
  quiet.setTurnOpen(true);
  quiet.stop();
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS * 2);
  assert.deepEqual(calls, []);
});

test("a quiet stretch its owner did not record is no quiet: no active follows; after stop nothing is armed again", () => {
  vi.useFakeTimers({ now: 0 });
  const calls: string[] = [];
  let record = false;
  const quiet = new WorkerQuietWatch({
    now: () => Date.now(),
    onQuiet: (since) => { calls.push(`quiet:${since}`); return record; },
    onActive: (since) => { calls.push(`active:${since}`); },
  });
  quiet.setTurnOpen(true);
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS);
  quiet.event();
  assert.deepEqual(calls, ["quiet:0"], "not recorded: no active");
  record = true;
  quiet.stop();
  quiet.setTurnOpen(true);
  vi.advanceTimersByTime(WORKER_QUIET_AFTER_MS * 2);
  quiet.event();
  assert.deepEqual(calls, ["quiet:0"], "stopped: never armed again");
});
