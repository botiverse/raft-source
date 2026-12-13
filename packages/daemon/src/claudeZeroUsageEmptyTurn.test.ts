import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { RawEvent } from "@botiverse/oar";
import { BasicTracer, createSpanAttrContractTracer } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import { DAEMON_CORE_TRACE_ATTR_CONTRACTS } from "./core";
import { logger } from "./logger";
import { harness, limitEvents, makeConfig, request, until, type Harness } from "./testing/oarAgentHostHarness";
import { ProviderLimitLedger } from "./providerLimitLedger";
import {
  CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT,
  CLAUDE_ZERO_USAGE_EMPTY_TURN_MESSAGE,
  claudeZeroUsageEmptyTurnTraceAttrs,
  detectOarClaudeZeroUsageEmptyTurn,
  inspectClaudeZeroUsageEmptyResult,
} from "./claudeZeroUsageEmptyTurn";

const ROOT_SESSION = "claude-session-1";

function promptRequest(seq: number, id: string): RawEvent {
  return {
    seq,
    receivedAt: seq * 10,
    sessionId: ROOT_SESSION,
    agentPath: [],
    kind: "request",
    direction: "toRuntime",
    id,
    body: { kind: "prompt", input: "hello" },
  };
}

function promptAccepted(seq: number, requestId: string): RawEvent {
  return {
    seq,
    receivedAt: seq * 10,
    sessionId: ROOT_SESSION,
    agentPath: [],
    kind: "response",
    requestId,
    body: { kind: "accepted" },
  };
}

function claudeFrame(
  seq: number,
  type: string,
  native: Record<string, unknown>,
  events: Array<{ kind: string; [key: string]: unknown }> = [],
  agentPath: readonly string[] = [],
): RawEvent {
  return {
    seq,
    receivedAt: seq * 10,
    sessionId: ROOT_SESSION,
    agentPath,
    kind: "frame",
    body: { type, native, events: events as never },
  };
}

function zeroUsageResultNative(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    num_turns: 2,
    duration_ms: 4820,
    duration_api_ms: 4210,
    total_cost_usd: 0,
    result: "",
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    ...overrides,
  };
}

describe("inspectClaudeZeroUsageEmptyResult", () => {
  test("detects the cs67 25b69619 all-zero usage empty result and uses fallback wording", () => {
    const match = inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative());
    assert.ok(match);
    assert.equal(match.message, CLAUDE_ZERO_USAGE_EMPTY_TURN_MESSAGE);
    assert.deepEqual(match.metadata, {
      numTurns: 2,
      stopReason: "end_turn",
      durationMs: 4820,
      durationApiMs: 4210,
      resultTextPresent: false,
      resultCharCount: 0,
    });
  });

  test("surfaces non-empty result text while keeping scrubbed local log text", () => {
    const raw = "Credit balance is too low (token=sk_agent_secret1234567890)";
    const match = inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ result: raw }));
    assert.ok(match);
    assert.equal(match.message, raw);
    assert.equal(match.metadata.resultTextPresent, true);
    assert.equal(match.metadata.resultCharCount, raw.length);
    assert.ok(!match.localLogText.includes("sk_agent_secret1234567890"));
  });

  test("allows modelUsage with zero usage tokens alongside non-zero capacity limits", () => {
    const match = inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({
      modelUsage: {
        "claude-sonnet-4-6": {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          contextWindow: 1000000,
          maxOutputTokens: 64000,
          costUSD: 0,
        },
      },
    }));
    assert.ok(match);
  });

  test("fails closed when num_turns is 0 or absent", () => {
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ num_turns: 0 })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ num_turns: undefined })), null);
  });

  test("fails closed when usage is absent, empty, non-zero, or non-finite", () => {
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ usage: undefined })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ usage: {} })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ usage: { input_tokens: 1, output_tokens: 0 } })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1200 } })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ usage: { input_tokens: 0, output_tokens: Number.NaN } })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({
      modelUsage: { "claude-opus-5-5": { inputTokens: 0, outputTokens: 5 } },
    })), null);
  });

  test("drops non-token free-text stop_reason from metadata", () => {
    const match = inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({
      stop_reason: "custom gateway message with spaces / secrets",
    }));
    assert.ok(match);
    assert.equal(match.metadata.stopReason, undefined);
    assert.equal("stop_reason" in claudeZeroUsageEmptyTurnTraceAttrs(match.metadata, "legacy"), false);
  });

  test("fails closed on non-success, is_error, refusal, or structured_output", () => {
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ subtype: "error_during_execution" })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ is_error: true })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ stop_reason: "refusal" })), null);
    assert.equal(inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ structured_output: { ok: true } })), null);
  });
});

describe("detectOarClaudeZeroUsageEmptyTurn", () => {
  test("detects an OAR Claude turn using real OAR result/success frame type and ignores empty reasoning frames", () => {
    const records: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "stream_event", { type: "stream_event", event: { type: "message_start" } }),
      claudeFrame(4, "stream_event", { type: "stream_event", event: { type: "content_block_start" } }),
      claudeFrame(5, "stream_event", { type: "stream_event", event: { type: "content_block_stop" } }),
      claudeFrame(6, "assistant", { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } }, [{ kind: "reasoning", content: { kind: "empty" } }]),
      claudeFrame(7, "stream_event", { type: "stream_event", event: { type: "message_delta" } }),
      claudeFrame(8, "stream_event", { type: "stream_event", event: { type: "message_stop" } }),
      claudeFrame(9, "result/success", zeroUsageResultNative(), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];

    const match = detectOarClaudeZeroUsageEmptyTurn(records, 9);
    assert.ok(match);
    assert.deepEqual(match.outcome, {
      kind: "failed",
      failure: "unknown",
      reason: CLAUDE_ZERO_USAGE_EMPTY_TURN_MESSAGE,
    });
  });

  test("returns null when the turn produced real text, tool calls, thinking, compaction, or synthetic informational text", () => {
    const withText: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "assistant", { type: "assistant", message: { content: [{ type: "text", text: "Hello!" }] } }, [{ kind: "text_delta", text: "Hello!" }]),
      claudeFrame(4, "result/success", zeroUsageResultNative(), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];
    assert.equal(detectOarClaudeZeroUsageEmptyTurn(withText, 4), null);

    const withTool: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "assistant", { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }, [{ kind: "tool_call_started", callId: "t1", tool: "Bash" }]),
      claudeFrame(4, "result/success", zeroUsageResultNative(), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];
    assert.equal(detectOarClaudeZeroUsageEmptyTurn(withTool, 4), null);

    const withSyntheticInfo: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "assistant", { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }),
      claudeFrame(4, "result/success", zeroUsageResultNative({ num_turns: 1 }), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];
    assert.equal(detectOarClaudeZeroUsageEmptyTurn(withSyntheticInfo, 4), null);

    const withCompaction: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "system/compact_boundary", { type: "system", subtype: "compact_boundary" }),
      claudeFrame(4, "result/success", zeroUsageResultNative({ num_turns: 1 }), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];
    assert.equal(detectOarClaudeZeroUsageEmptyTurn(withCompaction, 4), null);
  });

  test("isolates turns so prior turn output does not mask a subsequent empty turn", () => {
    const records: RawEvent[] = [
      promptRequest(1, "req-1"),
      promptAccepted(2, "req-1"),
      claudeFrame(3, "assistant", { type: "assistant", message: { content: [{ type: "text", text: "Turn 1 OK" }] } }, [{ kind: "text_delta", text: "Turn 1 OK" }]),
      claudeFrame(4, "result/success", zeroUsageResultNative({ usage: { input_tokens: 100, output_tokens: 20 } }), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
      promptRequest(5, "req-2"),
      promptAccepted(6, "req-2"),
      claudeFrame(7, "stream_event", { type: "stream_event", event: { type: "content_block_stop" } }),
      claudeFrame(8, "result/success", zeroUsageResultNative({ result: "Account paused" }), [{ kind: "turn_ended", outcome: { kind: "completed" } }]),
    ];

    const match = detectOarClaudeZeroUsageEmptyTurn(records, 8);
    assert.ok(match);
    assert.equal(match.outcome.reason, "Account paused");
    assert.equal(match.metadata.resultTextPresent, true);
  });
});

describe("LocalRotatingTraceSink disk read-back (#proj-runtime:#148)", () => {
  test("preserves claude.zero_usage_empty_turn attrs and boolean resultIsError while rejecting non-boolean resultIsError", async () => {
    const machineDir = await mkdtemp(path.join(os.tmpdir(), "slock-148-trace-"));
    try {
      const sink = new LocalRotatingTraceSink({ machineDir, maxFileBytes: 1024 * 1024, maxFiles: 4 });
      const rawTracer = new BasicTracer({ sink });
      const tracer = createSpanAttrContractTracer(rawTracer, DAEMON_CORE_TRACE_ATTR_CONTRACTS);
      const match = inspectClaudeZeroUsageEmptyResult(zeroUsageResultNative({ result: "Sensitive notice" }));
      assert.ok(match);

      tracer.emitEvent(CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT, {
        surface: "daemon",
        attrs: {
          agentId: "agent-1",
          launchId: "launch-1",
          runtime: "claude",
          model: "sonnet",
          ...claudeZeroUsageEmptyTurnTraceAttrs(match.metadata, "legacy"),
          // Any rogue raw text field must be dropped by DAEMON_CORE_TRACE_ATTR_CONTRACTS.
          result_text: "Sensitive notice",
        },
      });
      tracer.emitEvent("daemon.runtime.telemetry.token_usage", {
        surface: "daemon",
        attrs: {
          agentId: "agent-1",
          resultSubtype: "success",
          resultIsError: false,
        },
      });
      tracer.emitEvent("daemon.runtime.telemetry.token_usage_bad", {
        surface: "daemon",
        attrs: {
          agentId: "agent-1",
          resultIsError: "must-not-write-string" as unknown as boolean,
        },
      });

      const dir = path.join(machineDir, "traces");
      const records: Array<{ name?: string; attrs?: Record<string, unknown> }> = [];
      for (const name of readdirSync(dir)) {
        const text = await readFile(path.join(dir, name), "utf8");
        for (const line of text.split("\n").filter(Boolean)) {
          records.push(JSON.parse(line));
        }
      }

      const emptyTurnRec = records.find((r) => r.name === CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT);
      assert.ok(emptyTurnRec?.attrs);
      assert.deepEqual(emptyTurnRec.attrs, {
        agentId: "agent-1",
        launchId: "launch-1",
        runtime: "claude",
        model: "sonnet",
        host: "legacy",
        num_turns: 2,
        stop_reason: "end_turn",
        duration_ms: 4820,
        duration_api_ms: 4210,
        result_text_present: true,
        result_char_count: "Sensitive notice".length,
      });

      const usageRec = records.find((r) => r.name === "daemon.runtime.telemetry.token_usage");
      assert.equal(usageRec?.attrs?.resultIsError, false);

      const badUsageRec = records.find((r) => r.name === "daemon.runtime.telemetry.token_usage_bad");
      assert.equal("resultIsError" in (badUsageRec?.attrs ?? {}), false);
    } finally {
      await rm(machineDir, { recursive: true, force: true });
    }
  });
});

describe("OarAgentHost integration (#proj-runtime:#148)", () => {
  let activeHarness: Harness | null = null;

  afterEach(async () => {
    await activeHarness?.cleanup();
    activeHarness = null;
  });

  test("promotes a silent zero-usage empty Claude turn (result/success) to failed, surfaces result text without leaking into traces, and does not poison the shared Claude credential ledger", async () => {
    let nowMs = 1_700_000_000_000;
    const ledger = new ProviderLimitLedger({ now: () => nowMs });
    const warnSpy = vi.spyOn(logger, "warn");
    const secretNotice = "Your Claude account needs attention (user@example.com)";

    try {
      activeHarness = await harness({
        deps: {
          now: () => nowMs,
          providerLimits: ledger,
          providerLimitBackoff: { baseMs: 1_000, maxMs: 60_000, jitterRatio: 0, jitterRandom: () => 0 },
        },
        wrapSession: <S extends { records(): readonly RawEvent[] }>(session: S): S => {
          const originalRecords = session.records.bind(session);
          return Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
            records(): readonly RawEvent[] {
              return originalRecords().map((rec) => {
                if (rec.kind === "frame" && rec.body.events.some((ev) => ev.kind === "turn_ended")) {
                  return {
                    ...rec,
                    receivedAt: nowMs,
                    body: {
                      ...rec.body,
                      type: "result/success",
                      native: zeroUsageResultNative({ result: secretNotice }),
                    },
                  };
                }
                return rec;
              });
            },
          });
        },
        turn: async () => {
          // Empty turn: zero text, zero tools, completes normally in OAR.
        },
      });

      const cfg = makeConfig({ runtime: "claude", model: "sonnet" });
      activeHarness.host.start(request({ agentId: "claude-empty-1", config: cfg }));
      await until(
        () => activeHarness!.events.some((e) => e.name === CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT),
        "claude zero-usage empty turn trace",
      );

      const emptyTrace = activeHarness.events.find((e) => e.name === CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT);
      assert.ok(emptyTrace);
      assert.equal(emptyTrace.attrs.host, "oar");
      assert.equal(emptyTrace.attrs.runtime, "claude");
      assert.equal(emptyTrace.attrs.num_turns, 2);
      assert.equal(emptyTrace.attrs.stop_reason, "end_turn");
      assert.equal(emptyTrace.attrs.result_text_present, true);
      assert.equal(emptyTrace.attrs.result_char_count, secretNotice.length);

      const turnFailed = activeHarness.events.find((e) => e.name === "daemon.agent.oar.turn_failed");
      assert.ok(turnFailed);
      assert.equal(turnFailed.attrs.runtime_error_class, "RuntimeError");
      assert.equal("runtime_error_message_excerpt" in turnFailed.attrs, false, "raw result text stays out of turn_failed trace excerpt");

      const errorActivities = activeHarness.framesOf("agent:activity").filter((f) => f.detailKind === "runtime_error");
      assert.ok(errorActivities.some((f) => f.detail.includes("Your Claude account needs attention")));

      // Must NOT synthesize a whole-sign-in rate-limit backoff that would hold
      // unrelated healthy Claude agents sharing the same OAuth login.
      assert.equal(limitEvents(activeHarness, "claude-empty-1").length, 0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
