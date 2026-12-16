// A task write held for unseen messages, as a continuation (the continuation
// pilot: the Server's `continuations_pilot_v0` flag and a Claude runtime, the
// same gate as `raft message send` and `raft message forward`): instead of
// printing the hold and failing with TASK_WRITE_HELD ("rerun it"), `raft task
// create`, `claim`, `assign`, `unassign`, `unclaim`, `update` and `amend` ask
// the agent and keep the write in the continuation.
//
//   step("write")    the attempt already made (today's request, which came
//                    back held), journaled as it is; nothing is sent again. A
//                    held write applied nothing, so it is read-only.
//   ask("fresh#1")   held: don't do it (a) or do it as given (c). The question
//                    opens with what was held ("Not assigned yet: …") and
//                    shows a held send's preview for the conversation the
//                    write lands in (heldTaskWriteContinuationAsk, over
//                    heldSendContinuationAsk).
//   step("write#2")  "as given": the identical request again. The Server stays
//                    the gate: it lets the write through because its hold
//                    marked the shown messages seen. Held again: ask again
//                    (`fresh#2`), and so on.
//
// A step journals the response as it came back, and the command ends by
// rendering it as the command does today: its usual output, or its usual
// failure (someone else claimed the task meanwhile: CLAIM_CONFLICT, not
// anything that looks like a hold), the same again when the same answer is
// given again. A multi-title create is one request, so one question and one
// journaled step. `raft task create` sends its own idempotency key on every
// attempt (kept in the args), so a step taken over and run again, or a retried
// answer, creates the tasks once; the Server answers a repeat with the first
// response, the same task refs.
//
// Reviewer isolation (the hold shows no messages) keeps today's hold: asking
// "as is" would only be held again.
//
// `raft task create` and `claim` carry guidance: the first run in a context
// prints it (ax/commandGuidance.ts) and, in the pilot, asks first, before
// anything is sent, instead of asking for the command again:
//
//   ask("guidance")  don't run it (a) or run it as it is (c).
//   step("write")    "run it": the request, sent now (it may write). Held:
//                    `fresh#1` as above, the second question of the chain.

import type { AgentApiHeldFreshnessResponse, AgentGatedTaskWriteAction } from "@botiverse/raft-shared";
import { agentWriteLandingTarget, renderAgentHoldPreview } from "@botiverse/raft-shared/src/agentCliSurface";
import { shellWordOrSame } from "../../core/commandLine";
import { commandGuidanceContinuationAsk, heldTaskWriteContinuationAsk, heldTaskWriteNotDoneText, type HeldTaskWriteObject, type HeldTaskWriteVerb } from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand, type JsonValue } from "@botiverse/raft-shared/src/continuations/index";

import { countRendered } from "../../ax/renderCounts";
import type { ApiResponse } from "../../client";
import type { CommandContext } from "../../core/context";
import { adoptCliReplyText } from "../../core/renderer";
import { defineCliContinuationCommand, runContinuable, type CliContinuationCommand, type ContinuationInvocation } from "../continuation/_runtime";
import { isFreshnessHeldResponse } from "../freshness/_format";
import { shellQuoteArg } from "../message/_card";
import { continuationsPilotOn, continuationsSupportedRuntime } from "../message/send";

type AgentContext = ReturnType<CommandContext["loadAgentContext"]>;

/** A task write's request body, as the command built it (JSON: kept with the continuation). */
export type TaskWriteBody = { channel: string; freshnessContextMode?: string };

/** A task write's response, as the API client gave it (JSON: journaled). */
export type TaskWriteResponse<Data = unknown> = ApiResponse<Data>;

/** One task write command, as the continuation runs it. */
export interface TaskWriteCommand<Body extends TaskWriteBody = TaskWriteBody, Data = unknown> {
  /** The command's name in continuation records (`task claim`). */
  readonly name: string;
  readonly action: AgentGatedTaskWriteAction;
  /** What the question offers not to do, or to do as given: "Don't claim task #7" / "Claim it as given". */
  readonly verb: HeldTaskWriteVerb;
  /** The request, once. */
  send(ctx: CommandContext, agentContext: AgentContext, body: Body): Promise<TaskWriteResponse<Data>>;
  /**
   * What the command does with a response today: its usual output, or its
   * usual failure (thrown); a held response prints the hold and throws
   * TASK_WRITE_HELD (exitIfHeldTaskWrite).
   */
  finish(ctx: CommandContext, agentId: string, body: Body, res: TaskWriteResponse<Data>): void;
  /** The command again, runnable as printed. */
  rerun(body: Body): string;
  /** A read-only command that shows whether it took effect. */
  check(body: Body | undefined): string;
}

/** A task write command, its response type inferred from `send`. */
export function defineTaskWrite<Body extends TaskWriteBody, Data>(command: TaskWriteCommand<Body, Data>): TaskWriteCommand<Body, Data> {
  return command;
}

/** `guidance`: the command's guidance was printed first, so it asks whether to run before the first request. */
type TaskWriteArgs = { body: JsonValue; guidance?: true };

/** A step's result, journaled: the question's preview when held, else the response. */
type TaskWriteStepResult =
  | { held: true; cardOnlyLead: string | null; preview: string; contextFirstTouch?: boolean }
  | { held: false; response: JsonValue };

/** `done`: the response the write ended with, and the request it answers (what today's output is rendered from). */
type TaskWriteOutcome = { status: "not_applied" } | { status: "not_run" } | { status: "done"; body: JsonValue; response: JsonValue };

/** Where a held task write's question looks: the conversation it lands in, else the board (as the hold's text). */
function heldWriteTarget(action: AgentGatedTaskWriteAction, body: TaskWriteBody): string {
  return agentWriteLandingTarget(action, body as unknown as Record<string, unknown>) ?? body.channel;
}

/** What the question's options name: the task by its number (several for a claim of several), or nothing ("it") when the request names none. */
function heldWriteObject(body: TaskWriteBody): HeldTaskWriteObject | undefined {
  const { task_number: one, task_numbers: many, message_ids: messages } = body as { task_number?: unknown; task_numbers?: unknown; message_ids?: unknown };
  if (typeof one === "number") return { name: `task #${one}` };
  if (Array.isArray(messages) && messages.length > 0) return undefined;
  const numbers = Array.isArray(many) ? many.filter((n): n is number => typeof n === "number") : [];
  if (numbers.length === 1) return { name: `task #${numbers[0]}` };
  if (numbers.length > 1) return { name: `tasks ${numbers.slice(0, -1).map((n) => `#${n}`).join(", ")} and #${numbers[numbers.length - 1]}`, several: true };
  return undefined;
}

function heldStep(action: AgentGatedTaskWriteAction, body: TaskWriteBody, hold: AgentApiHeldFreshnessResponse): Extract<TaskWriteStepResult, { held: true }> {
  const { cardOnlyLead, preview, contextFirstTouch } = renderAgentHoldPreview(heldWriteTarget(action, body), hold);
  return { held: true, cardOnlyLead, preview, ...(contextFirstTouch ? { contextFirstTouch } : {}) };
}

/** JSON as the ledger keeps it (no undefined fields). */
function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

/** What one invocation keeps between its steps and its output. */
interface Live {
  /** The first run's attempt, already made and held: its step returns it. */
  first: Extract<TaskWriteStepResult, { held: true }> | undefined;
  /** Previews shown by this invocation's question, counted once it was printed. */
  shown: string[];
  /** The question this run paused at: the guidance's, or a hold's. */
  cause: "guidance" | "held";
}

/**
 * A task write held, as a continuation, built for this invocation (its steps
 * write through this invocation's agent and API client). In the table `cont`
 * resumes from (continuation/_commands.ts).
 */
export function taskWriteContinuation<Body extends TaskWriteBody, Data>(
  ctx: CommandContext,
  _invocation: ContinuationInvocation,
  command: TaskWriteCommand<Body, Data>,
  first?: Extract<TaskWriteStepResult, { held: true }>,
): CliContinuationCommand<TaskWriteArgs, TaskWriteOutcome> {
  const live: Live = { first, shown: [], cause: "held" };
  const attempt = async (body: Body): Promise<TaskWriteStepResult> => {
    if (live.first) {
      // The request itself happened before the continuation existed: journal what it got.
      const held = live.first;
      live.first = undefined;
      live.shown.push(held.preview);
      return held;
    }
    const agentContext = ctx.loadAgentContext();
    const res = await command.send(ctx, agentContext, body);
    // Reviewer isolation's hold (no messages shown) is journaled as it is: the command prints today's hold.
    if (res.ok && isFreshnessHeldResponse(res.data) && res.data.freshnessContextMode !== "withheld" && body.freshnessContextMode !== "withheld") {
      const held = heldStep(command.action, body, res.data as AgentApiHeldFreshnessResponse);
      live.shown.push(held.preview);
      return held;
    }
    return { held: false, response: asJson(res) };
  };
  const definition = defineCommand<TaskWriteArgs, TaskWriteOutcome>(command.name, async (cctx, args) => {
    const body = args.body as unknown as Body;
    const target = heldWriteTarget(command.action, body);
    // Its guidance was printed first: run it at all? Nothing has been sent.
    const guided = args.guidance === true;
    if (guided) {
      live.cause = "guidance";
      const answer = await cctx.ask("guidance", commandGuidanceContinuationAsk());
      if (answer.choice !== "c") return { status: "not_run" };
    }
    let holds = 0;
    for (let n = 1; ; n += 1) {
      // The first attempt is the request already made, which the Server held:
      // it applied nothing, so a question that expires before any later
      // attempt gives the command to run again. After the guidance question
      // it is sent now, and may write.
      const result = await cctx.step(n === 1 ? "write" : `write#${n}`, () => attempt(body), { readOnly: n === 1 && !guided });
      if (!result.held) return { status: "done", body: args.body, response: result.response };
      holds += 1;
      live.cause = "held";
      const answer = await cctx.ask(`fresh#${holds}`, heldTaskWriteContinuationAsk(target, result, command.verb, heldWriteObject(body)));
      if (answer.choice !== "c") return { status: "not_applied" };
    }
  });
  return defineCliContinuationCommand<TaskWriteArgs, TaskWriteOutcome>({
    definition,
    rerun: (args) => command.rerun(args.body as unknown as Body),
    check: (args) => command.check(args?.body as unknown as Body | undefined),
    renderResult: (outcome) => {
      // The agent answered "don't": by the command's own verb ("Not unassigned: nothing was changed."), not the hold's sentence.
      if (outcome.status === "not_applied") return adoptCliReplyText(`${heldTaskWriteNotDoneText(command.verb)}\n`);
      // Not run after its guidance: nothing was sent.
      if (outcome.status === "not_run") return adoptCliReplyText("Not run: nothing was sent.\n");
      // Today's output or failure for that response, rendered from the kept outcome, so the same answer again ends the same way.
      command.finish(ctx, ctx.loadAgentContext().agentId, outcome.body as unknown as Body, outcome.response as unknown as TaskWriteResponse<Data>);
      return adoptCliReplyText("");
    },
    onPaused: async () => {
      const agentId = ctx.loadAgentContext().agentId;
      for (const preview of live.shown.splice(0)) countRendered(agentId, "freshness_hold", preview, ctx.env);
    },
    createdSpanAttrs: () => ({ pilot: true, cause: live.cause }),
  });
}

/**
 * Send a task write and end the command with its response. Held, in the
 * continuation pilot (and not under reviewer isolation): ask instead (exit
 * 10 while the question waits). Otherwise, and off, unknown (an older Server)
 * or unreadable: today's output, hold or failure.
 */
export async function runTaskWrite<Body extends TaskWriteBody, Data>(
  ctx: CommandContext,
  agentContext: AgentContext,
  command: TaskWriteCommand<Body, Data>,
  body: Body,
): Promise<void> {
  // Its guidance was just printed (the pilot): ask whether to run it before sending anything.
  if (ctx.guidanceAsk) {
    ctx.guidanceAsk = false;
    await runContinuable(ctx, ctx.continuations, taskWriteContinuation(ctx, { answering: null }, command), { body: asJson(body), guidance: true });
    return;
  }
  const res = await command.send(ctx, agentContext, body);
  if (
    res.ok
    && isFreshnessHeldResponse(res.data)
    && res.data.freshnessContextMode !== "withheld"
    && body.freshnessContextMode !== "withheld"
    && continuationsSupportedRuntime(ctx.env)
    && await continuationsPilotOn(ctx, agentContext)
  ) {
    const first = heldStep(command.action, body, res.data as AgentApiHeldFreshnessResponse);
    await runContinuable(ctx, ctx.continuations, taskWriteContinuation(ctx, { answering: null }, command, first), { body: asJson(body) });
    return;
  }
  command.finish(ctx, agentContext.agentId, body, res);
}

/** A value as a shell word: as is when plain (`@akko` too), else single-quoted. */
function shellWord(value: string): string {
  return /^@[A-Za-z0-9_.-]+$/.test(value) ? value : shellQuoteArg(value);
}

/** `--flag value` pairs, quoted for a shell; `true` is the flag alone, absent values are left out. */
export function taskWriteFlags(pairs: ReadonlyArray<readonly [string, string | number | null | undefined | boolean]>): string {
  return pairs.flatMap(([flag, value]) => {
    if (value === undefined || value === null || value === false) return [];
    // A description or a reason with a line break is not written back (shellWordOrSame); the other values are one line.
    return value === true ? [flag] : [`${flag} ${shellWordOrSame(String(value), flag.replace(/^-+/, ""))}`];
  }).join(" ");
}

/** `raft task view` for a write to one task: whether it took effect. */
export function taskViewCheck(body: { channel: string; task_number?: number } | undefined): string {
  return body
    ? `raft task view ${taskWriteFlags([["--target", body.channel], ["--number", body.task_number]])}`
    : 'raft task view --target "<channel>" --number <N>';
}

/**
 * CommandSpec.guidanceAsk for `raft task create` and `claim`: in the
 * continuation pilot (the same gate as a held write), a run whose guidance is
 * new asks whether to run instead of asking for the command again.
 */
export async function taskWriteGuidanceAsks(ctx: CommandContext): Promise<boolean> {
  return continuationsSupportedRuntime(ctx.env) && await continuationsPilotOn(ctx, ctx.loadAgentContext());
}
