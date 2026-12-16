// `raft action withdraw --message <id> [--json]`
// → POST /internal/agent-api/actions/:messageId/withdraw (question-card spec §4.4)
//
// The agent that posted a question card (`question:ask`), a request card
// (`request:prepare`), a batch migration card (`agent:migrate_batch`) or a
// plain action card (shared PLAIN_ENDABLE_CARD_TYPES: channel:create,
// agent:create, ...; `raft action prepare`) takes it back while it is open
// (nobody has answered, confirmed or pressed it). No reply is posted,
// so this command's output is the agent's receipt. `--message` is passed as
// given (trimmed): the Server decides which ids and prefixes name one of the
// agent's question cards, and its NOT_FOUND / AMBIGUOUS_MESSAGE_ID say what
// to pass instead.
//
// Exit 0: withdrawn, or already withdrawn (nothing changed). Exit 1 for every
// refusal: answered first (ALREADY_ANSWERED: the answers on stdout, then the
// error), closed by a person without answering first (QUESTION_CLOSED: the
// error says who closed it), expired (QUESTION_EXPIRED), another agent's card
// (NOT_REQUESTER), no such card (NOT_FOUND), a prefix of two cards
// (AMBIGUOUS_MESSAGE_ID), a card of another type or a request that already
// ended (NOT_WITHDRAWABLE), a plain card a person pressed first
// (ALREADY_EXECUTED) or closed first (CARD_CLOSED: a no, with who closed it).
// The SDK's `actions.withdraw` is the same operation with the same words.

import type { Command } from "commander";

import type { RaftFailure } from "@botiverse/raft-shared";
import { PLAIN_CARD_CLOSE_BUTTON_ENABLED, withdrawQuestionCard } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import type { ApiResponse } from "../../client";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError, serverRefusalCode } from "../../core/errors";
import { writeJson, writeText } from "../../core/renderer";
import { formatQuestionCardAnsweredFirst, formatQuestionCardWithdrawn } from "./_format";

interface WithdrawOpts {
  message?: string;
  handledBy?: string;
  json?: boolean;
}

const ALREADY_ANSWERED = "ALREADY_ANSWERED";
const QUESTION_CLOSED = "QUESTION_CLOSED";
/** A plain card closed by a person first, and one pressed first: their card (who closed it; its result) is kept too. */
const CARD_CLOSED = "CARD_CLOSED";
const ALREADY_EXECUTED = "ALREADY_EXECUTED";

/** The card's metadata a 409 ALREADY_ANSWERED (its answers) or QUESTION_CLOSED (who closed it, and when) carries, or undefined. */

/** The Server's own step for an id it can't match (NOT_FOUND), for the same mistake caught before sending. */
const QUESTION_WITHDRAW_ID_NEXT_STEP = "Pass the card's message id, or its first 8 characters, as raft action prepare printed them.";

function answeredMetadata(response: ApiResponse<unknown> | null): unknown {
  const body = response?.errorBody;
  return body && typeof body === "object" ? (body as { metadata?: unknown }).metadata : undefined;
}

/**
 * A refused withdraw: the Server's code as it sent it (WITHDRAW_FAILED when it
 * sent none), the operation's sentence and next step, retryable as mapped. A
 * 5xx is SERVER_5XX with the Server's error. ALREADY_ANSWERED keeps the
 * card's metadata (the answers) in `details`, as the Server sent it, and
 * QUESTION_CLOSED the card's (who closed it, and when).
 */
function withdrawCliError(failure: RaftFailure, response: ApiResponse<unknown> | null): CliError {
  const { error } = failure;
  if (error.code === "INVALID_REQUEST") return cliError("INVALID_ARG", error.message, { suggestedNextAction: error.nextAction ?? QUESTION_WITHDRAW_ID_NEXT_STEP });
  if (response && response.status >= 500) {
    return new CliError({ code: "SERVER_5XX", message: response.error ?? `HTTP ${response.status}` });
  }
  const code = serverRefusalCode(error.serverCode) ?? "WITHDRAW_FAILED";
  // Without a step from the Server or the operation, the SDK's generic one adds nothing to the Code line.
  const nextAction = error.code === "HTTP_ERROR" && !response?.suggestedNextAction && !error.serverCode ? undefined : error.nextAction;
  const metadata = code === ALREADY_ANSWERED || code === QUESTION_CLOSED || code === CARD_CLOSED || code === ALREADY_EXECUTED ? answeredMetadata(response) : undefined;
  return cliError(code, error.message, {
    suggestedNextAction: nextAction,
    retryable: error.retryable,
    ...(metadata !== undefined ? { details: { metadata } } : {}),
  });
}

async function withdraw(ctx: CommandContext, opts: WithdrawOpts): Promise<void> {
  const messageId = (opts.message ?? "").trim();
  if (!messageId) {
    throw cliError("INVALID_ARG", "--message <id> is required: the question card's message id as raft action prepare printed it (its short id will do).");
  }
  // The contract takes 8-64 characters; anything else would be refused before it is sent, without a next step.
  if (messageId.length < 8 || messageId.length > 64) {
    throw cliError("INVALID_ARG", `--message ${messageId} is not a message id: it needs the full id or at least its first 8 characters.`, {
      suggestedNextAction: QUESTION_WITHDRAW_ID_NEXT_STEP,
    });
  }
  const handledBy = opts.handledBy?.trim() || undefined;
  if (handledBy !== undefined && (handledBy.length < 8 || handledBy.length > 64)) {
    throw cliError("INVALID_ARG", `--handled-by ${handledBy} is not a message id: it needs the full id or at least its first 8 characters.`, {
      suggestedNextAction: "Pass the id of the person's message that answered the card, as raft message read printed it.",
    });
  }
  const agentContext = ctx.loadAgentContext();
  // The SDK's actions.withdraw: same request, same words. A transport failure
  // or a daemon-proxy 5xx throws as other commands' requests do.
  const api = createAgentApiContractSurfaceClient(ctx.createApiClient(agentContext));
  const failures = createCliOperationFailures();
  const outcome = await withdrawQuestionCard({
    actions: { ...api.actions, withdraw: (params, body) => failures.observe(api.actions.withdraw(params, body)) },
  }, { messageId, ...(handledBy ? { handledBy } : {}) });
  if (!outcome.ok) {
    const err = withdrawCliError(outcome, failures.last());
    // Answered first: the answers are what the agent reads instead of a receipt (stdout), then the refusal (stderr).
    if (outcome.error.serverCode === ALREADY_ANSWERED && !opts.json) {
      writeText(ctx.io, formatQuestionCardAnsweredFirst(messageId, answeredMetadata(failures.last())));
    }
    throw err;
  }
  if (opts.json) {
    writeJson(ctx.io, { ok: true, state: outcome.state, ...outcome.data });
    return;
  }
  // The operation's text (`outcome.text`), through the registered surface.
  writeText(ctx.io, formatQuestionCardWithdrawn(outcome.data));
}

export const actionWithdrawCommand = defineCommand(
  {
    name: "withdraw",
    description: "Withdraw an action card you posted (a question, request, batch migration or plain card), while it is still open",
    options: [
      {
        flags: "--message <id>",
        description: "The card's message id, as raft action prepare printed it (the short id will do)",
      },
      {
        flags: "--handled-by <id>",
        description: "A person's message that answered the question card instead (its id, or its first 8 characters): the card says so and links it",
      },
      { flags: "--json", description: "Emit machine-readable JSON (errors too)" },
    ],
    helpAfter:
      "\nTakes back a question card (question:ask), a request card (request:prepare), a batch migration card\n" +
      "(agent:migrate_batch) or a plain action card (channel:create, agent:create, agent:create_external,\n" +
      "channel:add_member, agent:migrate, integration:install_marketplace_app, integration:register_app,\n" +
      "integration:recover_app_owner, feedback:submit) you posted with raft action prepare: the person can no longer\n" +
      "answer, confirm or press it\n" +
      "(a batch card's moves are all skipped; once a person confirmed it, it can't be withdrawn: BATCH_NOT_PENDING).\n" +
      "No reply is posted; the output is your receipt. Withdrawing it again changes nothing and says so.\n" +
      "Only the agent that posted a card can withdraw it, only a card of those types, and only while it is open.\n" +
      "A plain card a person already pressed exits 1 (ALREADY_EXECUTED): it ran, and its result came as a reply.\n" +
      (PLAIN_CARD_CLOSE_BUTTON_ENABLED
        ? "A person may close a plain card instead of pressing it: that is a no. Withdrawing it after that exits 1\n" +
          "(CARD_CLOSED) naming who closed it; don't prepare the same card again unless they ask.\n"
        : "") +
      "If it was answered first, nothing is withdrawn: the answers are printed and the command exits 1 (ALREADY_ANSWERED);\n" +
      "they also came to you as a reply in the card's thread. If a person closed it without answering, nothing is withdrawn:\n" +
      "it exits 1 (QUESTION_CLOSED) naming who closed it; carry on with your own judgment and don't ask again with a new card.\n" +
      "A question card past its time is still open and can still be withdrawn; one that has ended as expired (30 days\n" +
      "after it was asked) exits 1 too (QUESTION_EXPIRED).\n" +
      "When a person answered a question card in a message instead (typed, spoken, anywhere in its conversation or\n" +
      "its thread), act on that answer and pass that message with --handled-by: the card then says it was handled by\n" +
      "their message and links it, instead of only that you withdrew it. The message must be a person's, posted after\n" +
      "the card, in the card's conversation or its thread; any other message is refused and the card stays open.\n" +
      "Examples:\n" +
      "  raft action withdraw --message 1a2b3c4d\n" +
      "  raft action withdraw --message 1a2b3c4d --handled-by 9f8e7d6c\n",
  },
  async (ctx, opts: WithdrawOpts) => {
    try {
      await withdraw(ctx, opts);
    } catch (err) {
      // With --json the error is JSON too.
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerActionWithdrawCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, actionWithdrawCommand, runtimeOptions);
}
