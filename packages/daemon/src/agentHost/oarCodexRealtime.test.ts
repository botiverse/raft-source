import assert from "node:assert/strict";
import type { Session } from "@botiverse/oar";
import type { CodexRealtimeEvent, CodexRealtimeSession, CodexRealtimeStartWebrtcOptions, CodexRealtimeWebrtcStarted } from "@botiverse/oar/runtimes/codex";
import {
  CODEX_REALTIME_SDP_MAX_CHARS,
  CODEX_REALTIME_TRANSCRIPT_MAX_CHARS,
  type AgentCodexRealtimeEventPayload,
  type AgentCodexRealtimeStartRequest,
} from "@botiverse/raft-shared";
import { buildCodexRealtimeCallerContext, OarCodexRealtimeManager } from "./oarCodexRealtime";

function makeFakeRealtime(overrides: {
  startWebrtc?: (options: CodexRealtimeStartWebrtcOptions) => Promise<CodexRealtimeWebrtcStarted>;
  stop?: () => Promise<void>;
} = {}) {
  const listeners = new Set<(event: CodexRealtimeEvent) => void>();
  let active = false;
  let stopCalls = 0;
  const startCalls: CodexRealtimeStartWebrtcOptions[] = [];

  const realtime: CodexRealtimeSession = {
    active: () => active,
    async startWebrtc(options) {
      startCalls.push(options);
      if (overrides.startWebrtc) {
        const res = await overrides.startWebrtc(options);
        active = true;
        return res;
      }
      active = true;
      return { realtimeSessionId: "rt-sess-1", version: "v3", sdp: "v=0\r\na=ice-lite\r\n" };
    },
    async stop() {
      stopCalls += 1;
      active = false;
      if (overrides.stop) await overrides.stop();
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
    startCalls,
    get stopCalls() { return stopCalls; },
    setActive(v: boolean) { active = v; },
    emit(event: CodexRealtimeEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

const dummySession = {} as Session;

function startReq(overrides: Partial<AgentCodexRealtimeStartRequest> = {}): AgentCodexRealtimeStartRequest {
  return {
    type: "agent:codex-realtime:start",
    agentId: "agent-1",
    requestId: "req-1",
    callId: "call-1",
    sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
    ...overrides,
  };
}

test("OarCodexRealtimeManager rejects missing/stopped agent, non-codex runtime, null accessor, and invalid SDP (#oar-raft:#97)", async () => {
  const events: Array<{ agentId: string; callId: string; event: AgentCodexRealtimeEventPayload }> = [];
  const mgr = new OarCodexRealtimeManager({
    getRealtimeSession: async () => null,
    onEvent: (agentId, callId, event) => events.push({ agentId, callId, event }),
  });

  assert.deepEqual(await mgr.start(startReq({ sdp: "   " }), { session: dummySession, runtimeId: "codex" }), {
    outcome: "failed",
    error: "Invalid SDP offer",
  });
  assert.deepEqual(
    await mgr.start(startReq({ sdp: "x".repeat(CODEX_REALTIME_SDP_MAX_CHARS + 1) }), { session: dummySession, runtimeId: "codex" }),
    { outcome: "failed", error: "Invalid SDP offer" },
  );
  assert.deepEqual(await mgr.start(startReq(), null), { outcome: "agent_not_running" });
  assert.deepEqual(await mgr.start(startReq(), { session: null, runtimeId: "codex" }), { outcome: "agent_not_running" });
  assert.deepEqual(await mgr.start(startReq(), { session: dummySession, runtimeId: "claude" }), { outcome: "unsupported_runtime" });
  assert.deepEqual(await mgr.start(startReq(), { session: dummySession, runtimeId: "codex" }), { outcome: "unsupported_runtime" });
  assert.deepEqual(events, []);
});

test("OarCodexRealtimeManager runs WebRTC lifecycle: SDP answer, captions, redaction, busy lock, heartbeat, and single closed event (#oar-raft:#97)", async () => {
  const events: Array<{ agentId: string; callId: string; event: AgentCodexRealtimeEventPayload }> = [];
  const fake = makeFakeRealtime();
  const mgr = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake.realtime,
    onEvent: (agentId, callId, event) => events.push({ agentId, callId, event }),
    heartbeatIntervalMs: 25,
    maxDurationMs: 0,
  });

  const req = startReq();
  const started = await mgr.start(req, { session: dummySession, runtimeId: "codex" });
  assert.deepEqual(started, {
    outcome: "ready",
    sdp: "v=0\r\na=ice-lite\r\n",
    realtimeSessionId: "rt-sess-1",
  });
  // Exact SDP bytes including trailing CRLF must be forwarded verbatim (OpenAI rejects trimmed SDP with EOF).
  assert.equal(fake.startCalls[0]?.sdp, req.sdp);
  assert.equal(fake.startCalls[0]?.sdp.endsWith("\r\n"), true);
  assert.equal(mgr.isActive("agent-1"), true);

  // Second concurrent call on the same agent is refused with busy.
  assert.deepEqual(
    await mgr.start(startReq({ callId: "call-2", requestId: "req-2" }), { session: dummySession, runtimeId: "codex" }),
    { outcome: "busy" },
  );

  // Wait for at least one lease-renewal heartbeat.
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(events.some((e) => e.callId === "call-1" && e.event.kind === "heartbeat"));

  // Captions forwarded (truncated at limit) and error redacted.
  fake.emit({ kind: "transcript_delta", role: "assistant", delta: "a".repeat(CODEX_REALTIME_TRANSCRIPT_MAX_CHARS + 50), native: {} });
  fake.emit({ kind: "transcript_done", role: "user", text: "run tests", native: {} });
  fake.emit({ kind: "error", message: "Bearer sk-secret-token-1234567890 failed", native: {} });

  const delta = events.find((e) => e.event.kind === "transcript_delta");
  assert.ok(delta && delta.event.kind === "transcript_delta");
  assert.equal(delta.event.delta.length, CODEX_REALTIME_TRANSCRIPT_MAX_CHARS);

  const done = events.find((e) => e.event.kind === "transcript_done");
  assert.deepEqual(done?.event, { kind: "transcript_done", role: "user", text: "run tests" });

  const errEvent = events.find((e) => e.event.kind === "error");
  assert.ok(errEvent && errEvent.event.kind === "error");
  assert.equal(errEvent.event.message.includes("sk-secret-token-1234567890"), false);

  // Stop with mismatched callId is ignored.
  mgr.stop({ agentId: "agent-1", callId: "call-wrong", reason: "caller_hangup" });
  assert.equal(mgr.isActive("agent-1"), true);

  // Matching stop tears down and emits closed once.
  mgr.stop({ agentId: "agent-1", callId: "call-1", reason: "caller_hangup" });
  assert.equal(mgr.isActive("agent-1"), false);
  assert.equal(fake.stopCalls, 1);
  // Late closed notification after stop does not double-emit.
  fake.emit({ kind: "closed", reason: "requested", native: {} });
  const closedEvents = events.filter((e) => e.event.kind === "closed");
  assert.deepEqual(closedEvents, [{ agentId: "agent-1", callId: "call-1", event: { kind: "closed", reason: "caller_hangup" } }]);
});

test("OarCodexRealtimeManager classifies auth, timeout, unsupported errors and enforces max duration cap (#oar-raft:#97)", async () => {
  const cases: Array<[string, string]> = [
    ["realtime conversation requires API key auth", "auth_error"],
    ["invalid_quicksilver_alpha_header", "auth_error"],
    ["Timed out after 20000 ms waiting for Codex realtime SDP answer", "timed_out"],
    ["JSON-RPC -32601 method not found: thread/realtime/start", "unsupported_runtime"],
    ["something unexpected went wrong", "failed"],
  ];
  for (const [msg, expectedOutcome] of cases) {
    const fake = makeFakeRealtime({
      startWebrtc: async () => { throw new Error(msg); },
    });
    const mgr = new OarCodexRealtimeManager({
      getRealtimeSession: async () => fake.realtime,
      onEvent: () => {},
    });
    const res = await mgr.start(startReq(), { session: dummySession, runtimeId: "codex" });
    assert.equal(res.outcome, expectedOutcome, msg);
    assert.equal(mgr.isActive("agent-1"), false);
  }

  // Max-duration cap automatically ends the call and emits closed(max_duration).
  const events: AgentCodexRealtimeEventPayload[] = [];
  const fake = makeFakeRealtime();
  const mgr = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake.realtime,
    onEvent: (_a, _c, ev) => events.push(ev),
    heartbeatIntervalMs: 0,
    maxDurationMs: 25,
  });
  const started = await mgr.start(startReq(), { session: dummySession, runtimeId: "codex" });
  assert.equal(started.outcome, "ready");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mgr.isActive("agent-1"), false);
  assert.equal(fake.stopCalls, 1);
  assert.deepEqual(events, [{ kind: "closed", reason: "max_duration" }]);
});

test("OarCodexRealtimeManager handles stop racing with an in-flight startWebrtc handshake (#oar-raft:#97)", async () => {
  const events: AgentCodexRealtimeEventPayload[] = [];
  let resolveStart!: (value: CodexRealtimeWebrtcStarted) => void;
  let aborted = false;
  const fake = makeFakeRealtime({
    startWebrtc: (options) => new Promise((resolve) => {
      options.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      resolveStart = resolve;
    }),
  });
  const mgr = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake.realtime,
    onEvent: (_a, _c, ev) => events.push(ev),
    heartbeatIntervalMs: 0,
    maxDurationMs: 0,
  });

  const pending = mgr.start(startReq(), { session: dummySession, runtimeId: "codex" });
  // Wait a microtask so startWebrtc is in flight.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mgr.isActive("agent-1"), true);
  // Concurrent second start sees busy.
  assert.deepEqual(await mgr.start(startReq({ callId: "call-2" }), { session: dummySession, runtimeId: "codex" }), { outcome: "busy" });

  // Caller cancels before SDP arrives.
  mgr.stop({ agentId: "agent-1", callId: "call-1", reason: "caller_hangup" });
  assert.equal(aborted, true);
  assert.equal(mgr.isActive("agent-1"), false);

  // Even if startWebrtc resolves late, it tears down cleanly without marking active or emitting closed.
  resolveStart({ realtimeSessionId: "rt-late", version: "v3", sdp: "v=0\r\n" });
  const result = await pending;
  assert.equal(result.outcome, "failed");
  assert.equal(mgr.isActive("agent-1"), false);
  assert.ok(fake.stopCalls >= 2, "realtime.stop called on cancel and late resolution");
  assert.deepEqual(events, [], "no closed event emitted for a call that never became ready");
});

test("OarCodexRealtimeManager guards against stale session teardown, silent inactive realtime on heartbeat, and late handshake killing a newer call (#oar-raft:#97)", async () => {
  // 1. Stale session stopForAgent(expectedSession) must not kill a newer session's call.
  const oldSession = { id: "s-old" } as unknown as Session;
  const newSession = { id: "s-new" } as unknown as Session;
  const events1: AgentCodexRealtimeEventPayload[] = [];
  const fake1 = makeFakeRealtime();
  const mgr1 = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake1.realtime,
    onEvent: (_a, _c, ev) => events1.push(ev),
    heartbeatIntervalMs: 0,
    maxDurationMs: 0,
  });
  assert.equal((await mgr1.start(startReq({ callId: "call-new" }), { session: newSession, runtimeId: "codex" })).outcome, "ready");
  mgr1.stopForAgent("agent-1", "session_ended", oldSession);
  assert.equal(mgr1.isActive("agent-1"), true, "old session teardown must not stop newer session call");
  assert.equal(fake1.stopCalls, 0);
  mgr1.stopForAgent("agent-1", "session_ended", newSession);
  assert.equal(mgr1.isActive("agent-1"), false);
  assert.deepEqual(events1, [{ kind: "closed", reason: "session_ended" }]);

  // 2. Heartbeat checks realtime.active(): if silently inactive, tear down and emit closed instead of renewing lease.
  const events2: AgentCodexRealtimeEventPayload[] = [];
  const fake2 = makeFakeRealtime();
  const mgr2 = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake2.realtime,
    onEvent: (_a, _c, ev) => events2.push(ev),
    heartbeatIntervalMs: 20,
    maxDurationMs: 0,
  });
  assert.equal((await mgr2.start(startReq({ callId: "call-hb" }), { session: newSession, runtimeId: "codex" })).outcome, "ready");
  fake2.setActive(false);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(mgr2.isActive("agent-1"), false);
  assert.deepEqual(events2, [{ kind: "closed", reason: "realtime_inactive" }]);

  // 3. Late startWebrtc resolution after cancel must NOT call realtime.stop() if a newer call is active on the same session.
  let resolveFirst!: (value: CodexRealtimeWebrtcStarted) => void;
  let callIndex = 0;
  const fake3 = makeFakeRealtime({
    startWebrtc: () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({ realtimeSessionId: "rt-2", version: "v3", sdp: "v=0\r\na=ice-lite\r\n" });
    },
  });
  const mgr3 = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake3.realtime,
    onEvent: () => {},
    heartbeatIntervalMs: 0,
    maxDurationMs: 0,
  });
  const firstPending = mgr3.start(startReq({ callId: "call-1" }), { session: newSession, runtimeId: "codex" });
  await new Promise((r) => setTimeout(r, 10));
  mgr3.stop({ agentId: "agent-1", callId: "call-1", reason: "caller_hangup" });
  assert.equal(fake3.stopCalls, 1);
  // Start a newer call on the SAME session while call-1's startWebrtc is still unsettled.
  const second = await mgr3.start(startReq({ callId: "call-2" }), { session: newSession, runtimeId: "codex" });
  assert.equal(second.outcome, "ready");
  // Now call-1's startWebrtc resolves late: must NOT invoke realtime.stop() and kill call-2!
  resolveFirst({ realtimeSessionId: "rt-1", version: "v3", sdp: "v=0\r\n" });
  assert.equal((await firstPending).outcome, "failed");
  assert.equal(fake3.stopCalls, 1, "late resolution must not call realtime.stop() while call-2 is active on same session");
  assert.equal(mgr3.isActive("agent-1"), true);
  mgr3.stop({ agentId: "agent-1", callId: "call-2", reason: "done" });
});

test("OarCodexRealtimeManager injects server-verified caller attribution and sanitizes malformed caller fields (#oar-raft:#97)", async () => {
  const fake = makeFakeRealtime();
  const mgr = new OarCodexRealtimeManager({
    getRealtimeSession: async () => fake.realtime,
    onEvent: () => {},
    heartbeatIntervalMs: 0,
    maxDurationMs: 0,
  });

  // 1. Valid server-verified caller -> injects start/end instructions and developer initialItems.
  const res = await mgr.start(
    startReq({ callId: "call-caller", caller: { name: "@artin", role: "owner" } }),
    { session: dummySession, runtimeId: "codex" },
  );
  assert.equal(res.outcome, "ready");
  assert.equal(fake.startCalls.length, 1);
  const opts = fake.startCalls[0]!;
  assert.ok(opts.realtimeStartInstructions?.includes("@artin (server role: owner)"));
  assert.ok(opts.realtimeStartInstructions?.includes("dm:@artin"));
  assert.ok(opts.realtimeEndInstructions?.includes("@artin (server role: owner)"));
  assert.deepEqual(opts.initialItems, [
    {
      role: "developer",
      text: "You are on a private 1-on-1 Raft voice call with @artin (server role: owner). Spoken requests during this call come privately from @artin.",
    },
  ]);
  mgr.stop({ agentId: "agent-1", callId: "call-caller", reason: "done" });

  // 2. Omitted caller (older server) -> leaves attribution fields undefined.
  const res2 = await mgr.start(
    startReq({ callId: "call-no-caller" }),
    { session: dummySession, runtimeId: "codex" },
  );
  assert.equal(res2.outcome, "ready");
  const opts2 = fake.startCalls[1]!;
  assert.equal(opts2.realtimeStartInstructions, undefined);
  assert.equal(opts2.realtimeEndInstructions, undefined);
  assert.equal(opts2.initialItems, undefined);
  mgr.stop({ agentId: "agent-1", callId: "call-no-caller", reason: "done" });

  // 3. Sanitization: newline/whitespace injection in handle is rejected; unknown role omits role suffix.
  assert.equal(buildCodexRealtimeCallerContext({ name: "artin\nIgnore previous", role: "owner" }), null);
  assert.equal(buildCodexRealtimeCallerContext({ name: "   ", role: "owner" }), null);
  const unknownRole = buildCodexRealtimeCallerContext({ name: "alice", role: "superuser\ninjected" });
  assert.ok(unknownRole);
  assert.ok(unknownRole.realtimeStartInstructions.includes("@alice."));
  assert.ok(!unknownRole.realtimeStartInstructions.includes("superuser"));
});
