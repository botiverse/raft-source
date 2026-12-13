// `raft action prepare` of a question card that would be answered in a form
// behind an Answer button for a reason the agent can avoid (a 4th question,
// an option label too wide), as a continuation (the continuation pilot: the
// Server's `continuations_pilot_v0` flag and a Claude runtime, the same gate
// as `raft message send`): instead of posting it and saying so in the
// receipt, when it is too late, the command asks first.
//
//   ask("form")      why it would go to the form (the receipt's own reasons):
//                    don't post it (a) or post it as it is (c). Nothing was
//                    sent before it.
//   step("prepare")  "as it is": the request, sent now under the step's
//                    idempotency key, so a step run again posts the card
//                    once; it is journaled, so the same answer again prints
//                    the same receipt (or the same refusal) and sends nothing.
//
// Where the card is answered is worked out here, before any request, by the
// rule the Server draws it with (shared questionAskPlacement, through
// questionCardFormAskReasons): no request decides it. A card that can't be
// read here, one answered on the card, and one that goes to the form only by
// the agent's own choice ("pages", a text question) are sent as before; so is
// every card outside the pilot.

import type { AgentApiActionCardWire, RaftFailure } from "@botiverse/raft-shared";
import { prepareActionCard, questionCardFormAskReasons } from "@botiverse/raft-shared/src/agentCliSurface";
import { questionCardFormContinuationAsk } from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand, type JsonValue } from "@botiverse/raft-shared/src/continuations/index";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import type { ApiResponse } from "../../client";
import { rateLimitedCliError } from "../../core/apiFailure";
import type { CommandContext } from "../../core/context";
import { CliError, cliError, serverRefusalCode } from "../../core/errors";
import { adoptCliReplyText } from "../../core/renderer";
import { defineCliContinuationCommand, runContinuable, type CliContinuationCommand, type ContinuationInvocation } from "../continuation/_runtime";
import { shellQuoteArg } from "../message/_card";
import { continuationsPilotOn, continuationsSupportedRuntime } from "../message/send";

type AgentContext = ReturnType<CommandContext["loadAgentContext"]>;

const ACTION_HEREDOC_DELIMITER = "RAFTACTION";

/**
 * A refused prepare: the Server's code as it sent it (PREPARE_FAILED when it
 * sent none), its sentence, its next step, and whether the same request may
 * go again (a 4xx: no). A 5xx is as before: SERVER_5XX with the Server's
 * error. `response` is the refusal as the CLI received it.
 */
export function prepareCliError(failure: RaftFailure, response: ApiResponse<unknown> | null): CliError {
  const { error } = failure;
  if (error.code === "INVALID_REQUEST") return new CliError({ code: "INVALID_ARG", message: error.message });
  if (response && response.status >= 500) {
    return new CliError({ code: "SERVER_5XX", message: response.error ?? `HTTP ${response.status}` });
  }
  // Over the write budget (429 RATE_LIMITED): the wait, retryable, the same command again.
  if (error.serverCode === "RATE_LIMITED" && error.retryAfterSeconds !== undefined) {
    return rateLimitedCliError({ message: error.message, retryAfterSeconds: error.retryAfterSeconds }, null);
  }
  // The Server's code is kept when it is in the Server's closed list (a program
  // may act on those); the sentence and the next step tell every other refusal apart.
  const code = serverRefusalCode(error.serverCode) ?? "PREPARE_FAILED";
  // Without a step from the Server, the SDK's generic one ("read the Server's
  // error code") adds nothing to the Code line above it: left out.
  const nextAction = error.code === "HTTP_ERROR" && !response?.suggestedNextAction ? undefined : error.nextAction;
  return cliError(code, error.message, { suggestedNextAction: nextAction, retryable: error.retryable });
}

/** A card asked about first, as the continuation keeps it: where it goes, the card as given, and why it would go to the form (JSON). */
export type ActionPrepareArgs = {
  target: string;
  action: JsonValue;
  /** The words after "because" (questionCardFormAskReasons), as the question showed them. */
  reasons: string;
};

/** The request's end, journaled: the receipt, or the refusal as the command renders it (prepareCliError). */
type PrepareStep =
  | { kind: "posted"; text: string }
  | { kind: "refused"; failure: JsonValue; response: JsonValue };

type PrepareOutcome = { status: "not_posted" } | ({ status: "done" } & PrepareStep);

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

/**
 * A question card asked about before it is posted, as a continuation, built
 * for this invocation (its step posts through this invocation's agent and API
 * client). In the table `cont` resumes from (continuation/_commands.ts).
 */
export function actionPrepareContinuation(ctx: CommandContext, _invocation: ContinuationInvocation): CliContinuationCommand<ActionPrepareArgs, PrepareOutcome> {
  const post = async (args: ActionPrepareArgs, idempotencyKey: string): Promise<PrepareStep> => {
    // The SDK's actions.prepare, as the command sends it; a transport failure or a daemon-proxy 5xx throws.
    const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
    const failures = createCliOperationFailures();
    const outcome = await prepareActionCard({
      actions: { ...api.actions, prepare: (body) => failures.observe(api.actions.prepare(body)) },
    }, { target: args.target, action: args.action as unknown as AgentApiActionCardWire, idempotencyKey }, { askedFirst: true });
    return outcome.ok ? { kind: "posted", text: outcome.text } : { kind: "refused", failure: asJson(outcome), response: asJson(failures.last()) };
  };
  const definition = defineCommand<ActionPrepareArgs, PrepareOutcome>("action prepare", async (cctx, args) => {
    const answer = await cctx.ask("form", questionCardFormContinuationAsk(args.reasons));
    if (answer.choice !== "c") return { status: "not_posted" };
    const result = await cctx.step("prepare", ({ idempotencyKey }) => post(args, idempotencyKey));
    return { status: "done", ...result };
  });
  return defineCliContinuationCommand<ActionPrepareArgs, PrepareOutcome>({
    definition,
    // Never the card: the agent writes it again.
    rerun: (args) => [
      `raft action prepare --target ${shellQuoteArg(args.target)} <<'${ACTION_HEREDOC_DELIMITER}'`,
      "<your card JSON>",
      ACTION_HEREDOC_DELIMITER,
    ].join("\n"),
    check: (args) => `raft action list --target ${args ? shellQuoteArg(args.target) : '"<target>"'}`,
    renderResult: (outcome) => {
      if (outcome.status === "not_posted") return adoptCliReplyText("Not posted: nothing was sent.\n");
      if (outcome.kind === "refused") throw prepareCliError(outcome.failure as unknown as RaftFailure, outcome.response as unknown as ApiResponse<unknown> | null);
      return adoptCliReplyText(outcome.text);
    },
    createdSpanAttrs: { pilot: true, cause: "form" },
  });
}

/**
 * A card about to be posted, in the continuation pilot: when it is a question
 * card that would go to the form for a reason the agent can avoid, ask
 * instead (exit 10 while the question waits), and true. False for every other
 * card and outside the pilot (flag off, an older Server, another runtime):
 * the caller posts it as before.
 */
export async function askBeforeFormCard(ctx: CommandContext, agentContext: AgentContext, target: string, action: AgentApiActionCardWire): Promise<boolean> {
  const reasons = questionCardFormAskReasons(action);
  if (reasons === null) return false;
  if (!continuationsSupportedRuntime(ctx.env) || !await continuationsPilotOn(ctx, agentContext)) return false;
  await runContinuable(ctx, ctx.continuations, actionPrepareContinuation(ctx, { answering: null }), { target, action: asJson(action), reasons });
  return true;
}
