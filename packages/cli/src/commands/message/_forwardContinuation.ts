// `raft message forward` held, as a continuation (the continuation pilot,
// the Server's `continuations_pilot_v0` flag and a Claude runtime, the same
// gate as `raft message send`): instead of "nothing was forwarded, run it
// again", the forward asks the agent and keeps what it forwards in the
// continuation.
//
//   step("forward")    the attempt already made (today's request, which came
//                      back held), journaled as it is; nothing is sent again.
//                      A held forward wrote nothing, so it is read-only.
//   ask("audience")    held because a target widens who can see the messages
//                      (the Server's external_audience hold): forward it
//                      (a, someone asked you to) or don't (b). Asked at most
//                      once, and always before the unread question: the
//                      Server checks the audience first.
//   ask("fresh#1")     held for messages this context has not read in a
//                      target: don't forward it (a) or forward it as is (c).
//   step("forward#2")  the next attempt, under a new step id; and so on.
//
// Every attempt sends the forward's own request id (`forwardRequestId`,
// derived from what it forwards, kept in the args): the Server writes each
// target once per id, so a retried answer, a step taken over and run again,
// or the same command typed again later never forwards twice. A held attempt
// wrote nothing, so the next one may reuse it.
//
// The Server stays the one that checks the audience: an answer of "forward
// it" sends the request today's rerun sends (no `holdOnExternalAudience`),
// marked `externalAudienceConfirmed` so the Server logs which agent confirmed
// the wider targets it newly wrote. Every attempt is checked for unread messages again.
//
// The attempt itself (the request, what the hold showed, the sent output) is
// forward.ts, passed in as `attempt`; this file is only the exchange.

import {
  forwardAudienceContinuationAsk,
  heldForwardContinuationAsk,
  type ForwardAudienceAskTarget,
  type HeldForwardAskTarget,
} from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand } from "@botiverse/raft-shared/src/continuations/index";

import type { CliReplyText } from "../../core/renderer";
import { defineCliContinuationCommand, type CliContinuationCommand } from "../continuation/_runtime";
import { formatForwardContinuationOutcome, type ForwardContinuationOutcome, type ForwardContinuationResult } from "./_format";
import { shellQuoteArg } from "./_card";

/** The command's name in continuation records. */
export const MESSAGE_FORWARD_CONTINUATION = "message forward";

const HEREDOC_DELIMITER = "RAFTMSG";

/** The ask ids: distinct, so an answered one is never asked again on a replay. */
const AUDIENCE_ASK = "audience";
const unreadAsk = (n: number): string => `fresh#${n}`;

/** A mention binding of the note, as the forward carries it (JSON: kept with the continuation). */
export type ForwardContinuationMention = { type: "user" | "agent"; id: string; name: string };

/**
 * What the forward was started with, in the agent's own ledger, for as long
 * as a send continuation's (DEFAULT_CONTINUATION_TTL_MS to answer, then
 * DEFAULT_CONTINUATION_RESULT_RETENTION_MS for its outcome).
 */
export type ForwardContinuationArgs = {
  messages: string[];
  targets: string[];
  /** The `--mention` flags as typed, for the rerun line. */
  mentionFlags: string[];
  mentions: ForwardContinuationMention[];
  note: string | null;
  /** The forward's request id, sent by every attempt. */
  requestId: string;
  /** The first request asked to be held for a wider audience (new to this context). */
  askAudience: boolean;
  /** Where this context can't record the explanation: it comes with the receipt instead. */
  explainAudience: boolean;
};

/** How an attempt asks the Server, beyond the args. */
export type ForwardAttempt = {
  holdOnExternalAudience: boolean;
  externalAudienceConfirmed: boolean;
};

/** A step's result, journaled: no more than the questions and the outcome need. */
export type ForwardStepResult =
  | { state: "sent"; results: ForwardContinuationResult[] }
  | { state: "held"; holdReason: "external_audience"; targets: ForwardAudienceAskTarget[] }
  | { state: "held"; holdReason: "unread_messages"; targets: HeldForwardAskTarget[] };

/** What the exchange gets from forward.ts, for this invocation. */
export interface ForwardContinuationParts {
  /** One attempt. Prints the sent output itself when it forwards. */
  attempt(args: ForwardContinuationArgs, attempt: ForwardAttempt): Promise<ForwardStepResult>;
  /** Whether this invocation printed the sent output (else a retry of the answer gets a summary). */
  printedSentOutput(): boolean;
  /** After the paused text was written: what is recorded only once the agent saw it. */
  onPaused(): Promise<void>;
  /** The forward again to `failed` only, as today's partial-failure error gives it. */
  retryFailedLine(args: ForwardContinuationArgs, failed: string[]): string;
  /**
   * Some targets failed: write `text`, then end the command with today's
   * partial-failure error (exit 1). Rendered from the kept outcome, so the same
   * answer again ends the same way.
   */
  partlyFailed(text: CliReplyText, results: ForwardContinuationResult[], retryFailed: { line: string; withNote: boolean }): never;
}

/** The forward command line, runnable as printed; the note is a placeholder. */
export function forwardContinuationCommandLine(args: Pick<ForwardContinuationArgs, "messages" | "targets" | "mentionFlags" | "note">, targets = args.targets): string {
  const flags = [
    ...args.messages.map((id) => `--message-id ${shellQuoteArg(id)}`),
    ...targets.map((target) => `--target ${shellQuoteArg(target)}`),
    ...args.mentionFlags.map((mention) => `--mention ${shellQuoteArg(mention)}`),
  ].join(" ");
  const command = `raft message forward ${flags}`;
  return args.note === null ? command : `${command} <<'${HEREDOC_DELIMITER}'\n<the same note>\n${HEREDOC_DELIMITER}`;
}

export function createForwardContinuation(parts: ForwardContinuationParts): CliContinuationCommand<ForwardContinuationArgs, ForwardContinuationOutcome> {
  // Which question the run paused at, for its span.
  let cause: "external_audience" | "unread_messages" = "unread_messages";
  const definition = defineCommand<ForwardContinuationArgs, ForwardContinuationOutcome>(MESSAGE_FORWARD_CONTINUATION, async (ctx, args) => {
    let confirmed = false;
    let holds = 0;
    for (let attempt = 1; ; attempt += 1) {
      // The first attempt is always the request already made, which the Server
      // held, and a held forward writes nothing: read-only, so a question that
      // expires before any later attempt gives the forward to run again.
      const result = await ctx.step(attempt === 1 ? "forward" : `forward#${attempt}`, () => parts.attempt(args, {
        holdOnExternalAudience: args.askAudience && !confirmed,
        externalAudienceConfirmed: confirmed,
      }), { readOnly: attempt === 1 });
      if (result.state === "sent") {
        const failed = result.results.filter((entry) => entry.status === "failed").map((entry) => entry.target);
        return { status: "forwarded", results: result.results, ...(failed.length > 0 ? { retryFailed: { line: parts.retryFailedLine(args, failed), withNote: args.note !== null } } : {}) };
      }
      if (result.holdReason === "external_audience") {
        // Not asked for once confirmed, so the Server cannot hold for it again; never a second "audience" ask.
        if (confirmed) throw new Error("message forward: held for the audience after the agent confirmed it");
        cause = "external_audience";
        const answer = await ctx.ask(AUDIENCE_ASK, forwardAudienceContinuationAsk(result.targets));
        if (answer.choice !== "a") return { status: "not_forwarded" };
        confirmed = true;
        continue;
      }
      holds += 1;
      cause = "unread_messages";
      const answer = await ctx.ask(unreadAsk(holds), heldForwardContinuationAsk(result.targets));
      if (answer.choice !== "c") return { status: "not_forwarded" };
    }
  });
  return defineCliContinuationCommand<ForwardContinuationArgs, ForwardContinuationOutcome>({
    definition,
    // Never the note: the agent writes it again.
    rerun: (args) => forwardContinuationCommandLine(args),
    check: (args) => (args ? args.targets : ["<target>"]).map((target) => `raft message read --target ${shellQuoteArg(target)}`).join("\n"),
    renderResult: (outcome) => {
      const text = formatForwardContinuationOutcome(outcome, { printedAbove: parts.printedSentOutput() });
      if (outcome.status === "forwarded" && outcome.retryFailed !== undefined) return parts.partlyFailed(text, outcome.results, outcome.retryFailed);
      return text;
    },
    onPaused: () => parts.onPaused(),
    createdSpanAttrs: () => ({ pilot: true, cause }),
  });
}
