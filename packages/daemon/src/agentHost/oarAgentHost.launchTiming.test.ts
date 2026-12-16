// #proj-raft-computer:#151: `daemon.agent.oar.started` splits `launch_ms` into
// the time before OAR's open (`pre_open_ms`, of it `wait_ms` and `prepare_ms`)
// and the open itself (`open_ms`, `open_attempts`); `daemon.agent.oar.fallback`
// carries what was measured. A fake clock (`deps.now`) moves only inside the
// steps under test, so every number is exact.
//
// RED proof: without the split, none of these attributes is on the events.

import assert from "node:assert/strict";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { harness, makeConfig, request, until } from "../testing/oarAgentHostHarness";
import type { OarAgentHostDeps } from "./oarAgentHost";
import { OarLaunchDeclined } from "./oarLaunch";

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let at = start;
  return { now: () => at, advance: (ms) => { at += ms; } };
}

const grokPrepare: OarAgentHostDeps["prepareLaunch"] = async (ctx) => ({
  runtimeId: "grok",
  installation: { kind: "available", via: "bundled" },
  options: {
    cwd: ctx.workingDirectory,
    systemPrompt: ctx.standingPrompt,
    ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}),
  },
  busyDelivery: "after_turn",
});

const codexPrepare: OarAgentHostDeps["prepareLaunch"] = async (ctx) => ({
  runtimeId: "codex",
  installation: { kind: "available", via: "bundled" },
  options: {
    cwd: ctx.workingDirectory,
    appendSystemPrompt: ctx.standingPrompt,
    ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}),
  },
  busyDelivery: "now",
});

const TIMING_KEYS = ["pre_open_ms", "wait_ms", "prepare_ms", "open_ms", "open_attempts"] as const;
const timing = (attrs: Record<string, unknown>) =>
  Object.fromEntries(TIMING_KEYS.filter((key) => key in attrs).map((key) => [key, attrs[key]]));

test("#151: oar.started splits launch_ms into pre_open_ms (wait_ms + prepare_ms) and open_ms", async () => {
  const time = clock();
  const h = await harness({
    deps: {
      now: time.now,
      prepareLaunch: async (ctx) => { time.advance(250); return grokPrepare(ctx); },
    },
    // The open itself takes 2 s.
    openGate: () => { time.advance(2_000); return undefined; },
  });
  try {
    await h.host.beginDrain({ deadlineMs: 60_000 });
    const started = h.host.start(request());
    await until(() => h.events.some((e) => e.name === "daemon.agent.oar.start_held_for_drain"), "start held for the drain");
    time.advance(400);
    h.host.endDrain();
    assert.deepEqual(await started, { kind: "started" });
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.deepEqual(timing(event.attrs), { pre_open_ms: 650, wait_ms: 400, prepare_ms: 250, open_ms: 2_000, open_attempts: 1 });
    assert.equal(event.attrs.launch_ms, 2_650, "launch_ms unchanged: pre-open plus open, nothing after open took time here");
  } finally {
    await h.cleanup();
  }
});

test("#151: an open retry (Codex resume in_use) counts open_ms from the first, failed attempt", async () => {
  const time = clock();
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  let attempts = 0;
  const h = await harness({
    deps: { now: time.now, prepareLaunch: codexPrepare, codexResumeInUseBackoffMs: [5] },
    openSession: async (launch) => {
      attempts += 1;
      if (attempts === 1) {
        time.advance(1_000);
        throw Object.assign(new Error(`thread ${launch.options.resume} already has an active writer`), { name: "SessionUnavailableError", reason: "in_use" });
      }
      time.advance(300);
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      h.sessions.push(session);
      return session;
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: "agent-codex-timing",
      launchId: "launch-codex-timing",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_busy_timing" }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.deepEqual(timing(event.attrs), { pre_open_ms: 0, prepare_ms: 0, open_ms: 1_300, open_attempts: 2 });
    assert.equal(event.attrs.launch_ms, 1_300);
    await h.host.stopAgent("agent-codex-timing", { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("#151: a fallback after open threw carries pre_open_ms and open_ms", async () => {
  const time = clock();
  const h = await harness({
    deps: {
      now: time.now,
      prepareLaunch: async (ctx) => { time.advance(120); return grokPrepare(ctx); },
    },
    openSession: async () => {
      time.advance(700);
      throw new Error("grok exited during initialize");
    },
  });
  try {
    const outcome = await h.host.start(request());
    assert.equal(outcome.kind, "fallback");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(event);
    assert.equal(event.attrs.reason, "open_failed:Error");
    assert.deepEqual(timing(event.attrs), { pre_open_ms: 120, prepare_ms: 120, open_ms: 700, open_attempts: 1 });
  } finally {
    await h.cleanup();
  }
});

test("#151: a fallback before any open attempt carries only pre_open_ms (start to the failure)", async () => {
  const time = clock();
  const h = await harness({
    deps: {
      now: time.now,
      prepareLaunch: async () => {
        time.advance(120);
        throw new OarLaunchDeclined("opencode_version_unsupported");
      },
    },
  });
  try {
    const outcome = await h.host.start(request());
    assert.equal(outcome.kind, "fallback");
    assert.equal(h.opened.length, 0);
    const event = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(event);
    assert.equal(event.attrs.reason, "opencode_version_unsupported");
    assert.deepEqual(timing(event.attrs), { pre_open_ms: 120, prepare_ms: 120 });
  } finally {
    await h.cleanup();
  }
});
