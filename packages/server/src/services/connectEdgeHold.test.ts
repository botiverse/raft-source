import assert from "node:assert/strict";
import { test } from "vitest";

import { ConnectEdgeHold, holdsConnectEdgeFrame } from "./connectEdgeHold";

test("held: the connect-edge frames but the session invalidation; nothing off the connect edge", () => {
  for (const type of ["agent:session", "agent:runtime_profile", "reminder.snapshot.request", "app_config.snapshot.request", "agent:wake:request", "computer:restart:done", "reminder.armed", "reminder.arm_rejected"]) {
    assert.equal(holdsConnectEdgeFrame(type), true, type);
  }
  for (const type of ["agent:session:invalidate", "ready", "ping", "pong", "machine:runtime_readiness", "agent:delivery:hold", "machine:proc_jobs:snapshot", "agent:status"]) {
    assert.equal(holdsConnectEdgeFrame(type), false, type);
  }
});

test("frames run one after the other in arrival order once released; a throw does not stop the next", async () => {
  const hold = new ConnectEdgeHold(0);
  const order: string[] = [];
  const slow = (name: string, ms: number) => async () => { order.push(`${name}:start`); await new Promise((resolve) => setTimeout(resolve, ms)); order.push(`${name}:end`); };
  const a = hold.enqueue(slow("a", 20)) as Promise<string>;
  const b = hold.enqueue(async () => { order.push("b"); throw new Error("b failed"); }) as Promise<string>;
  const c = hold.enqueue(slow("c", 1)) as Promise<string>;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, [], "nothing runs while held");
  await hold.release();
  assert.deepEqual(order, ["a:start", "a:end", "b", "c:start", "c:end"]);
  assert.equal(await a, "ran");
  await assert.rejects(b, /b failed/);
  assert.equal(await c, "ran");
});

test("dropped: none runs, the count is returned, later frames are refused", async () => {
  const hold = new ConnectEdgeHold(0);
  let ran = 0;
  const frames = [hold.enqueue(async () => { ran += 1; }), hold.enqueue(async () => { ran += 1; })] as Promise<string>[];
  assert.equal(hold.drop(), 2);
  assert.deepEqual(await Promise.all(frames), ["dropped", "dropped"]);
  assert.equal(ran, 0);
  assert.equal(hold.enqueue(async () => { ran += 1; }), "dropped");
  assert.equal(hold.drop(), 0, "dropped once");
});

test("bounded while held: the frame past the bound is refused (`full`), nothing queued for it", () => {
  const hold = new ConnectEdgeHold(0, 2);
  assert.notEqual(hold.enqueue(async () => {}), "full");
  assert.notEqual(hold.enqueue(async () => {}), "full");
  assert.equal(hold.enqueue(async () => {}), "full");
  assert.equal(hold.held, 2);
});
