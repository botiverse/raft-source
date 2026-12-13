import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, vi } from "vitest";
import type { RawEvent } from "@botiverse/oar";
import { BasicTracer, createSpanAttrContractTracer } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import {
  ANTIGRAVITY_SYNTHETIC_WARNING_EVENT,
  ANTIGRAVITY_SYNTHETIC_WARNING_FINGERPRINT_HEX_CHARS,
  detectAntigravitySyntheticWarning,
  fingerprintAntigravitySyntheticWarning,
  normalizeAntigravitySyntheticWarning,
} from "./antigravitySyntheticWarning";
import { DAEMON_CORE_TRACE_ATTR_CONTRACTS } from "../core";
import { logger } from "../logger";
import { harness, limitEvents, makeConfig, message, request, until, type Harness } from "../testing/oarAgentHostHarness";
import { ProviderLimitLedger } from "../providerLimitLedger";

const BASE_TIME = 1_700_000_000_000;

function frame(seq: number, type: string, options: {
  text?: string;
  native?: unknown;
  events?: Array<{ kind: string; [key: string]: unknown }>;
  receivedAt?: number;
  sessionId?: string;
  agentPath?: string[];
} = {}): RawEvent {
  const events = options.events ?? (options.text !== undefined ? [{ kind: "text_delta", text: options.text }] : []);
  return {
    sessionId: options.sessionId ?? "s-agy",
    agentPath: options.agentPath ?? [],
    seq,
    receivedAt: options.receivedAt ?? BASE_TIME,
    kind: "frame",
    body: {
      type,
      native: options.native ?? {},
      events: events as never,
    },
  };
}

function promptEnd(seq: number, native: Record<string, unknown> = { stopReason: "end_turn" }, receivedAt = BASE_TIME): RawEvent {
  return frame(seq, "session/prompt", {
    native,
    events: [{ kind: "turn_ended", outcome: { kind: "completed" } }],
    receivedAt,
  });
}

let activeHarness: Harness | null = null;
afterEach(async () => {
  await activeHarness?.cleanup();
  activeHarness = null;
});

test("detectAntigravitySyntheticWarning: recognizes quota notice with appended banked-reset copy and preserves full text", () => {
  const text = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m15s. You can claim a banked reset in agy.\n";
  const records: RawEvent[] = [
    frame(1, "agent_message_chunk", { text, receivedAt: BASE_TIME }),
    promptEnd(2),
  ];
  const match = detectAntigravitySyntheticWarning(records, 2);
  assert.ok(match);
  assert.equal(match.classification, "quota_with_suffix");
  assert.equal(match.outcome.kind, "failed");
  assert.equal(match.outcome.failure, "quota");
  assert.equal(match.outcome.reason, text);
  assert.equal(match.outcome.resetsAt, new Date(BASE_TIME + (2 * 3600 + 30 * 60 + 15) * 1000).toISOString());
  assert.match(match.warningFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(match.warningFingerprint, fingerprintAntigravitySyntheticWarning(text));
  assert.equal(match.localLogText, text.trim());
});

test("detectAntigravitySyntheticWarning: recognizes completely new ⚠ wording with zero usage (absent or all-zero tokens) and computes normalized fingerprint while redacting credentials in localLogText", () => {
  const longText = `\n⚠ New 1.5.18 banked-reset notice with secret sk-ant-api03-1234567890abcdef1234567890abcdef and padding ${"x".repeat(400)}\n`;
  const zeroUsageRecords: RawEvent[] = [
    frame(1, "agent_message_chunk", { text: longText }),
    promptEnd(2, { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }),
  ];
  const match = detectAntigravitySyntheticWarning(zeroUsageRecords, 2);
  assert.ok(match);
  assert.equal(match.classification, "unrecognized_warning");
  assert.equal(match.outcome.kind, "failed");
  assert.equal(match.outcome.failure, "unknown");
  assert.equal(match.outcome.reason, longText);
  assert.equal(match.warningFingerprint.length, ANTIGRAVITY_SYNTHETIC_WARNING_FINGERPRINT_HEX_CHARS);
  assert.match(match.warningFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(match.localLogText.includes("sk-ant-api03-1234567890"), false, "credential redaction masks tokens in local log text");
  assert.equal(match.localLogText.includes("\n"), false, "local log text is flattened to one line");
});

test("normalizeAntigravitySyntheticWarning & fingerprintAntigravitySyntheticWarning group warnings across numbers, durations, UUIDs, emails, URLs, and local paths (Windows/Unix/non-ASCII)", () => {
  const a = "⚠ Quota reached for alice@example.com at /Users/alice/.gemini/config.json (v1.5.18, req a1b2c3d4-123d-41d4-a716-446655440000). Resets in 1h30m. See https://example.com/quota?user=alice";
  const b = "⚠ Quota reached for bob.smith+1@corp.org at C:\\Users\\bob\\.gemini\\config.json (v1.5.21, req f9e8d7c6-456d-41d4-a716-446655449999). Resets in 1.5h. See https://other.dev/help";
  const c = "⚠ Quota reached for carol@team.io at C:/Users/carol/.gemini/config.json (v2.0.0, req 11111111-2222-3333-4444-555555555555). Resets in 2h 15m. See https://docs.example.org/x";
  const d = "⚠ Quota reached for dave@team.io at /Users/josé/.gemini/config.json (v2.1.0, req 99999999-8888-7777-6666-555555555555). Resets in 45m. See https://docs.example.org/y";
  const e = "⚠ Quota reached for eve@team.io at /home/张三/.gemini/config.json (v2.2.0, req 12345678-90ab-cdef-1234-567890abcdef). Resets in 2h30m15s. See https://docs.example.org/z";
  const norms = [a, b, c, d, e].map(normalizeAntigravitySyntheticWarning);
  for (const norm of norms.slice(1)) assert.equal(norm, norms[0]);
  assert.equal(norms[0]!.includes("alice"), false);
  assert.equal(norms[0]!.includes("/Users/"), false);
  assert.equal(norms[0]!.includes("1.5.18"), false);
  assert.equal(norms[0]!.includes("<uuid>"), true, "UUID containing 123d normalizes cleanly to <uuid>");
  assert.equal(norms[0]!.includes("resets in <duration>."), true, "no stray space injected before punctuation");
  const fps = [a, b, c, d, e].map(fingerprintAntigravitySyntheticWarning);
  for (const fp of fps.slice(1)) assert.equal(fp, fps[0]);

  // Colon-prefixed Unix path (e.g. config:/Users/alice/config.json) also strips cleanly.
  assert.equal(
    normalizeAntigravitySyntheticWarning("⚠ Bad file config:/Users/alice/config.json"),
    normalizeAntigravitySyntheticWarning("⚠ Bad file config:/home/张三/other.json"),
  );

  const other = "⚠ Model access disabled for workspace.";
  assert.notEqual(fingerprintAntigravitySyntheticWarning(a), fingerprintAntigravitySyntheticWarning(other));
});

test("detectAntigravitySyntheticWarning: strict whole-turn privacy & structural boundaries reject real model replies, prior tools, usage_update, non-⚠ turns, thought chunks, and malformed usage shapes", () => {
  const warningText = "\n⚠ Model echoing a warning symbol.\n";

  // 1. Positive token usage on session/prompt -> real model reply -> null.
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "agent_message_chunk", { text: warningText }),
      promptEnd(2, { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } }),
    ], 2),
    null,
  );

  // 2. Non-zero or post-text usage_update -> real model activity -> null;
  //    only pre-text `usage_update { used: 0 }` (agy 1.5.18 turn-1 context init) is allowed.
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "usage_update", { native: { update: { sessionUpdate: "usage_update", used: 500, size: 1048576 } } }),
      frame(2, "agent_message_chunk", { text: warningText }),
      promptEnd(3),
    ], 3),
    null,
  );
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "usage_update", { native: {} }),
      frame(2, "agent_message_chunk", { text: warningText }),
      promptEnd(3),
    ], 3),
    null,
  );
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "agent_message_chunk", { text: warningText }),
      frame(2, "usage_update", { native: { update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } } }),
      promptEnd(3),
    ], 3),
    null,
  );
  const turn1WithZeroInitUsage = detectAntigravitySyntheticWarning([
    frame(1, "usage_update", { native: { update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } } }),
    frame(2, "session_info_update"),
    frame(3, "agent_message_chunk", { text: warningText }),
    promptEnd(4),
  ], 4);
  assert.ok(turn1WithZeroInitUsage);
  assert.equal(turn1WithZeroInitUsage.classification, "unrecognized_warning");

  // 3. Prior tool_call + ⚠ reply (even without trailing usage_update) -> fails closed -> null (never leaks assistant text).
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "tool_call"),
      frame(2, "tool_call_update"),
      frame(3, "agent_message_chunk", { text: "\n⚠ Warning: secret repo details from tool output.\n" }),
      promptEnd(4),
    ], 4),
    null,
  );

  // 4. Malformed / inconsistent / NaN / negative / unknown usage shapes -> fail closed -> null.
  for (const badUsage of [
    {},
    { opaqueField: true },
    { totalTokens: Number.NaN, inputTokens: 0, outputTokens: 0 },
    { totalTokens: 0, inputTokens: 10 },
    { totalTokens: -1 },
    { inputTokens: 0, outputTokens: "5" },
    { inputTokens: 0, cachedReadTokens: 12 },
    { inputTokens: 0, extraUnknown: 0 },
    "zero",
  ]) {
    assert.equal(
      detectAntigravitySyntheticWarning([
        frame(1, "agent_message_chunk", { text: warningText }),
        promptEnd(2, { stopReason: "end_turn", usage: badUsage }),
      ], 2),
      null,
      `usage ${JSON.stringify(badUsage)} must fail closed`,
    );
  }

  // 5. Non-⚠ zero-token text (e.g. 1.5.17 background empty/plain reply) -> null.
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "agent_message_chunk", { text: "Done." }),
      promptEnd(2),
    ], 2),
    null,
  );

  // 6. Reasoning/thought frame before ⚠ text -> null.
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "agent_thought_chunk", { events: [{ kind: "reasoning", text: "thinking" }] }),
      frame(2, "agent_message_chunk", { text: warningText }),
      promptEnd(3),
    ], 3),
    null,
  );

  // 7. Over 1024 chars -> null.
  assert.equal(
    detectAntigravitySyntheticWarning([
      frame(1, "agent_message_chunk", { text: `⚠ ${"a".repeat(1025)}` }),
      promptEnd(2),
    ], 2),
    null,
  );

  // 8. Pre-turn ACP handshake frames (`initialize`, `session/new`, `session/set_model`) before prompt + foreign child-session frames do not block turn-1 detection.
  const turn1 = detectAntigravitySyntheticWarning([
    frame(1, "initialize"),
    frame(2, "session/new"),
    frame(3, "session/set_model"),
    {
      sessionId: "s-agy",
      agentPath: [],
      seq: 4,
      receivedAt: BASE_TIME,
      kind: "request",
      direction: "toRuntime",
      id: "req-1",
      body: { kind: "prompt", input: "hello" },
    },
    {
      sessionId: "s-agy",
      agentPath: [],
      seq: 5,
      receivedAt: BASE_TIME,
      kind: "response",
      requestId: "req-1",
      body: { kind: "accepted" },
    },
    frame(6, "tool_call", { sessionId: "foreign-child-session" }),
    frame(7, "agent_message_chunk", { text: "\n⚠ Turn 1 synthetic notice.\n" }),
    promptEnd(8),
  ], 8);
  assert.ok(turn1);
  assert.equal(turn1.classification, "unrecognized_warning");
});

test("DAEMON_CORE_TRACE_ATTR_CONTRACTS allows warning_fingerprint and drops warning_text and unlisted attrs; warning_fingerprint survives LocalRotatingTraceSink", async () => {
  const recorded: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const base = new BasicTracer({
    sink: {
      record: (span) => { recorded.push({ name: span.name, attrs: { ...(span.attrs ?? {}) } }); },
    },
  });
  const tracer = createSpanAttrContractTracer(base, DAEMON_CORE_TRACE_ATTR_CONTRACTS);
  const fp = fingerprintAntigravitySyntheticWarning("⚠ Notice");
  const span = tracer.startSpan(ANTIGRAVITY_SYNTHETIC_WARNING_EVENT, {
    surface: "daemon",
    attrs: {
      agentId: "agy-1",
      launchId: "launch-1",
      runtime: "antigravity",
      model: "gemini-3.8-pro",
      cli_version: "1.5.18",
      classification: "unrecognized_warning",
      text_length: 42,
      turn_duration_ms: 840,
      warning_fingerprint: fp,
      warning_text: "⚠ Notice should be dropped",
      unlisted_secret: "should-be-dropped",
    },
  });
  span.end("error");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.attrs.warning_fingerprint, fp);
  assert.equal("warning_text" in recorded[0]!.attrs, false, "warning_text is not allowlisted in trace contract");
  assert.equal(recorded[0]!.attrs.cli_version, "1.5.18");
  assert.equal(recorded[0]!.attrs.turn_duration_ms, 840);
  assert.equal("unlisted_secret" in recorded[0]!.attrs, false);

  // End-to-end check against LocalRotatingTraceSink via emitEvent (matching recordDaemonEvent):
  // warning_fingerprint must survive attribute sanitization intact while warning_text is dropped.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-warn-trace-"));
  try {
    const sink = new LocalRotatingTraceSink({ machineDir: tmpDir });
    const sinkTracer = createSpanAttrContractTracer(new BasicTracer({ sink }), DAEMON_CORE_TRACE_ATTR_CONTRACTS);
    sinkTracer.emitEvent(ANTIGRAVITY_SYNTHETIC_WARNING_EVENT, {
      surface: "daemon",
      attrs: {
        agentId: "agy-1",
        launchId: "launch-1",
        runtime: "antigravity",
        model: "gemini-3.8-pro",
        cli_version: "1.5.18",
        classification: "unrecognized_warning",
        text_length: 42,
        turn_duration_ms: 840,
        warning_fingerprint: fp,
        warning_text: "⚠ Should be dropped",
        status: "error",
      },
    });
    const traceDir = path.join(tmpDir, "traces");
    const files = (await readdir(traceDir)).filter((name) => name.endsWith(".jsonl"));
    assert.ok(files.length >= 1);
    const lines = (await readFile(path.join(traceDir, files[0]!), "utf8")).trim().split("\n");
    const parsed = JSON.parse(lines[0]!) as { name: string; attrs: Record<string, unknown> };
    assert.equal(parsed.name, ANTIGRAVITY_SYNTHETIC_WARNING_EVENT);
    assert.equal(parsed.attrs.warning_fingerprint, fp);
    assert.equal("warning_text" in parsed.attrs, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function antigravityPrepareLaunch(ctx: { workingDirectory: string; standingPrompt: string; config: { sessionId?: string | null } }) {
  return Promise.resolve({
    runtimeId: "antigravity" as const,
    installation: { kind: "available" as const, via: "executable" as const, command: "agy", path: "/usr/local/bin/agy", version: "1.5.18" },
    options: {
      cwd: ctx.workingDirectory,
      systemPrompt: ctx.standingPrompt,
      ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}),
    },
    busyDelivery: "after_turn" as const,
  });
}

function wrapAntigravityAcpRecords(
  getNowMs: () => number,
  promptNative: () => Record<string, unknown>,
) {
  return <S extends { records(): readonly RawEvent[] }>(session: S): S => {
    const originalRecords = session.records.bind(session);
    return Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
      records(): readonly RawEvent[] {
        return originalRecords().map((rec) => {
          if (rec.kind !== "frame") return rec;
          if (rec.body.events.some((ev) => ev.kind === "text_delta")) {
            return { ...rec, receivedAt: getNowMs(), body: { ...rec.body, type: "agent_message_chunk" } };
          }
          if (rec.body.events.some((ev) => ev.kind === "turn_ended")) {
            return {
              ...rec,
              receivedAt: getNowMs(),
              body: { ...rec.body, type: "session/prompt", native: promptNative() },
            };
          }
          return rec;
        });
      },
    });
  };
}

test("OarAgentHost promotes unrecognized Antigravity synthetic ⚠ turns (including split whitespace + ⚠ chunks) to runtime failure, emits only warning_fingerprint to traces, logs raw text + fingerprint locally, avoids committing fresh sessions, and doubles backoff", async () => {
  const longSuffix = "x".repeat(400);
  const warningText = `⚠ Model quota threshold reached. Claim a banked reset in agy to continue. ${longSuffix}\n`;
  let nowMs = BASE_TIME;
  const ledger = new ProviderLimitLedger({ now: () => nowMs });
  let turnIndex = 0;
  const warnSpy = vi.spyOn(logger, "warn");

  try {
    activeHarness = await harness({
      deps: {
        now: () => nowMs,
        providerLimits: ledger,
        providerLimitBackoff: { baseMs: 1_000, maxMs: 60_000, jitterRatio: 0, jitterRandom: () => 0 },
        prepareLaunch: antigravityPrepareLaunch,
      },
      wrapSession: wrapAntigravityAcpRecords(() => nowMs, () => ({ stopReason: "end_turn" })),
      turn: async (turn) => {
        turnIndex += 1;
        // Split leading whitespace and `⚠ ...` across two chunks to test multi-chunk deferral.
        turn.say("\n");
        turn.say(warningText);
      },
    });

    const cfg = makeConfig({ runtime: "antigravity", model: "gemini-3.8-pro" });
    activeHarness.host.start(request({ agentId: "agy-1", config: cfg }));
    await until(() => activeHarness!.events.some((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT), "first synthetic warning trace");

    const expectedFp = fingerprintAntigravitySyntheticWarning(warningText);
    const firstTrace = activeHarness.events.find((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT);
    assert.ok(firstTrace);
    assert.equal(firstTrace.attrs.runtime, "antigravity");
    assert.equal(firstTrace.attrs.cli_version, "1.5.18");
    assert.equal(firstTrace.attrs.classification, "unrecognized_warning");
    assert.equal(firstTrace.attrs.warning_fingerprint, expectedFp);
    assert.equal("warning_text" in firstTrace.attrs, false, "trace never includes raw or truncated warning text");

    // Local daemon log carries both the fingerprint and the warning text for operator correlation.
    const warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(" "));
    assert.ok(
      warnLines.some((line) => line.includes(`warning_fingerprint=${expectedFp}`) && line.includes("Model quota threshold reached.")),
      "local daemon log records fingerprint alongside warning text",
    );

    // Sibling daemon.agent.oar.turn_failed event omits runtime_error_message_excerpt so CLI text cannot leak there either.
    const turnFailed = activeHarness.events.find((e) => e.name === "daemon.agent.oar.turn_failed");
    assert.ok(turnFailed);
    assert.equal("runtime_error_message_excerpt" in turnFailed.attrs, false, "turn_failed omits runtime_error_message_excerpt for synthetic warnings");

    // Fresh session was NOT committed via rawEvents on a turn-1 synthetic warning.
    assert.equal(activeHarness.framesOf("agent:session").length, 0);

    // Published to lastRuntimeError (detailKind: "runtime_error") with full raw text for admins.
    const errorFrames = activeHarness.framesOf("agent:activity").filter((f) => f.detailKind === "runtime_error");
    assert.ok(errorFrames.some((f) => f.detail.includes(longSuffix)));

    // Exponential backoff armed on attempt 1 (1_000ms).
    assert.equal(limitEvents(activeHarness, "agy-1").length, 1);
    assert.equal(limitEvents(activeHarness, "agy-1")[0]!.attrs.attempts, 1);
    assert.equal(limitEvents(activeHarness, "agy-1")[0]!.attrs.delay_ms, 1_000);

    // Advance past the 1s backoff and deliver a new message: split "\n" + "⚠ ..." must NOT reset attempts back to 1!
    nowMs += 1_500;
    await activeHarness.host.deliverMessage("agy-1", message("m-2", { content: "ping again" }));
    await until(() => limitEvents(activeHarness!, "agy-1").length >= 2, "second backoff");
    assert.equal(turnIndex, 2);
    assert.equal(limitEvents(activeHarness, "agy-1")[1]!.attrs.attempts, 2);
    assert.equal(limitEvents(activeHarness, "agy-1")[1]!.attrs.delay_ms, 2_000);
  } finally {
    warnSpy.mockRestore();
  }
});

test("OarAgentHost classifies Antigravity quota notice with appended banked-reset copy as quota_exhausted with parsed reset time", async () => {
  const warningText = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h30m. You can claim a banked reset.\n";
  const nowMs = BASE_TIME;
  const ledger = new ProviderLimitLedger({ now: () => nowMs });

  activeHarness = await harness({
    deps: {
      now: () => nowMs,
      providerLimits: ledger,
      prepareLaunch: antigravityPrepareLaunch,
    },
    wrapSession: wrapAntigravityAcpRecords(() => nowMs, () => ({ stopReason: "end_turn" })),
    turn: async (turn) => {
      turn.say(warningText);
    },
  });

  const cfg = makeConfig({ runtime: "antigravity", model: "gemini-3.8-pro" });
  activeHarness.host.start(request({ agentId: "agy-quota", config: cfg }));
  await until(() => activeHarness!.events.some((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT), "quota synthetic warning trace");

  const trace = activeHarness.events.find((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT);
  assert.ok(trace);
  assert.equal(trace.attrs.classification, "quota_with_suffix");
  assert.equal(trace.attrs.warning_fingerprint, fingerprintAntigravitySyntheticWarning(warningText));
  assert.equal("warning_text" in trace.attrs, false);

  const limits = limitEvents(activeHarness, "agy-quota");
  assert.equal(limits.length, 1);
  assert.equal(limits[0]!.attrs.provider_limit_kind, "quota_exhausted");
  assert.equal(limits[0]!.attrs.delay_ms, (1 * 3600 + 30 * 60) * 1000);

  const errorFrames = activeHarness.framesOf("agent:activity").filter((f) => f.detailKind === "runtime_error");
  assert.ok(errorFrames.some((f) => f.detail.includes("You can claim a banked reset.")));
});

test("OarAgentHost keeps a real Antigravity model reply starting with ⚠ (positive usage) as completed, commits the session, and flushes model-output release", async () => {
  const realWarningReply = "⚠ Heads up: this migration touches a large table.";
  const nowMs = BASE_TIME;
  const ledger = new ProviderLimitLedger({ now: () => nowMs });
  ledger.record("shared:antigravity", {
    attempts: 1,
    reason: "rate_limited",
    untilMs: nowMs - 1_000,
    providerLimitKind: "transient_rate_limit",
    pool: "gemini",
    recordedAtMs: nowMs - 2_000,
  }, { host: "oar", agentId: "agy-2" });

  activeHarness = await harness({
    deps: {
      now: () => nowMs,
      providerLimits: ledger,
      prepareLaunch: antigravityPrepareLaunch,
    },
    wrapSession: wrapAntigravityAcpRecords(
      () => nowMs,
      () => ({ stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 18, totalTokens: 138 } }),
    ),
    turn: async (turn) => {
      turn.say(realWarningReply);
    },
  });

  const cfg = makeConfig({ runtime: "antigravity", model: "gemini-3.8-pro" });
  activeHarness.host.start(request({ agentId: "agy-2", config: cfg }));
  await until(() => activeHarness!.framesOf("agent:turn:ended").length >= 1, "completed turn");

  assert.equal(activeHarness.framesOf("agent:turn:ended")[0]!.outcome, "completed");
  assert.equal(activeHarness.events.some((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT), false);
  assert.equal(activeHarness.framesOf("agent:session").length, 1, "genuine ⚠ reply committed fresh session");
  assert.equal(ledger.get("shared:antigravity", nowMs, "gemini"), undefined, "deferred model-output release cleared prior limit");
});

test("#proj-runtime:#155: unrecognized Antigravity synthetic warning scopes backoff to that agent without fanning out shared_credential_limit to peers", async () => {
  const warningText = "⚠ Unexpected backend notice with no known quota format.\n";
  let nowMs = BASE_TIME;
  const ledger = new ProviderLimitLedger({ now: () => nowMs });
  let turnNum = 0;
  let peerReplies = 0;

  activeHarness = await harness({
    deps: {
      now: () => nowMs,
      providerLimits: ledger,
      providerLimitBackoff: { baseMs: 10_000, maxMs: 60_000, jitterRatio: 0, jitterRandom: () => 0 },
      prepareLaunch: antigravityPrepareLaunch,
    },
    wrapSession: (session) => {
      const originalRecords = session.records.bind(session);
      return Object.assign(session, {
        records(): readonly RawEvent[] {
          const all = originalRecords();
          const hasWarning = all.some(
            (r) => r.kind === "frame" && r.body.events.some((ev) => ev.kind === "text_delta" && ev.text.includes("Unexpected backend notice")),
          );
          return all.map((rec) => {
            if (rec.kind !== "frame") return rec;
            if (rec.body.events.some((ev) => ev.kind === "text_delta")) {
              return { ...rec, receivedAt: nowMs, body: { ...rec.body, type: "agent_message_chunk" } };
            }
            if (rec.body.events.some((ev) => ev.kind === "turn_ended")) {
              return {
                ...rec,
                receivedAt: nowMs,
                body: {
                  ...rec.body,
                  type: "session/prompt",
                  native: hasWarning ? { stopReason: "end_turn" } : { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
                },
              };
            }
            return rec;
          });
        },
      });
    },
    turn: async (turn) => {
      turnNum += 1;
      if (turnNum === 2) {
        turn.say(warningText);
        return;
      }
      peerReplies += 1;
      turn.say("Peer answer ok.");
    },
  });

  const cfg = makeConfig({ runtime: "antigravity", model: "gemini-4-neon" });
  activeHarness.host.start(request({ agentId: "agy-peer", config: cfg }));
  await until(() => peerReplies >= 1, "peer initial turn completed");

  activeHarness.host.start(request({ agentId: "agy-1", config: cfg }));
  await until(() => limitEvents(activeHarness!, "agy-1").length >= 1, "agy-1 backoff recorded");

  const agy1Limit = limitEvents(activeHarness, "agy-1")[0]!;
  assert.equal(agy1Limit.attrs.credential_key_kind, "agent");
  assert.equal(ledger.get("shared:antigravity", nowMs, "gemini"), undefined, "shared Antigravity credential must not be held");
  assert.ok(ledger.get("agent:agy-1", nowMs), "agy-1 owns its own fallback backoff");

  const fanout = activeHarness.events.filter(
    (e) => e.name === "daemon.agent.runtime_error_delivery_backoff.restored" && e.attrs.restore_point === "shared_credential_limit",
  );
  assert.equal(fanout.length, 0, "unrecognized warning must not fan out shared_credential_limit to peer agents");

  // Peer agent continues receiving messages immediately without waiting on agy-1's 10s backoff.
  await activeHarness.host.deliverMessage("agy-peer", message("m-peer-2", { content: "still alive?" }));
  await until(() => peerReplies >= 2, "peer processed new message immediately");
});
