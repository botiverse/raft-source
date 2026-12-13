// Server features stop window on the OAR host (#proj-deploy:#68), as on the
// legacy host (agentProcessManager.serverFeaturesStopWindow.test.ts): an idle
// session a server features answer drifts is ended a random 0..10 minutes
// later, not at once; a delivery inside the window ends the session and starts
// the agent again at once on the new features with that delivery, never a turn
// on the old prompt.
//
// RED proof: drop the handOff hook (restartForServerFeatures) and the wake
// test's message is taken by the old session; drop the features in
// restartAfterEnd's config for `server_features` and the new launch starts on
// the old features; drop openServerFeaturesStopWindow and the idle session is
// ended at the answer.

import assert from "node:assert/strict";
import type { AgentConfig } from "@botiverse/raft-shared";
import type { OarAgentHostDeps } from "./oarAgentHost";
import { harness, message, request, sleep, until, type Harness } from "../testing/oarAgentHostHarness";

const featuresStops = (h: Harness) => h.events.filter((event) => event.name === "daemon.agent.spec_restart_stop").map((event) => event.attrs);

function windowClock(random = () => 0.5) {
  let next = 0;
  const pending = new Map<number, { callback: () => void; ms: number }>();
  const opened: number[] = [];
  return {
    pending,
    opened,
    options: {
      random,
      setTimeout: (callback: () => void, ms: number) => { next += 1; pending.set(next, { callback, ms }); opened.push(ms); return next; },
      clearTimeout: (handle: unknown) => { pending.delete(handle as number); },
    } satisfies NonNullable<OarAgentHostDeps["serverFeaturesStopWindow"]>,
    fire() {
      assert.equal(pending.size, 1, "one window open");
      const [handle, timer] = [...pending.entries()][0]!;
      pending.delete(handle);
      timer.callback();
    },
  };
}

async function idleHost(windows: ReturnType<typeof windowClock>, spawnConfigs: AgentConfig[] = []) {
  const h = await harness({
    deps: {
      serverFeaturesStopWindow: windows.options,
      buildSpawnConfig: async (_agentId, config) => {
        spawnConfigs.push(config);
        return { ...config, agentCredentialKey: "sk_agent_x", agentCredentialId: "cred-1" };
      },
    },
  });
  assert.deepEqual(await h.host.start(request({ config: { ...request().config, enabledApps: [] } })), { kind: "started" });
  await until(() => h.framesOf("agent:turn:ended").length > 0, "the first turn's end");
  await until(() => h.sessions[0]!.status().value.kind === "idle", "idle");
  return h;
}

test("an idle OAR session is not ended at the answer: its end waits a random part of the window", async () => {
  const windows = windowClock();
  const h = await idleHost(windows);
  try {
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.deepEqual(windows.opened, [5 * 60_000], "random 0.5 of 10 minutes");
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    await sleep(20);
    assert.equal(windows.opened.length, 1, "a later answer joins the window");
    assert.equal(h.host.owns("agent-1"), true, "held in its window");
    assert.deepEqual(featuresStops(h), []);

    windows.fire();
    assert.deepEqual(featuresStops(h).map((stop) => [stop.drift, stop.trigger]), [["features", "server_features_window"]]);
    assert.equal(h.host.owns("agent-1"), false, "ended when its window ends; the next delivery asks the Server for a start");
  } finally {
    await h.cleanup();
  }
});

test("a delivery inside the window: the agent starts again at once on the new features with it, and the old session never takes it", async () => {
  const windows = windowClock();
  const spawnConfigs: AgentConfig[] = [];
  const h = await idleHost(windows, spawnConfigs);
  try {
    assert.equal(h.sessions.length, 1);
    const inputsBefore = h.inputs.length;
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(windows.pending.size, 1, "precondition: the end waits in its window");

    assert.equal(await h.host.deliverMessage("agent-1", message("m-wake", { content: "wake inside the window" })), true);
    await until(() => h.inputs.some((input) => input.includes("wake inside the window")), "the message taken");
    assert.equal(h.sessions.length, 2, "taken by a new session");
    assert.equal(h.inputs.length, inputsBefore + 1, "one turn, the new session's");
    assert.equal(windows.pending.size, 0, "the wake ended the window");
    assert.deepEqual(featuresStops(h).map((stop) => [stop.drift, stop.trigger]), [["features", "delivery_arrived"]]);
    assert.deepEqual(spawnConfigs.map((config) => config.enabledApps), [[], ["artifacts"]], "the restart starts on the new features");
    assert.ok(h.events.some((event) => event.name === "daemon.agent.oar.restart_scheduled" && event.attrs.cause === "server_features"));
    assert.equal(h.host.owns("agent-1"), true);
  } finally {
    await h.cleanup();
  }
});

test("a change undone inside the window ends it: nothing is ended", async () => {
  const windows = windowClock();
  const h = await idleHost(windows);
  try {
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(windows.pending.size, 1);
    h.host.applyServerFeatures({ enabledApps: [] });
    assert.equal(windows.pending.size, 0, "cancelled");
    assert.equal(h.host.owns("agent-1"), true);
    assert.deepEqual(featuresStops(h), []);
  } finally {
    await h.cleanup();
  }
});

test("a stop and the shutdown end the window", async () => {
  const windows = windowClock();
  const h = await idleHost(windows);
  try {
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(windows.pending.size, 1);
    await h.host.stopAgent("agent-1", { wait: true });
    assert.equal(windows.pending.size, 0, "gone with the session");
  } finally {
    await h.cleanup();
  }
  const again = windowClock();
  const h2 = await idleHost(again);
  h2.host.applyServerFeatures({ enabledApps: ["artifacts"] });
  assert.equal(again.pending.size, 1);
  await h2.cleanup();
  assert.equal(again.pending.size, 0, "none outlives the shutdown");
});

test("an idle task reminder inside the window is not handed to the old session", async () => {
  const windows = windowClock();
  const h = await idleHost(windows);
  try {
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(await h.host.deliverIdleNotice("agent-1", "a reminder"), "busy");
    assert.equal(windows.pending.size, 1, "a reminder is no wake: the window runs on");
  } finally {
    await h.cleanup();
  }
});

test("a transient-only delivery inside the window (a runtime notice) starts the agent again on the new features with it", async () => {
  const windows = windowClock();
  const spawnConfigs: AgentConfig[] = [];
  const h = await idleHost(windows, spawnConfigs);
  try {
    const inputsBefore = h.inputs.length;
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    void h.host.deliverRuntimeProfileNotification("agent-1", "key-1", "daemon_release_notice", "release notice inside the window");
    await until(() => h.inputs.some((input) => input.includes("release notice inside the window")), "the notice taken");
    assert.equal(h.sessions.length, 2, "taken by a new session");
    // The resumed session takes the new standing prompt as an update turn, then the notice alone (a transient).
    const taken = h.inputs.slice(inputsBefore);
    assert.equal(taken.length, 2);
    assert.match(taken[0]!, /raft-standing-prompt-update/);
    assert.match(taken[1]!, /release notice inside the window/);
    assert.deepEqual(spawnConfigs.map((config) => config.enabledApps), [[], ["artifacts"]]);
  } finally {
    await h.cleanup();
  }
});

test("a Retry inside the window runs no turn on the old prompt: the session ends, as it would have at the answer", async () => {
  const windows = windowClock();
  const h = await idleHost(windows);
  try {
    const inputsBefore = h.inputs.length;
    h.host.applyServerFeatures({ enabledApps: ["artifacts"] });
    const outcome = await h.host.retryFailedTurn("agent-1", { type: "agent:retry-turn", agentId: "agent-1", turnId: "turn-1", targets: [] } as any);
    assert.equal(outcome, "not_running");
    assert.equal(h.inputs.length, inputsBefore, "no turn on the old session");
    assert.equal(windows.pending.size, 0);
    assert.equal(h.host.owns("agent-1"), false);
  } finally {
    await h.cleanup();
  }
});
