import assert from "node:assert/strict";
import type { CodexRealtimeEvent, CodexRealtimeSession } from "@botiverse/oar/runtimes/codex";
import { WARM_RECYCLE_STOPPED_EVENT } from "../wakeRecycleWarm";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import type { OarAgentHostDeps } from "./oarAgentHost";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makeMockCodexRealtime() {
  const listeners = new Set<(event: CodexRealtimeEvent) => void>();
  let active = false;
  let stopCalls = 0;
  const realtime: CodexRealtimeSession = {
    active: () => active,
    async startWebrtc() {
      active = true;
      return { realtimeSessionId: "rt-codex-1", version: "v3", sdp: "v=0\r\na=ice-lite\r\n" };
    },
    async stop() {
      stopCalls += 1;
      active = false;
    },
    async appendText() {},
    async appendSpeech() {},
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    realtime,
    get stopCalls() { return stopCalls; },
    emit(event: CodexRealtimeEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

const codexConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({
  runtime: "codex",
  model: "gpt-5.4",
  ...overrides,
});

const codexLaunchDeps = (extra: Partial<OarAgentHostDeps> = {}): Partial<OarAgentHostDeps> => ({
  platform: "linux",
  prepareLaunch: async (ctx) => ({
    runtimeId: "codex",
    installation: { kind: "available", via: "executable", command: "/usr/local/bin/codex" },
    options: { cwd: ctx.workingDirectory, env: {}, appendSystemPrompt: ctx.standingPrompt },
    busyDelivery: "now",
  }),
  ...extra,
});

test("OarAgentHost allows Codex Realtime WebRTC call while a turn is active without interrupting it, forwards events, and tears down on stopAgent (#oar-raft:#97)", async () => {
  const turnGate = deferred();
  const mockRt = makeMockCodexRealtime();
  const h = await harness({
    turn: async (turn) => {
      await turnGate.promise;
      turn.say("active turn completed");
    },
    deps: codexLaunchDeps({
      getCodexRealtimeSession: async () => mockRt.realtime,
      codexRealtimeHeartbeatIntervalMs: 0,
      codexRealtimeMaxDurationMs: 0,
    }),
  });
  try {
    // Missing/asleep agent returns agent_not_running (v0 active-session-only contract).
    assert.deepEqual(
      await h.host.startCodexRealtime({
        type: "agent:codex-realtime:start",
        agentId: "agent-codex-1",
        requestId: "req-0",
        callId: "call-0",
        sdp: "v=0\r\n",
      }),
      { outcome: "agent_not_running" },
    );

    const started = await h.host.start(request({
      agentId: "agent-codex-1",
      launchId: "launch-1",
      config: codexConfig(),
      wakeMessage: message("m-1"),
    }));
    assert.deepEqual(started, { kind: "started" });
    await until(() => h.inputs.length === 1, "turn is actively running");

    // Start Codex Realtime WebRTC while the turn is mid-flight: allowed, does NOT abort the active turn.
    const callStarted = await h.host.startCodexRealtime({
      type: "agent:codex-realtime:start",
      agentId: "agent-codex-1",
      requestId: "req-1",
      callId: "call-1",
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
    });
    assert.deepEqual(callStarted, {
      outcome: "ready",
      sdp: "v=0\r\na=ice-lite\r\n",
      realtimeSessionId: "rt-codex-1",
    });
    assert.equal(h.host.codexRealtimeRunning("agent-codex-1"), true);

    // Captions flow back over sendToServer as agent:codex-realtime:event.
    mockRt.emit({ kind: "transcript_done", role: "assistant", text: "working on your task", native: {} });
    const forwarded = h.framesOf("agent:codex-realtime:event");
    assert.deepEqual(forwarded, [{
      type: "agent:codex-realtime:event",
      agentId: "agent-codex-1",
      callId: "call-1",
      event: { kind: "transcript_done", role: "assistant", text: "working on your task" },
    }]);

    // The in-flight turn finishes cleanly (was never interrupted by startCodexRealtime).
    turnGate.resolve();
    await until(() => h.framesOf("agent:turn:ended").length === 1, "active turn finished cleanly");
    const endedFrame = h.framesOf("agent:turn:ended")[0] as { outcome?: string };
    assert.equal(endedFrame.outcome, "completed");

    // Stopping the agent tears down the active realtime call and emits closed(agent_stopped).
    await h.host.stopAgent("agent-codex-1", { wait: true });
    assert.equal(h.host.codexRealtimeRunning("agent-codex-1"), false);
    assert.equal(mockRt.stopCalls, 1);
    const closedFrame = h.framesOf("agent:codex-realtime:event").at(-1);
    assert.deepEqual(closedFrame, {
      type: "agent:codex-realtime:event",
      agentId: "agent-codex-1",
      callId: "call-1",
      event: { kind: "closed", reason: "agent_stopped" },
    });
  } finally {
    turnGate.resolve();
    await h.cleanup();
  }
});

test("OarAgentHost rejects non-Codex sessions with unsupported_runtime and pauses warm-recycle while Codex Realtime is active (#oar-raft:#97)", async () => {
  const mockRt = makeMockCodexRealtime();
  const claude = await harness({
    turn: async (turn) => { turn.say("hello"); },
    deps: {
      platform: "linux",
      prepareLaunch: async (ctx) => ({
        runtimeId: "claude",
        installation: { kind: "available", via: "executable", command: "/usr/local/bin/claude" },
        options: { cwd: ctx.workingDirectory, env: {}, appendSystemPrompt: ctx.standingPrompt },
        busyDelivery: "now",
      }),
      getCodexRealtimeSession: async () => mockRt.realtime,
    },
  });
  try {
    await claude.host.start(request({
      agentId: "agent-claude-1",
      launchId: "launch-c1",
      config: makeConfig({ runtime: "claude", model: "sonnet" }),
      wakeMessage: message("m-c1"),
    }));
    await until(() => claude.framesOf("agent:turn:ended").length === 1, "claude turn ended");
    assert.deepEqual(
      await claude.host.startCodexRealtime({
        type: "agent:codex-realtime:start",
        agentId: "agent-claude-1",
        requestId: "req-c1",
        callId: "call-c1",
        sdp: "v=0\r\n",
      }),
      { outcome: "unsupported_runtime" },
    );
  } finally {
    await claude.cleanup();
  }

  // Codex session with warm-recycle ceiling must NOT recycle while realtime call is active.
  const turnGate = deferred();
  const codex = await harness({
    turn: async (turn) => {
      await turnGate.promise;
      turn.say("done");
    },
    deps: codexLaunchDeps({
      getCodexRealtimeSession: async () => mockRt.realtime,
      codexRealtimeHeartbeatIntervalMs: 0,
      codexRealtimeMaxDurationMs: 0,
    }),
  });
  try {
    await codex.host.start(request({
      agentId: "agent-codex-warm",
      launchId: "launch-w1",
      config: codexConfig({
        wakeRecycleOar: true,
        wakeRecycleWarm: true,
        envVars: {
          RAFT_WAKE_RECYCLE_WARM_MIN_CONTEXT_TOKENS: "50",
          RAFT_WAKE_RECYCLE_WARM_MIN_WINDOW_TOKENS: "100000",
          RAFT_WAKE_RECYCLE_WARM_CEILING_TOKENS: "100",
        },
      }),
      wakeMessage: message("m-w1"),
    }));
    await until(() => codex.inputs.length === 1, "codex turn started");
    const call = await codex.host.startCodexRealtime({
      type: "agent:codex-realtime:start",
      agentId: "agent-codex-warm",
      requestId: "req-w1",
      callId: "call-w1",
      sdp: "v=0\r\n",
    });
    assert.equal(call.outcome, "ready");
    turnGate.resolve();
    await until(() => codex.framesOf("agent:turn:ended").length === 1, "codex turn ended");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      codex.events.some((e) => e.name === WARM_RECYCLE_STOPPED_EVENT),
      false,
      "warm recycle must not stop a Codex session while a realtime call is active",
    );
    await codex.host.stopAgent("agent-codex-warm", { wait: true });
  } finally {
    turnGate.resolve();
    await codex.cleanup();
  }
});
