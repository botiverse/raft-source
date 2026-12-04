import assert from "node:assert/strict";
import type { Session } from "@botiverse/oar";
import { launchSteers, planOarBusyFallback, planOarDelivery } from "./oarDelivery";

function fakeSession(kind: "idle" | "running" | "exited", withSteer: boolean): Pick<Session, "status" | "steer"> {
  const value = kind === "running"
    ? { kind: "running" as const, sinceSeq: 1 }
    : kind === "idle"
      ? { kind: "idle" as const }
      : { kind: "exited" as const, code: 0 };
  return {
    status: () => ({ value, seq: 1 }) as ReturnType<Session["status"]>,
    ...(withSteer ? { steer: (async () => ({ kind: "accepted" })) as unknown as NonNullable<Session["steer"]> } : {}),
  };
}

test("launchSteers requires both busyDelivery='now' and session.steer", () => {
  assert.equal(launchSteers({ busyDelivery: "now" }, fakeSession("running", true)), true);
  assert.equal(launchSteers({ busyDelivery: "now" }, fakeSession("running", false)), false);
  assert.equal(launchSteers({ busyDelivery: "after_turn" }, fakeSession("running", true)), false);
  assert.equal(launchSteers({ busyDelivery: "after_turn" }, fakeSession("running", false)), false);
  assert.equal(launchSteers(null, fakeSession("running", true)), false);
});

test("planOarDelivery covers idle, busy_steer, busy_hold (qwen/no-steer), and prompt_first (OpenCode)", () => {
  assert.deepEqual(planOarDelivery({ busyDelivery: "now" }, fakeSession("idle", true)), {
    idle: true, steers: true, promptFirst: false, action: "prompt",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "now" }, fakeSession("running", true)), {
    idle: false, steers: true, promptFirst: false, action: "busy_steer",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "after_turn" }, fakeSession("running", true)), {
    idle: false, steers: false, promptFirst: false, action: "busy_hold",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "now" }, fakeSession("running", false)), {
    idle: false, steers: false, promptFirst: false, action: "busy_hold",
  });
  // OpenCode: promptFirst when non-idle regardless of whether steer exists (1.x/2.2.7+ vs 2.0).
  assert.deepEqual(planOarDelivery({ busyDelivery: "now", promptFirst: true }, fakeSession("running", true)), {
    idle: false, steers: true, promptFirst: true, action: "prompt_first",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "now", promptFirst: true }, fakeSession("running", false)), {
    idle: false, steers: false, promptFirst: true, action: "prompt_first",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "now", promptFirst: true }, fakeSession("idle", true)), {
    idle: true, steers: true, promptFirst: false, action: "prompt",
  });
  assert.deepEqual(planOarDelivery({ busyDelivery: "now" }, fakeSession("exited", true)), {
    idle: false, steers: true, promptFirst: false, action: "busy_steer",
  });
  assert.deepEqual(planOarDelivery(null, fakeSession("running", true)), {
    idle: false, steers: false, promptFirst: false, action: "busy_hold",
  });
});

test("planOarBusyFallback steers only when launch + session support steering", () => {
  assert.equal(planOarBusyFallback({ busyDelivery: "now" }, fakeSession("running", true)), "steer");
  assert.equal(planOarBusyFallback({ busyDelivery: "now" }, fakeSession("running", false)), "hold");
  assert.equal(planOarBusyFallback({ busyDelivery: "after_turn" }, fakeSession("running", true)), "hold");
  assert.equal(planOarBusyFallback(null, fakeSession("running", true)), "hold");
});
