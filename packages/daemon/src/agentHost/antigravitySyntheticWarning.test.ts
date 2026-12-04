import assert from "node:assert/strict";
import { afterEach } from "vitest";
import type { RawEvent } from "@botiverse/oar";
import { BasicTracer, createSpanAttrContractTracer } from "@botiverse/raft-shared";
import {
  ANTIGRAVITY_SYNTHETIC_WARNING_EVENT,
  ANTIGRAVITY_SYNTHETIC_WARNING_TRACE_MAX_CHARS,
  detectAntigravitySyntheticWarning,
} from "./antigravitySyntheticWarning";
import { DAEMON_CORE_TRACE_ATTR_CONTRACTS } from "../core";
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
  assert.equal(match.warningText, text.trim());
});

test("detectAntigravitySyntheticWarning: recognizes completely new ⚠ wording with zero usage (absent or all-zero tokens) and truncates/redacts trace excerpt to 256 chars", () => {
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
  assert.equal(match.warningText.length, ANTIGRAVITY_SYNTHETIC_WARNING_TRACE_MAX_CHARS);
  assert.equal(match.warningText.includes("sk-ant-api03-1234567890"), false, "diagnostic redaction masks tokens");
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

test("DAEMON_CORE_TRACE_ATTR_CONTRACTS allows daemon.agent.antigravity.synthetic_warning_turn attrs and drops unlisted ones", () => {
  const recorded: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const base = new BasicTracer({
    sink: {
      record: (span) => { recorded.push({ name: span.name, attrs: { ...(span.attrs ?? {}) } }); },
    },
  });
  const tracer = createSpanAttrContractTracer(base, DAEMON_CORE_TRACE_ATTR_CONTRACTS);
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
      warning_text: "⚠ Notice",
      unlisted_secret: "should-be-dropped",
    },
  });
  span.end("error");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.attrs.warning_text, "⚠ Notice");
  assert.equal(recorded[0]!.attrs.cli_version, "1.5.18");
  assert.equal(recorded[0]!.attrs.turn_duration_ms, 840);
  assert.equal("unlisted_secret" in recorded[0]!.attrs, false);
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

test("OarAgentHost promotes unrecognized Antigravity synthetic ⚠ turns (including split whitespace + ⚠ chunks) to runtime failure, caps trace excerpts at 256 chars, avoids committing fresh sessions or stamping host_aborted, and doubles backoff", async () => {
  const longSuffix = "x".repeat(400);
  const warningText = `⚠ Model quota threshold reached. Claim a banked reset in agy to continue. ${longSuffix}\n`;
  let nowMs = BASE_TIME;
  const ledger = new ProviderLimitLedger({ now: () => nowMs });
  let turnIndex = 0;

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

  const firstTrace = activeHarness.events.find((e) => e.name === ANTIGRAVITY_SYNTHETIC_WARNING_EVENT);
  assert.ok(firstTrace);
  assert.equal(firstTrace.attrs.runtime, "antigravity");
  assert.equal(firstTrace.attrs.cli_version, "1.5.18");
  assert.equal(firstTrace.attrs.classification, "unrecognized_warning");
  assert.equal(String(firstTrace.attrs.warning_text).length, ANTIGRAVITY_SYNTHETIC_WARNING_TRACE_MAX_CHARS);

  // Sibling daemon.agent.oar.turn_failed event also caps runtime_error_message_excerpt at 256 chars (no 1024-char leak).
  const turnFailed = activeHarness.events.find((e) => e.name === "daemon.agent.oar.turn_failed");
  assert.ok(turnFailed);
  assert.equal(turnFailed.attrs.runtime_error_message_excerpt, firstTrace.attrs.warning_text);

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
  assert.equal(trace.attrs.warning_text, warningText.trim());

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
