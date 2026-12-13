// The `daemon.runtime.turn` span of an OAR-hosted agent's turns: one span per
// turn, ended once with the legacy host's outcome values and counters, so the
// observability report reads both hosts' turns with one query.
//
// RED proof (reverse-verified): drop the `trace.start(...)` calls in
// `traceTurnEvent` (oarAgentHost.ts) and every test here finds no turn span;
// let model work see a cut turn's waiting span as running (`trace.open` for
// `trace.turnRunning`) and the runtime's next turn is folded into it; drop
// the exit wait's timer and a cut turn with no exit never ends.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import type { Cursor, Event, EventObserver, EventsOptions, RawEvent, RawEventObserver, Session } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { BasicTracer, MemoryTraceSink, PASSIVE_RENDER_COUNTS_DDL, PASSIVE_RENDER_COUNTS_UPSERT, type CompletedTraceSpan, type Tracer } from "@botiverse/raft-shared";
import { configPassiveAx, publishSpawnContextGeneration, readContextGeneration } from "../contextGeneration";
import { spawnCliTransportDir } from "../drivers/cliTransport";
import { senderLedgerPath } from "../senderLedger";
import type { SpawnContext } from "../drivers/types";
import { harness, makeConfig, message, request, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";
import { trailingTurnUsageFromRecord, type OarAgentHostDeps } from "./oarAgentHost";

/** A tracer that keeps every span and counts each span's `end` calls (BasicTracer ignores a second one). */
function recordingTracer() {
  const sink = new MemoryTraceSink();
  const inner = new BasicTracer({ sink });
  const started: string[] = [];
  const ends = new Map<string, number>();
  const tracer: Tracer = {
    startSpan(name, options) {
      const span = inner.startSpan(name, options);
      if (name === "daemon.runtime.turn") started.push(span.context.spanId);
      return {
        context: span.context,
        addEvent: (eventName, attrs) => span.addEvent(eventName, attrs),
        end: (status, endOptions) => {
          ends.set(span.context.spanId, (ends.get(span.context.spanId) ?? 0) + 1);
          span.end(status, endOptions);
        },
      };
    },
    emitEvent: (name, options) => inner.emitEvent(name, options),
  };
  return {
    tracer,
    turns: (): CompletedTraceSpan[] => sink.getAllSpans().filter((span) => span.name === "daemon.runtime.turn"),
    /** Every turn span started was ended, each exactly once. */
    assertEachEndedOnce(): void {
      for (const spanId of started) assert.equal(ends.get(spanId), 1, `turn span ${spanId} ended once`);
    },
    startedCount: () => started.length,
  };
}

/** The harness's grok launch, keeping the proxy's send outcome hook the host passes (the agent's raft CLI goes through it). */
function launchKeepingSendOutcome(keep: (hook: SpawnContext["agentCredentialProxySendOutcome"]) => void): OarAgentHostDeps["prepareLaunch"] {
  return async (ctx) => {
    keep(ctx.agentCredentialProxySendOutcome);
    return {
      runtimeId: "grok",
      installation: { kind: "available", via: "bundled" },
      options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
      busyDelivery: "after_turn",
    };
  };
}

type Tokens = { input: number; output: number; cacheRead?: number };

/**
 * The session's root `usage` reports carry these running totals, one per
 * turn. The scripted runtime reports its usage as real runtimes may: in the
 * record that ends the turn, after the turn end.
 */
function withUsage(session: Session, totals: Tokens[]): Session {
  let turn = 0;
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "events") {
        return (observer: EventObserver, options?: EventsOptions) => target.events((event: Event) => {
          if (event.kind === "usage" && event.agentPath.length === 0 && turn < totals.length) {
            observer({ ...event, usage: { ...event.usage, tokens: totals[turn]! } });
            turn += 1;
            return;
          }
          observer(event);
        }, options);
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const waitForAbort = (turn: ScriptedTurn) => new Promise<void>((resolve) => {
  if (turn.signal.aborted) resolve();
  else turn.signal.addEventListener("abort", () => resolve(), { once: true });
});

async function started(h: Harness, trace: ReturnType<typeof recordingTracer>, count = 1): Promise<void> {
  await until(() => trace.startedCount() >= count, `turn span ${count} open`);
}

test("a completed OAR turn is one daemon.runtime.turn span: outcome, counters, Raft sends and tokens as on the legacy host", async () => {
  const trace = recordingTracer();
  let sendOutcome: SpawnContext["agentCredentialProxySendOutcome"];
  const h = await harness({
    turn: async (t) => {
      await t.tool("shell", "raft message send --target \"#a\" <<'RAFTMSG'\nOn it.\nRAFTMSG", () => {
        // What the agent's proxy hears from the Server for this send.
        // Into a thread of the conversation the turn was delivered for (`#general`): it counts toward it.
        sendOutcome?.({ state: "sent", messageId: "m-sent", conversationId: "thread-ch-9", target: "#general:abcd1234" });
        return "Message sent to #a.";
      });
      // An MCP send: the one tool call the legacy host counts as a send attempt (the shell send above is a command).
      await t.tool("send_message", JSON.stringify({ target: "#a", content: "Done." }), () => "sent");
      t.say("done");
    },
    wrapSession: (session) => withUsage(session, [{ input: 1_200, output: 300, cacheRead: 200 }, { input: 2_000, output: 500, cacheRead: 300 }]),
    deps: { prepareLaunch: launchKeepingSendOutcome((hook) => { sendOutcome = hook; }) },
  });
  h.host.setTracer(trace.tracer);
  try {
    assert.deepEqual(await h.host.start(request({ wakeMessage: message("m-1") })), { kind: "started" });
    await until(() => trace.turns().length === 1, "first turn span ended");
    const [first] = trace.turns();
    assert.equal(first!.status, "ok");
    assert.equal(first!.attrs?.outcome, "turn-completed");
    assert.equal(first!.attrs?.reason, "spawn");
    assert.equal(first!.attrs?.agentId, "agent-1");
    assert.equal(first!.attrs?.runtime, "grok");
    assert.equal(first!.attrs?.model, "default");
    assert.equal(first!.attrs?.host, "oar");
    assert.equal(first!.attrs?.hasSession, true);
    assert.equal(first!.attrs?.messageId, "m-1");
    assert.equal(first!.attrs?.launch_id, "launch-1");
    assert.equal(first!.attrs?.runtime_tool_calls_count, 2);
    assert.equal(first!.attrs?.runtime_tool_outputs_count, 2);
    assert.equal(first!.attrs?.runtime_raft_message_send_attempts_count, 1);
    assert.equal(first!.attrs?.runtime_raft_messages_sent_count, 1);
    assert.equal(first!.attrs?.runtime_raft_messages_sent_to_delivered_count, 1);
    assert.equal(first!.attrs?.runtime_text_events_count, 1);
    assert.equal(first!.attrs?.runtime_span_events_dropped_count, 0);
    // OAR's input includes the cache read; the span's is uncached, as the legacy host's.
    assert.equal(first!.attrs?.input_tokens, 1_000);
    assert.equal(first!.attrs?.output_tokens, 300);
    assert.equal(first!.attrs?.cache_read_tokens, 200);
    assert.equal(first!.events[0]?.name, "daemon.turn.started");
    // The same send in the turn's activity summary (the profile's "Recent activity"), as on the legacy host.
    await until(() => turnSummaryEntries(h).length === 1, "first turn summary");
    assert.equal(turnSummaryEntries(h)[0]!.summary.messagesSent, 1);
    assert.equal(turnSummaryEntries(h)[0]!.summary.lastReplyMessageId, "m-sent");
    assert.ok(first!.events.some((event) => event.name === "runtime.event.received" && event.attrs?.kind === "tool_call_started"));

    // A delivery to the idle agent is the next turn: its own span, its message, and its share of the session's totals.
    await h.host.deliverMessage("agent-1", message("m-2"), { deliveryId: "d-2" });
    await until(() => trace.turns().length === 2, "second turn span ended");
    const second = trace.turns()[1]!;
    assert.equal(second.attrs?.outcome, "turn-completed");
    assert.equal(second.attrs?.reason, "stdin-idle-delivery");
    assert.equal(second.attrs?.messageId, "m-2");
    assert.equal(second.attrs?.deliveryId, "d-2");
    assert.equal(second.attrs?.messages_count, 1);
    assert.equal(typeof second.attrs?.local_wait_ms, "number");
    assert.equal(second.attrs?.runtime_raft_messages_sent_count, 1);
    assert.equal(second.attrs?.runtime_raft_messages_sent_to_delivered_count, 1);
    assert.equal(second.attrs?.input_tokens, 700);
    assert.equal(second.attrs?.output_tokens, 200);
    assert.equal(second.attrs?.cache_read_tokens, 100);
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

// #wg-worker-agent:#3: the span names what the turn handled, the message that
// started it and one steered in while it ran, as conversation and task ids.
test("the turn span lists the conversations and tasks delivered into the turn, a steer's too, ids only", async () => {
  const trace = recordingTracer();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let turns = 0;
  const h = await harness({
    turn: async (t) => { turns += 1; if (turns === 1) await gate; t.say("done"); },
    deps: {
      prepareLaunch: async (ctx) => ({
        runtimeId: "grok",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
        busyDelivery: "now",
      }),
    },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request({ wakeMessage: message("m-1", { channel_id: "11111111-1111-4111-8111-111111111111", channel_name: "eng-name", content: "secret one" }) }));
    await until(() => h.inputs.length === 1, "first turn running");
    const task = message("m-2", {
      channel_id: "33333333-3333-4333-8333-333333333333", channel_name: "task-7", channel_type: "thread",
      parent_channel_id: "11111111-1111-4111-8111-111111111111", parent_channel_name: "eng-name", parent_channel_type: "channel",
      task_conversation_number: 7, content: "secret two",
    });
    assert.equal(await h.host.deliverMessage("agent-1", task, { deliveryId: "d-2" }), true);
    await until(() => h.events.some((event) => event.name === "daemon.agent.oar.delivery" && event.attrs.outcome === "steered"), "steered");
    release();
    await until(() => trace.turns().length === 1, "turn span ended");
    const attrs = trace.turns()[0]!.attrs ?? {};
    assert.equal(attrs.turn_input_count, 2);
    assert.equal(attrs.turn_targets, "channel:11111111-1111-4111-8111-111111111111,task:11111111-1111-4111-8111-111111111111#7");
    assert.equal(attrs.turn_task_refs, "11111111-1111-4111-8111-111111111111#7");
    assert.equal(attrs.turn_targets_capped, false);
    // What started the turn is unchanged: only the wake message's conversation.
    assert.equal(attrs.messages_count, 1);
    const text = JSON.stringify(attrs);
    assert.equal(text.includes("secret"), false);
    assert.equal(text.includes("eng-name"), false);
  } finally {
    release();
    await h.cleanup();
  }
});

/**
 * OAR's answer to an abort on a launch with `endTurnProcessesOnAbort` (OAR 0.99
 * for Grok, #733): a `cleanup` response on the abort request once the
 * aborted turn's processes were ended. The scripted runtime sends none, so it
 * is added after the abort request here.
 */
function withAbortCleanup(session: Session, signalled: number): Session {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "rawEvents") {
        return (observer: RawEventObserver, cursor?: Cursor) => target.rawEvents((record: RawEvent) => {
          observer(record);
          if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "abort") {
            observer({ ...record, kind: "response", requestId: record.id, body: { kind: "cleanup", result: { kind: "completed", signalled } } } as unknown as RawEvent);
          }
        }, cursor);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a Grok Stop with endTurnProcessesOnAbort is complete at OAR's cleanup response on the abort request, traced once", async () => {
  const h = await harness({
    turn: async (t) => { await waitForAbort(t); },
    wrapSession: (session) => withAbortCleanup(session, 2),
    deps: {
      prepareLaunch: async (ctx) => ({
        runtimeId: "grok",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt, endTurnProcessesOnAbort: true },
        busyDelivery: "after_turn",
      }),
    },
  });
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    assert.ok(!h.events.some((event) => event.name === "daemon.agent.turn_interrupt.cleanup"), "nothing before the Stop");
    assert.equal((await h.host.interruptTurn("agent-1")).outcome, "interrupted");
    await until(() => h.events.some((event) => event.name === "daemon.agent.turn_interrupt.cleanup"), "the cleanup traced");
    const cleanups = h.events.filter((event) => event.name === "daemon.agent.turn_interrupt.cleanup");
    assert.equal(cleanups.length, 1);
    assert.equal(cleanups[0]!.attrs.runtime, "grok");
    assert.equal(cleanups[0]!.attrs.outcome, "completed");
    assert.equal(cleanups[0]!.attrs.signalled, 2);
  } finally {
    await h.cleanup();
  }
});

test("a launch without endTurnProcessesOnAbort traces no Stop cleanup", async () => {
  const h = await harness({ turn: async (t) => { await waitForAbort(t); }, wrapSession: (session) => withAbortCleanup(session, 1) });
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    assert.equal((await h.host.interruptTurn("agent-1")).outcome, "interrupted");
    await until(() => h.sessions[0]?.status().value.kind === "idle", "turn ended");
    assert.ok(!h.events.some((event) => event.name === "daemon.agent.turn_interrupt.cleanup"));
  } finally {
    await h.cleanup();
  }
});

test("an interrupted OAR turn ends its span cancelled (turn-interrupted)", async () => {
  const trace = recordingTracer();
  const h = await harness({ turn: async (t) => { t.say("working"); await waitForAbort(t); } });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.framesOf("agent:activity").some((frame) => frame.entries?.some((entry) => entry.kind === "text")), "the turn's text");
    await started(h, trace);
    assert.equal((await h.host.interruptTurn("agent-1")).outcome, "interrupted");
    await until(() => trace.turns().length === 1, "turn span ended");
    const [span] = trace.turns();
    assert.equal(span!.status, "cancelled");
    assert.equal(span!.attrs?.outcome, "turn-interrupted");
    assert.equal(span!.attrs?.runtime_text_events_count, 1);
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a Stop mid-turn ends the turn span once, cancelled, as the stop's process exit", async () => {
  const trace = recordingTracer();
  const h = await harness({ turn: async (t) => { await waitForAbort(t); } });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    await started(h, trace);
    await h.host.stopAgent("agent-1", { wait: true });
    const spans = trace.turns();
    assert.equal(spans.length, 1);
    assert.equal(spans[0]!.status, "cancelled");
    assert.equal(spans[0]!.attrs?.outcome, "process-exit");
    assert.equal(spans[0]!.attrs?.expectedTerminationReason, "explicit_stop");
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a runtime exit mid-turn ends the turn span once with the exit's outcome; the restart's turns get their own", async () => {
  const trace = recordingTracer();
  let turns = 0;
  const h = await harness({
    turn: async (t) => {
      turns += 1;
      if (turns === 1) await waitForAbort(t);
      else t.say("back");
    },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    await started(h, trace);
    // The runtime ends on its own (the host asked for nothing): OAR ends the turn aborted, then reports the exit.
    await h.sessions[0]!.dispose();
    await until(() => trace.turns().length >= 1, "the cut turn's span ended");
    const cut = trace.turns()[0]!;
    // Exit code 0 before the turn boundary: the exit plan's crash, as the legacy host's close plans it.
    assert.equal(cut.attrs?.outcome, "process-crash");
    assert.equal(cut.status, "error");
    assert.equal(cut.attrs?.runtime_exit_before_turn_boundary, true);
    assert.equal(cut.attrs?.exitCode, 0);
    await h.host.stopAgent("agent-1", { wait: true });
    await h.host.stopAll();
    trace.assertEachEndedOnce();
    assert.equal(trace.turns().length, trace.startedCount(), "no turn span left open across the restart");
  } finally {
    await h.cleanup();
  }
});

test("the turn span keeps its events under the legacy host's cap: what does not fit is dropped and counted", async () => {
  const trace = recordingTracer();
  const h = await harness({
    turn: async (t) => {
      for (let index = 0; index < 12; index += 1) await t.tool("shell", `echo ${index}`, () => "ok");
      t.say("done");
    },
    deps: { turnSpanEventLimits: { budgetBytes: 600, maxEventBytes: 300 } },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => trace.turns().length === 1, "turn span ended");
    const [span] = trace.turns();
    assert.equal(span!.attrs?.outcome, "turn-completed");
    assert.equal(span!.attrs?.runtime_tool_calls_count, 12, "counts are kept whatever the span drops");
    const dropped = span!.attrs?.runtime_span_events_dropped_count as number;
    assert.ok(dropped > 0, "events were dropped");
    assert.ok((span!.attrs?.runtime_span_event_bytes_dropped as number) > 0);
    const kept = span!.events.reduce((sum, event) => sum + Buffer.byteLength(event.name) + Buffer.byteLength(JSON.stringify(event.attrs ?? {})), 0);
    assert.ok(kept <= 600, `kept events fit the budget (${kept} bytes)`);
    // The same cap as the legacy host's: once full the span takes no more, so it keeps the turn's first part.
    assert.equal(span!.events[0]?.name, "daemon.turn.started");
    assert.ok(!span!.events.some((event) => event.name === "runtime.turn.completed"), "the turn's last events are the ones dropped");
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

/** Root events of `session` pass through `edit` (return null to drop one; extra events go before it). */
function withEvents(session: Session, edit: (event: Event, emit: (event: Event) => void) => Event | null): Session {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "events") {
        return (observer: EventObserver, options?: EventsOptions) => target.events((event: Event) => {
          const kept = event.agentPath.length === 0 ? edit(event, observer) : event;
          if (kept) observer(kept);
        }, options);
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

test("a failed OAR turn ends its span runtime-error with OAR's failure class", async () => {
  const trace = recordingTracer();
  const h = await harness({ turn: () => { throw new Error("provider said no"); } });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => trace.turns().length === 1, "turn span ended");
    const [span] = trace.turns();
    assert.equal(span!.status, "error");
    assert.equal(span!.attrs?.outcome, "runtime-error");
    assert.equal(span!.attrs?.phase, "session_init");
    assert.equal(span!.attrs?.oar_failure, "unknown");
    assert.equal(typeof span!.attrs?.runtime_error_class, "string");
    // The turn's own cause, as on the legacy host: its fingerprint is the
    // failure's, and the failure's record joins the turn's trace.
    const failed = h.events.find((event) => event.name === "daemon.agent.oar.turn_failed");
    assert.match(String(span!.attrs?.runtime_error_fingerprint), /^[0-9a-f]{16}$/);
    assert.equal(failed?.attrs.runtime_error_fingerprint, span!.attrs?.runtime_error_fingerprint);
    assert.equal(failed?.parent?.traceId, span!.context.traceId, "turn_failed carries the turn's trace id");
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a sticky failure that ends the session while the turn's end is pending keeps the turn's runtime-error, ended once", async () => {
  const trace = recordingTracer();
  const h = await harness({
    turn: () => { throw new Error("prompt is too long"); },
    wrapSession: (session) => withFailure(session, "input_too_large"),
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    // The failure replaces the session (terminal_runtime_error release) in the same turn-end handling.
    await until(() => h.events.some((event) => event.name === "daemon.agent.session_replaced"), "session replaced");
    await until(() => trace.turns().length >= 1, "turn span ended");
    const first = trace.turns()[0]!;
    assert.equal(first.attrs?.outcome, "runtime-error");
    assert.equal(first.attrs?.oar_failure, "input_too_large", "the turn's own end, not the release's");
    assert.equal(first.attrs?.exit_reason, undefined);
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a prompt the runtime rejects ends the span its turn_started opened as runtime-start-failed", async () => {
  const trace = recordingTracer();
  let turns = 0;
  const h = await harness({
    turn: (t) => { t.say("ok"); },
    wrapSession: (session) => withEvents(session, (event, emit) => {
      if (event.kind === "turn_started") {
        turns += 1;
        // The second prompt is refused after its request was recorded (no turn runs for it).
        if (turns === 2) {
          emit(event);
          return { ...event, kind: "control_rejected", requestId: event.requestId, action: "prompt", code: "busy", reason: "a turn is running" } as Event;
        }
      }
      return event;
    }),
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => trace.turns().length === 1, "first turn span ended");
    await h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => trace.turns().some((span) => span.attrs?.outcome === "runtime-start-failed"), "rejected prompt's span ended");
    const rejected = trace.turns().find((span) => span.attrs?.outcome === "runtime-start-failed")!;
    assert.equal(rejected.status, "error");
    assert.equal(rejected.attrs?.reason, "stdin-idle-delivery");
    assert.equal(rejected.attrs?.rejection_code, "busy");
    // The runtime's reason as its class and fingerprint, never its text.
    assert.equal(typeof rejected.attrs?.refusal_fingerprint, "string");
    assert.ok(!Object.values(rejected.attrs ?? {}).includes("a turn is running"), "the reason's text is not on the span");
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a turn cut short with no exit is interrupted when the runtime starts its next turn, never folded into it", async () => {
  const trace = recordingTracer();
  let turnStarts = 0;
  const h = await harness({
    turn: async (t) => {
      if (t.input.includes("m-2")) t.say("my own turn");
      else await waitForAbort(t);
    },
    // The second turn reaches the host as a runtime-started turn (`turn_active`, no `turn_started`).
    wrapSession: (session) => withEvents(session, (event) => {
      if (event.kind === "turn_started") turnStarts += 1;
      return event.kind === "turn_started" && turnStarts === 2
        ? ({ kind: "turn_active", sessionId: event.sessionId, agentPath: event.agentPath, seq: event.seq, receivedAt: event.receivedAt } as Event)
        : event;
    }),
    deps: { turnExitWaitMs: 60_000 },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    await started(h, trace);
    // Aborted with no interrupt asked of the host and no exit after it: the span waits for an exit.
    await h.sessions[0]!.abort();
    await until(() => h.sessions[0]!.status().value.kind === "idle", "idle");
    assert.equal(trace.turns().length, 0, "the cut turn waits for its exit");
    await h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => trace.turns().length === 2, "both spans ended");
    const [cut, next] = trace.turns();
    assert.equal(cut!.attrs?.outcome, "turn-interrupted");
    assert.equal(cut!.attrs?.exit_wait_ended_by, "next_turn");
    assert.equal(cut!.attrs?.runtime_text_events_count, 0, "the next turn's text is not the cut turn's");
    assert.equal(next!.attrs?.reason, "runtime-progress");
    assert.equal(next!.attrs?.outcome, "turn-completed");
    assert.equal(next!.attrs?.runtime_text_events_count, 1);
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("a turn cut short whose exit never comes is interrupted after the bounded wait, not at the next prompt", async () => {
  const trace = recordingTracer();
  const h = await harness({ turn: async (t) => { await waitForAbort(t); }, deps: { turnExitWaitMs: 50 } });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    await started(h, trace);
    await h.sessions[0]!.abort();
    await until(() => trace.turns().length === 1, "the cut turn's span ended by the wait");
    const [cut] = trace.turns();
    assert.equal(cut!.status, "cancelled");
    assert.equal(cut!.attrs?.outcome, "turn-interrupted");
    assert.equal(cut!.attrs?.exit_wait_ended_by, "exit_wait_elapsed");
    assert.ok(cut!.durationMs < 2_000, `no idle time on the span (${cut!.durationMs} ms)`);
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

/**
 * Rewrites each root `usage` event in BOTH `rawEvents` frames and `events` so
 * they carry `totals` in order (just as real OAR `finishRequest` / `result` /
 * `agent_settled` emit `[turn_ended, usage]` in one frame record). Optionally
 * injects an earlier mid-turn `usage` event (e.g. a steered cold-start prompt
 * with `closes: false`) before the first turn's `turn_ended`.
 */
function withFrameUsage(session: Session, totals: Tokens[], options?: { coldSegmentUsage?: Tokens }): Session {
  const bySeq = new Map<number, Tokens>();
  let nextTurn = 0;
  let injectedPre = false;
  const tokensForSeq = (seq: number): Tokens | undefined => {
    const existing = bySeq.get(seq);
    if (existing) return existing;
    if (nextTurn >= totals.length) return undefined;
    const assigned = totals[nextTurn]!;
    nextTurn += 1;
    bySeq.set(seq, assigned);
    return assigned;
  };
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "rawEvents") {
        return (observer: RawEventObserver, cursor?: Cursor) => target.rawEvents((record: RawEvent) => {
          if (record.kind === "frame" && record.agentPath.length === 0 && record.body.events.some((event) => event.kind === "usage")) {
            const assigned = tokensForSeq(record.seq);
            if (assigned) {
              observer({
                ...record,
                body: {
                  ...record.body,
                  events: record.body.events.map((event) => (event.kind === "usage" ? { ...event, usage: { ...event.usage, tokens: assigned } } : event)),
                },
              });
              return;
            }
          }
          observer(record);
        }, cursor);
      }
      if (property === "events") {
        return (observer: EventObserver, eventsOptions?: EventsOptions) => target.events((event: Event) => {
          if (event.agentPath.length === 0 && event.kind === "usage") {
            // The first turn's cold-start segment, reported before its closing total (both before turn_ended from OAR 0.128).
            if (options?.coldSegmentUsage && !injectedPre) {
              injectedPre = true;
              observer({ ...event, seq: event.seq - 1, usage: { tokens: options.coldSegmentUsage } });
            }
            const assigned = tokensForSeq(event.seq);
            if (assigned) {
              observer({ ...event, usage: { ...event.usage, tokens: assigned } });
              return;
            }
          }
          observer(event);
        }, eventsOptions);
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function turnSummaryEntries(h: Harness) {
  const entries = h.framesOf("agent:activity").flatMap((frame) => frame.entries ?? []);
  return entries.filter((entry): entry is Extract<(typeof entries)[number], { kind: "turn_summary" }> => entry.kind === "turn_summary");
}

test("ActivityTurnSummary includes the closing frame's usage without double-counting (#proj-runtime:#86)", async () => {
  const trace = recordingTracer();
  const h = await harness({
    turn: async (t) => {
      await t.tool("shell", "echo hi", () => "hi");
      t.say("done");
    },
    wrapSession: (session) => withFrameUsage(session, [
      { input: 1_200, output: 300, cacheRead: 200 },
      { input: 2_000, output: 500, cacheRead: 300 },
    ]),
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request({ wakeMessage: message("m-1") }));
    await until(() => trace.turns().length === 1 && turnSummaryEntries(h).length === 1, "first turn summary and span");
    const firstSummary = turnSummaryEntries(h)[0]!.summary;
    assert.equal(firstSummary.tokens?.input, 1_000);
    assert.equal(firstSummary.tokens?.output, 300);
    assert.equal(firstSummary.tokens?.cacheRead, 200);
    assert.equal(trace.turns()[0]!.attrs?.input_tokens, 1_000);
    assert.equal(trace.turns()[0]!.attrs?.output_tokens, 300);
    assert.equal(trace.turns()[0]!.attrs?.cache_read_tokens, 200);

    await h.host.deliverMessage("agent-1", message("m-2"), { deliveryId: "d-2" });
    await until(() => trace.turns().length === 2 && turnSummaryEntries(h).length === 2, "second turn summary and span");
    const secondSummary = turnSummaryEntries(h)[1]!.summary;
    assert.equal(secondSummary.tokens?.input, 700);
    assert.equal(secondSummary.tokens?.output, 200);
    assert.equal(secondSummary.tokens?.cacheRead, 100);
    assert.equal(trace.turns()[1]!.attrs?.input_tokens, 700);
    assert.equal(trace.turns()[1]!.attrs?.output_tokens, 200);
    assert.equal(trace.turns()[1]!.attrs?.cache_read_tokens, 100);
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("steered multi-prompt turn summary includes the final warm usage, not only the cold-start segment (#proj-runtime:#86)", async () => {
  const h = await harness({
    turn: async (t) => {
      await t.tool("shell", "echo step", () => "ok");
      t.say("done");
    },
    // Cold-start first segment (0 cacheRead), then the closing frame carrying
    // cumulative warm totals (19k cacheRead out of 21k total input); from OAR
    // 0.128 (#1101) both come before turn_ended.
    // Second turn verifies turnOpen resets counters cleanly between turns when no tracer is attached.
    wrapSession: (session) => withFrameUsage(
      session,
      [
        { input: 21_000, output: 500, cacheRead: 19_000 },
        { input: 26_000, output: 700, cacheRead: 23_500 },
      ],
      { coldSegmentUsage: { input: 1_000, output: 100, cacheRead: 0 } },
    ),
  });
  try {
    // Also verifies ActivityTurnSummary keeps per-turn tokens when no OTel tracer is attached.
    await h.host.start(request({ wakeMessage: message("m-1") }));
    await until(() => turnSummaryEntries(h).length === 1, "first turn summary published without tracer");
    const first = turnSummaryEntries(h)[0]!.summary;
    assert.equal(first.tokens?.input, 2_000);
    assert.equal(first.tokens?.output, 500);
    assert.equal(first.tokens?.cacheRead, 19_000);

    await h.host.deliverMessage("agent-1", message("m-2"), { deliveryId: "d-2" });
    await until(() => turnSummaryEntries(h).length === 2, "second turn summary published without tracer");
    const second = turnSummaryEntries(h)[1]!.summary;
    assert.equal(second.tokens?.input, 500);
    assert.equal(second.tokens?.output, 200);
    assert.equal(second.tokens?.cacheRead, 4_500);
  } finally {
    await h.cleanup();
  }
});

test("ActivityTurnSummary carries the runtime's context reading (usage.context) and its window, for agent usage", async () => {
  const h = await harness({
    turn: async (t) => {
      await t.tool("shell", "echo hi", () => "hi");
      t.say("done");
    },
  });
  try {
    // The scripted runtime reads its context as all input and output so far, in a 200,000-token window.
    await h.host.start(request({ wakeMessage: message("m-1") }));
    await until(() => turnSummaryEntries(h).length === 1, "first turn summary");
    const first = turnSummaryEntries(h)[0]!.summary.tokens;
    assert.equal(first?.contextUsed, (first?.input ?? 0) + (first?.output ?? 0));
    assert.equal(first?.contextWindow, 200_000);

    await h.host.deliverMessage("agent-1", message("m-2"), { deliveryId: "d-2" });
    await until(() => turnSummaryEntries(h).length === 2, "second turn summary");
    const second = turnSummaryEntries(h)[1]!.summary.tokens;
    assert.ok((second?.contextUsed ?? 0) > (first?.contextUsed ?? 0), "the second turn reads the grown context");
    assert.equal(second?.contextWindow, 200_000);
  } finally {
    await h.cleanup();
  }
});

test("trailingTurnUsageFromRecord extracts only root usage.tokens after turn_ended and before any next turn start", () => {
  const base = { kind: "frame" as const, seq: 10, sessionId: "s-1", agentPath: [] as string[], receivedAt: 1 };
  const tokens = { input: 500, output: 50, cacheRead: 400 };
  assert.deepEqual(
    trailingTurnUsageFromRecord({ ...base, body: { type: "p", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }, { kind: "usage", usage: { tokens } }] } } as unknown as RawEvent, "s-1"),
    tokens,
  );
  // Already ordered before turn_ended: nothing trailing to fold.
  assert.equal(
    trailingTurnUsageFromRecord({ ...base, body: { type: "p", native: {}, events: [{ kind: "usage", usage: { tokens } }, { kind: "turn_ended", outcome: { kind: "completed" } }] } } as unknown as RawEvent, "s-1"),
    null,
  );
  // Usage after a new turn_active in the same frame belongs to the next turn, not the ended one.
  assert.equal(
    trailingTurnUsageFromRecord({ ...base, body: { type: "p", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }, { kind: "turn_active" }, { kind: "usage", usage: { tokens } }] } } as unknown as RawEvent, "s-1"),
    null,
  );
  // Context-only usage (no tokens) and sub-agent records are ignored.
  assert.equal(
    trailingTurnUsageFromRecord({ ...base, body: { type: "p", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }, { kind: "usage", usage: { context: { tokens: 100, contextWindow: 1000, percent: 10 } } }] } } as unknown as RawEvent, "s-1"),
    null,
  );
  assert.equal(
    trailingTurnUsageFromRecord({ ...base, agentPath: ["sub-1"], body: { type: "p", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }, { kind: "usage", usage: { tokens } }] } } as unknown as RawEvent, "s-1"),
    null,
  );
});

test("#oar-raft:#57: OAR turn span drains and clears passive_render_counts (including send_attachment) only when passive AX is on", async () => {
  for (const passiveAx of [true, false]) {
    const trace = recordingTracer();
    let dbPath = "";
    let publishedContextId: string | null = null;
    let turnNumber = 0;
    const h = await harness({
      turn: (turn) => {
        turnNumber += 1;
        if (turnNumber === 1) {
          // Simulate CLI writing send_attachment counts during turn 1 only.
          const cli = new DatabaseSync(dbPath);
          cli.prepare(PASSIVE_RENDER_COUNTS_UPSERT).run(publishedContextId ?? "ctx-none", "send_attachment", 600, 620);
          cli.prepare(PASSIVE_RENDER_COUNTS_UPSERT).run(publishedContextId ?? "ctx-none", "send_attachment", 400, 410);
          cli.close();
        }
        turn.say("done");
      },
      deps: {
        prepareLaunch: async (ctx) => {
          const dir = spawnCliTransportDir(ctx);
          await mkdir(dir, { recursive: true });
          publishSpawnContextGeneration(dir, { runtime: ctx.config.runtime ?? "grok", passiveAx: configPassiveAx(ctx.config), plan: ctx.contextGeneration });
          publishedContextId = readContextGeneration(dir)?.contextId ?? null;
          return {
            runtimeId: "grok",
            installation: { kind: "available", via: "bundled" },
            options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
            busyDelivery: "after_turn",
          };
        },
      },
    });
    h.host.setTracer(trace.tracer);
    try {
      dbPath = senderLedgerPath(h.dataDir, "agent-1")!;
      await mkdir(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.exec("INSERT INTO meta (key, value) VALUES ('version', '1')");
      db.exec(PASSIVE_RENDER_COUNTS_DDL);
      db.close();

      await h.host.start(request({ config: makeConfig({ runtime: "grok", passiveAx }), wakeMessage: message("m-passive") }));
      await until(() => trace.turns().length === 1, "turn span ended");
      const attrs = trace.turns()[0]!.attrs ?? {};
      const check = new DatabaseSync(dbPath);
      const left = Number((check.prepare("SELECT COUNT(*) AS n FROM passive_render_counts").get() as { n: number }).n);
      check.close();
      if (!passiveAx) {
        assert.equal(Object.keys(attrs).some((key) => key.startsWith("passive_render_")), false, "passive AX off: no attributes");
        assert.equal(left, 1, "passive AX off: ledger untouched");
      } else {
        assert.equal(attrs.passive_render_outcome, "taken");
        assert.equal(attrs.passive_render_carried_over, false);
        assert.equal(attrs.model_context_id, publishedContextId);
        assert.equal(attrs.passive_render_count, 2);
        assert.equal(attrs.passive_render_char_count, 1_000);
        assert.equal(attrs.passive_render_byte_count, 1_030);
        assert.equal(attrs.passive_render_send_attachment_render_count, 2);
        assert.equal(attrs.passive_render_send_attachment_byte_count, 1_030);
        assert.equal(left, 0, "passive AX on: ledger cleared after turn");

        // Second turn with no new CLI renders reports outcome "empty".
        await h.host.deliverMessage("agent-1", message("m-passive-2"), { deliveryId: "d-passive-2" });
        await until(() => trace.turns().length === 2, "second turn span ended");
        const secondAttrs = trace.turns()[1]!.attrs ?? {};
        assert.equal(secondAttrs.passive_render_outcome, "empty");
        assert.equal(secondAttrs.passive_render_count, 0);
        assert.equal(secondAttrs.passive_render_send_attachment_render_count, 0);
      }
    } finally {
      await h.cleanup();
    }
  }
});

test("#oar-raft:#57: OAR mid-turn compaction rotates model_context_id and splits pre-compaction counts into other_context", async () => {
  const trace = recordingTracer();
  let dbPath = "";
  let transportDir = "";
  let initialContextId: string | null = null;
  const taps: EventObserver[] = [];
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  const h = await harness({
    wrapSession: (session) => Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
      events: (observer: EventObserver, options?: EventsOptions) => {
        taps.push(observer);
        return session.events(observer, options);
      },
    }),
    turn: async (turn) => {
      const cli = new DatabaseSync(dbPath);
      cli.prepare(PASSIVE_RENDER_COUNTS_UPSERT).run(initialContextId ?? "ctx-initial", "send_attachment", 500, 520);
      cli.close();
      await turnGate;
      turn.say("done");
    },
    deps: {
      prepareLaunch: async (ctx) => {
        transportDir = spawnCliTransportDir(ctx);
        await mkdir(transportDir, { recursive: true });
        publishSpawnContextGeneration(transportDir, { runtime: "grok", passiveAx: true, plan: ctx.contextGeneration });
        initialContextId = readContextGeneration(transportDir)?.contextId ?? null;
        return {
          runtimeId: "grok",
          installation: { kind: "available", via: "bundled" },
          options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
          busyDelivery: "after_turn",
        };
      },
    },
  });
  h.host.setTracer(trace.tracer);
  try {
    dbPath = senderLedgerPath(h.dataDir, "agent-1")!;
    await mkdir(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("INSERT INTO meta (key, value) VALUES ('version', '1')");
    db.exec(PASSIVE_RENDER_COUNTS_DDL);
    db.close();

    await h.host.start(request({ config: makeConfig({ runtime: "grok", passiveAx: true }), wakeMessage: message("m-compact") }));
    await until(() => taps.length > 0 && h.sessions.length > 0, "event observer attached");
    const session = h.sessions[0]!;
    for (const tap of taps) {
      tap({
        kind: "compaction_started",
        sessionId: session.id,
        agentPath: [],
        seq: 99,
        receivedAt: Date.now(),
        trigger: "auto",
      } as Event);
    }
    releaseTurn();
    await until(() => trace.turns().length === 1, "turn span ended");
    const rotatedContextId = readContextGeneration(transportDir)?.contextId ?? null;
    assert.ok(rotatedContextId && rotatedContextId !== initialContextId, "compaction rotated published contextId");
    const attrs = trace.turns()[0]!.attrs ?? {};
    assert.equal(attrs.passive_render_outcome, "taken");
    assert.equal(attrs.model_context_id, rotatedContextId);
    assert.equal(attrs.passive_render_count, 0);
    assert.equal(attrs.passive_render_other_context_render_count, 1);
    assert.equal(attrs.passive_render_other_context_char_count, 500);
    assert.equal(attrs.passive_render_other_context_byte_count, 520);
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#63: outside-turn output while OAR is idle does not open a phantom runtime-progress turn span, and advances session token baseline", async () => {
  const trace = recordingTracer();
  const taps: EventObserver[] = [];
  let seq = 10_000;
  const h = await harness({
    turn: (t) => { t.say("ok"); },
    wrapSession: (session) => {
      const withUsage = withFrameUsage(session, [
        { input: 100, output: 20, cacheRead: 10 },
        { input: 350, output: 70, cacheRead: 40 },
      ]);
      return new Proxy(withUsage, {
        get: (target, prop, receiver) => prop === "events"
          ? (observer: EventObserver, options?: EventsOptions) => {
            taps.push(observer);
            return target.events(observer, options);
          }
          : Reflect.get(target, prop, receiver),
      });
    },
    deps: {
      prepareLaunch: async (ctx) => ({
        runtimeId: "antigravity",
        installation: { kind: "available", via: "executable", command: "/bin/agy", version: "1.5.14" },
        options: { cwd: ctx.workingDirectory, appendSystemPrompt: ctx.standingPrompt },
        busyDelivery: "now",
      }),
    },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request({ config: makeConfig({ runtime: "antigravity" }) }));
    await until(() => trace.turns().length === 1 && h.sessions[0]?.status().value.kind === "idle", "first turn ended and session idle");
    assert.equal(trace.turns()[0]!.attrs?.runtime_cli_version, "1.5.14");

    const session = h.sessions[0]!;
    const emit = (body: Record<string, unknown>) => {
      for (const tap of taps) {
        tap({ ...body, sessionId: session.id, agentPath: [], seq: seq++, receivedAt: Date.now() } as unknown as Event);
      }
    };
    // Simulate Antigravity self-waking after a background run_command finishes:
    // model work + usage arrive with no turn_started/turn_active while OAR status stays idle.
    emit({ kind: "reasoning", content: { kind: "text", text: "background command finished" } });
    emit({ kind: "tool_call_started", callId: "bg-1", tool: "Bash", input: { command: "echo hi" } });
    emit({ kind: "tool_call_ended", callId: "bg-1", result: "ok" });
    emit({ kind: "text_delta", text: "still outside turn" });
    emit({ kind: "usage", usage: { tokens: { input: 250, output: 50, cacheRead: 30 } } });
    assert.equal(trace.startedCount(), 1, "outside-turn output started no span");

    await h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => trace.turns().length === 2, "second prompted turn ended");
    assert.equal(trace.turns().some((span) => span.attrs?.reason === "runtime-progress"), false, "no phantom runtime-progress span opened");
    const second = trace.turns()[1]!;
    assert.equal(second.attrs?.reason, "stdin-idle-delivery");
    assert.equal(second.attrs?.outcome, "turn-completed");
    assert.equal(second.attrs?.runtime_cli_version, "1.5.14");
    // Outside-turn usage advanced sessionTokens to {input:220, output:50, cacheRead:30},
    // so turn 2 (cumulative {input:310, output:70, cacheRead:40}) records only its own delta.
    assert.equal(second.attrs?.input_tokens, 90);
    assert.equal(second.attrs?.output_tokens, 20);
    assert.equal(second.attrs?.cache_read_tokens, 10);
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#63: a native turn opened with turn_active still opens and closes a runtime-progress span even if OAR status is idle", async () => {
  const trace = recordingTracer();
  const taps: EventObserver[] = [];
  let seq = 20_000;
  const h = await harness({
    turn: (t) => { t.say("ok"); },
    wrapSession: (session) => new Proxy(session, {
      get: (target, prop, receiver) => prop === "events"
        ? (observer: EventObserver, options?: EventsOptions) => {
          taps.push(observer);
          return target.events(observer, options);
        }
        : Reflect.get(target, prop, receiver),
    }),
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => trace.turns().length === 1 && h.sessions[0]?.status().value.kind === "idle", "first turn ended");
    const session = h.sessions[0]!;
    const emit = (body: Record<string, unknown>) => {
      for (const tap of taps) {
        tap({ ...body, sessionId: session.id, agentPath: [], seq: seq++, receivedAt: Date.now() } as unknown as Event);
      }
    };
    emit({ kind: "turn_active" });
    emit({ kind: "tool_call_started", callId: "native-1", tool: "Bash", input: { command: "ls" } });
    emit({ kind: "tool_call_ended", callId: "native-1", result: "ok" });
    emit({ kind: "text_delta", text: "native reply" });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });

    await until(() => trace.turns().length === 2, "native turn span ended");
    const native = trace.turns()[1]!;
    assert.equal(native.attrs?.reason, "runtime-progress");
    assert.equal(native.attrs?.outcome, "turn-completed");
    assert.equal(native.attrs?.runtime_tool_calls_count, 1);
    assert.equal(native.attrs?.runtime_text_events_count, 1);
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#63: outside-turn output while a cut turn awaits exit neither opens a phantom span nor leaks events or usage into the cut turn", async () => {
  const trace = recordingTracer();
  const taps: EventObserver[] = [];
  let seq = 30_000;
  const h = await harness({
    turn: async (t) => {
      if (t.input.includes("m-2")) t.say("fresh turn");
      else await waitForAbort(t);
    },
    wrapSession: (session) => {
      const withUsage = withFrameUsage(session, [
        { input: 100, output: 10, cacheRead: 0 },
        { input: 300, output: 60, cacheRead: 20 },
      ]);
      return new Proxy(withUsage, {
        get: (target, prop, receiver) => prop === "events"
          ? (observer: EventObserver, options?: EventsOptions) => {
            taps.push(observer);
            return target.events(observer, options);
          }
          : Reflect.get(target, prop, receiver),
      });
    },
    deps: { turnExitWaitMs: 60 },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request());
    await until(() => h.sessions[0]?.status().value.kind === "running", "turn running");
    await started(h, trace);
    await h.sessions[0]!.abort();
    await until(() => h.sessions[0]!.status().value.kind === "idle", "idle");
    assert.equal(trace.turns().length, 0, "cut turn still awaiting exit");

    const session = h.sessions[0]!;
    for (const body of [
      { kind: "text_delta", text: "outside-turn noise" },
      { kind: "tool_call_started", callId: "bg-cut", tool: "Bash", input: {} },
      { kind: "usage", usage: { tokens: { input: 200, output: 40, cacheRead: 10 } } },
    ]) {
      for (const tap of taps) {
        tap({ ...body, sessionId: session.id, agentPath: [], seq: seq++, receivedAt: Date.now() } as unknown as Event);
      }
    }
    assert.equal(trace.startedCount(), 1, "outside-turn output during awaitingExit started no span");

    await until(() => trace.turns().length === 1, "cut turn ended by exit wait");
    assert.equal(trace.turns().length, 1);
    const [cut] = trace.turns();
    assert.equal(cut!.attrs?.outcome, "turn-interrupted");
    assert.equal(cut!.attrs?.exit_wait_ended_by, "exit_wait_elapsed");
    assert.equal(cut!.attrs?.runtime_text_events_count, 0);
    assert.equal(cut!.attrs?.runtime_tool_calls_count, 0);
    // Cut turn keeps only its own closing-frame usage ({100, 10}), not the
    // outside-turn usage ({200, 40, cacheRead:10}) emitted during awaitingExit.
    assert.equal(cut!.attrs?.input_tokens, 100);
    assert.equal(cut!.attrs?.output_tokens, 10);
    assert.equal(cut!.attrs?.cache_read_tokens, 0);

    // Outside-turn usage during awaitingExit still updated sessionTokens baseline
    // ({input:190, output:40, cacheRead:10}), so the next turn records only its delta.
    await h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => trace.turns().length === 2, "post-cut turn ended");
    const afterCut = trace.turns()[1]!;
    assert.equal(afterCut.attrs?.reason, "stdin-idle-delivery");
    assert.equal(afterCut.attrs?.input_tokens, 90);
    assert.equal(afterCut.attrs?.output_tokens, 20);
    assert.equal(afterCut.attrs?.cache_read_tokens, 10);
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#63: outside-turn output arriving while an idle delivery is awaiting prompt neither opens a phantom span nor steals the prompted turn's reason", async () => {
  const trace = recordingTracer();
  const taps: EventObserver[] = [];
  let seq = 40_000;
  let releaseDeliver!: () => void;
  let deliverEntered!: () => void;
  const deliverEnteredP = new Promise<void>((resolve) => { deliverEntered = resolve; });
  const deliverGate = new Promise<void>((resolve) => { releaseDeliver = resolve; });
  const h = await harness({
    turn: (t) => { t.say("ok"); },
    wrapSession: (session) => new Proxy(session, {
      get: (target, prop, receiver) => {
        if (prop === "events") {
          return (observer: EventObserver, options?: EventsOptions) => {
            taps.push(observer);
            return target.events(observer, options);
          };
        }
        if (prop === "deliver") {
          return async (...args: Parameters<Session["deliver"]>) => {
            if (typeof args[0] === "string" && args[0].includes("m-race")) {
              deliverEntered();
              await deliverGate;
            }
            return target.deliver(...args);
          };
        }
        if (prop === "prompt") {
          return async (...args: Parameters<Session["prompt"]>) => {
            if (typeof args[0] === "string" && args[0].includes("m-race")) {
              deliverEntered();
              await deliverGate;
            }
            return target.prompt(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
    deps: {
      prepareLaunch: async (ctx) => ({
        runtimeId: "antigravity",
        installation: { kind: "available", via: "executable", command: "/bin/agy", version: "1.5.14" },
        options: { cwd: ctx.workingDirectory, appendSystemPrompt: ctx.standingPrompt },
        busyDelivery: "now",
      }),
    },
  });
  h.host.setTracer(trace.tracer);
  try {
    await h.host.start(request({ config: makeConfig({ runtime: "antigravity" }) }));
    await until(() => trace.turns().length === 1 && h.sessions[0]?.status().value.kind === "idle", "first turn ended");

    const deliverPromise = h.host.deliverMessage("agent-1", message("m-race"));
    await deliverEnteredP;

    // While handOff has already set agent.nextTurn and is awaiting session.deliver,
    // outside-turn output arrives from a background command on Antigravity.
    const session = h.sessions[0]!;
    for (const body of [
      { kind: "tool_call_started", callId: "bg-race", tool: "Bash", input: { command: "echo bg" } },
      { kind: "text_delta", text: "outside-turn during deliver" },
    ]) {
      for (const tap of taps) {
        tap({ ...body, sessionId: session.id, agentPath: [], seq: seq++, receivedAt: Date.now() } as unknown as Event);
      }
    }
    assert.equal(trace.startedCount(), 1, "outside-turn output during in-flight deliver started no phantom span");

    releaseDeliver();
    await deliverPromise;
    await until(() => trace.turns().length === 2, "prompted turn ended");
    const second = trace.turns()[1]!;
    assert.equal(second.attrs?.reason, "stdin-idle-delivery");
    assert.equal(second.attrs?.outcome, "turn-completed");
    assert.equal(trace.turns().some((span) => span.attrs?.reason === "runtime-progress"), false);
    await h.host.stopAll();
    trace.assertEachEndedOnce();
  } finally {
    await h.cleanup();
  }
});
