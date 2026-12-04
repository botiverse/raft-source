// #wg-rbac:#113 (staging, 331 threads: the online start ran out of its 5 s
// budget and answered "busy, try again"): an online start's abort is answered
// by its cause, and says where its budget went. A size abort (the budget spent
// between steps, a statement over the time left) is channel_conversion_too_large,
// which a retry doesn't change; a lock wait given up or a deadlock stays
// channel_conversion_online_start_busy. Every budget step is traced with its
// time, and the abort's trace carries the step it stopped in.
import { test } from "vitest";
import assert from "node:assert/strict";
import type { DatabaseExecutor } from "../db/index";
import type { ActiveSpan } from "@botiverse/raft-shared";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { ChannelConversionError } from "./channelConversionPhaseContext";
import { onlineMoveAbortContext, OnlineMoveStartBudget, OnlineMoveStartBudgetExceededError } from "./channelConversionPreparation";
import { onlineMoveStartBusyError } from "./channelConversionService";

function captureTraceEvents() {
  const events: { name: string; attrs?: Record<string, unknown> }[] = [];
  const span = {
    context: { traceId: "start-abort-trace", spanId: "start-abort-span" },
    addEvent(name: string, attrs?: Record<string, unknown>) {
      events.push({ name, attrs });
    },
    end() {},
  } as unknown as ActiveSpan;
  return { events, span };
}

/** set_config only: the budget's own statements. */
const tx = { execute: async () => ({ rows: [] }) } as unknown as DatabaseExecutor;
const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

test("every budget step is traced with its time; an error is tagged with the innermost step it left", async () => {
  const { events, span } = captureTraceEvents();
  const budget = new OnlineMoveStartBudget(tx, 5_000, 5_000, 2_000);
  const failure = pgError("57014");
  await runWithTraceSpan(span, async () => {
    await budget.step("prepare", async () => undefined);
    await assert.rejects(budget.step("outer", () => budget.step("threads", async () => { throw failure; })));
  });
  assert.deepEqual(events.map((event) => [event.name, event.attrs?.step]), [
    ["server.channel_conversion.online_move.step", "prepare"],
    ["server.channel_conversion.online_move.step", "threads"],
    ["server.channel_conversion.online_move.step", "outer"],
  ]);
  assert.ok(events.every((event) => typeof event.attrs?.ms === "number"));
  assert.equal(onlineMoveAbortContext(failure)?.step, "threads", "the innermost step wins");
  assert.deepEqual(Object.keys(failure), ["code"], "the tag is not an own enumerable field (logs and JSON unchanged)");
});

test("a budget spent before a step is tagged with that step", async () => {
  const budget = new OnlineMoveStartBudget(tx, 0, 5_000, 2_000);
  const error = await budget.step("task_conversations", async () => undefined).then(() => null, (caught: unknown) => caught);
  assert.ok(error instanceof OnlineMoveStartBudgetExceededError);
  assert.equal(onlineMoveAbortContext(error)?.step, "task_conversations");
});

for (const abort of [
  { label: "the budget spent between steps", error: () => new OnlineMoveStartBudgetExceededError("threads"), code: "channel_conversion_too_large", cause: "size" },
  { label: "a statement over the time left (57014)", error: () => pgError("57014"), code: "channel_conversion_too_large", cause: "size" },
  { label: "a lock wait given up (55P03)", error: () => pgError("55P03"), code: "channel_conversion_online_start_busy", cause: "lock" },
  { label: "a deadlock (40P01), wrapped", error: () => Object.assign(new Error("tx failed"), { cause: pgError("40P01") }), code: "channel_conversion_online_start_busy", cause: "lock" },
] as const) {
  test(`an online start aborted by ${abort.label}: 409 ${abort.code}, traced with its cause, step and time`, async () => {
    const { events, span } = captureTraceEvents();
    const budget = new OnlineMoveStartBudget(tx, 5_000, 5_000, 2_000);
    const mapped = await runWithTraceSpan(span, async () => {
      const raised = await budget.step("threads", async () => { throw abort.error(); }).then(() => null, (caught: unknown) => caught);
      return onlineMoveStartBusyError(raised, "channel-1");
    });
    assert.ok(mapped instanceof ChannelConversionError);
    assert.equal(mapped.code, abort.code);
    const aborted = events.find((event) => event.name === "server.channel_conversion.online_move.start_aborted");
    assert.ok(aborted, "start_aborted traced");
    assert.equal(aborted.attrs?.cause, abort.cause);
    assert.equal(aborted.attrs?.step, "threads");
    assert.equal(typeof aborted.attrs?.elapsed_ms, "number");
    // Mapped once: mapping it again (an outer caller) returns it as it is.
    assert.equal(onlineMoveStartBusyError(mapped, "channel-1"), mapped);
  });
}

test("an error that is no start abort passes through unmapped", () => {
  const other = new Error("something else");
  assert.equal(onlineMoveStartBusyError(other, "channel-1"), other);
});
