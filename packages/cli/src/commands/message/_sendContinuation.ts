// `raft message send` held for unseen messages, as a continuation (the
// continuation pilot, the Server's `continuations_pilot_v0` flag, which the
// CLI reads when a send is held): instead of saving the message as a draft,
// the send asks the agent what to do and keeps the message in the
// continuation.
//
//   step("send")    the send itself, a write. In the send's first run it is
//                   the attempt already made (today's send, which came back
//                   held), journaled as it is; nothing is sent again.
//   ask("fresh#1")  held: don't send it (a, first, as the held text puts
//                   sending nothing first), a new message (b, on stdin), send
//                   it as it is (c), and once the server suggests it (held 3
//                   or more times, today's `--anyway` rule) send anyway (d).
//   step("send#2")  the next attempt, under a new step id (an earlier id would
//                   replay its held result) and the step's idempotency key as
//                   the message key; and so on: held again, ask again. Not
//                   held: it sends, and the command ends with the usual output.
//
// The attempt itself (attestation, the request, booking what the hold
// showed, the sent output) is the existing send code in send.ts, passed in
// as `attempt`; this file is only the exchange around it. A step's journaled
// result keeps what the question needs: held or not, and the preview, which
// is the agent's own context in its own ledger (never in spans).
//
// A top-level send right after reading one of its threads (the thread-target
// check, glimpse G2-5) asks first, before anything is sent: the continuation
// starts with
//
//   ask("target")         send it in that thread (a), at top level as given
//                         (b), or don't send it (c).
//   step("target#chosen") the target picked, journaled (read-only), so the
//                         hold questions that may follow, and their replays,
//                         never ask it again or change it; `rerun` and
//                         `check` read it from the journal.
//
// then the attempts above, to the chosen target; here `send` is a real
// attempt, since nothing was sent before the question.

import { structuredRaftMentionStillAppears } from "@botiverse/raft-shared/src/agentCliSurface";
import { heldSendContinuationAsk, threadTargetContinuationAsk } from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand, type JournalEntry } from "@botiverse/raft-shared/src/continuations/index";

import { defineCliContinuationCommand, type CliContinuationCommand } from "../continuation/_runtime";
import { formatSendContinuationOutcome, type SendContinuationOutcome } from "./_format";

/** The command's name in continuation records. */
export const MESSAGE_SEND_CONTINUATION = "message send";

const HEREDOC_DELIMITER = "RAFTMSG";

/** A mention binding as the send carries it (JSON: kept with the continuation). */
export type SendContinuationMention = { type: "user" | "agent" | "external"; id: string; name: string };

/** The ask and the step of the thread-target question (ids unique within the command). */
const TARGET_ASK = "target";
const TARGET_STEP = "target#chosen";

/**
 * What the send was started with, in the agent's own ledger: the question can
 * be answered for DEFAULT_CONTINUATION_TTL_MS (10 minutes), and an answered
 * one keeps its outcome DEFAULT_CONTINUATION_RESULT_RETENTION_MS (30 minutes)
 * after its run ends, so about 40 minutes at most.
 */
export type SendContinuationArgs = {
  target: string;
  /**
   * The thread of `target` read more recently than `target` itself, when the
   * send asks first where it goes (the thread-target check); absent otherwise.
   * Fixed with the args, so a replay asks about the same thread.
   */
  threadTarget?: string;
  /** The draft `threadTarget` already had then (its floors, as `reholdCount` and the seen frontier below are the target's). */
  threadDraft?: { reholdCount: number; seenUpToSeq: number | null; seenExactSeqs: number[] };
  content: string;
  attachmentIds: string[];
  mentions: SendContinuationMention[];
  /** How often the draft this send replaced was held (0: it replaced none). */
  reholdCount: number;
  /** That draft's seen frontier: a floor for what the send attests. */
  seenUpToSeq: number | null;
  seenExactSeqs: number[];
};

/**
 * How an attempt asks the server: as a normal send (the first, or a new
 * message), as the same message again (today's `--send-draft`), or anyway
 * (today's `--send-draft --anyway`).
 */
export type SendAttemptMode = "new" | "same" | "anyway";

export type SendAttempt = {
  /** Where this attempt sends: `target`, or the thread the agent chose instead. */
  target: string;
  content: string;
  mentions: SendContinuationMention[];
  mode: SendAttemptMode;
  /** Holds of this send so far, as the server is told (`draftReholdCount`). */
  reholdCount: number;
  idempotencyKey: string;
};

/** A step's result, journaled: no more than the question needs. */
export type SendStepResult =
  | { held: false; status: "sent" | "committed"; messageId: string | null }
  | { held: true; cardOnlyLead: string | null; preview: string; anywayOffered: boolean };

/** What the exchange gets from send.ts, for this invocation. */
export interface SendContinuationParts {
  /** One attempt: the existing send. Prints the sent output itself when it sends. */
  attempt(args: SendContinuationArgs, attempt: SendAttempt): Promise<SendStepResult>;
  /** Whether this invocation printed the sent output (else a retry of the answer gets a summary). */
  printedSentOutput(): boolean;
  /** After the paused text was written: what is recorded only once the agent saw it. */
  onPaused(): Promise<void>;
}

/** The chosen target's journaled step result. */
type TargetChoice = { target: string };

/**
 * Where the send goes, as far as `journal` says: the target the agent chose
 * (its step, else the answer itself, when the run that journals the step has
 * not run yet), else `target`.
 */
export function chosenSendTarget(args: SendContinuationArgs, journal: readonly JournalEntry[] = []): string {
  const step = journal.find((entry) => entry.kind === "step" && entry.id === TARGET_STEP);
  const stepped = step?.kind === "step" ? (step.result as Partial<TargetChoice> | null | undefined)?.target : undefined;
  if (typeof stepped === "string") return stepped;
  const ask = journal.find((entry) => entry.kind === "ask" && entry.id === TARGET_ASK);
  return ask?.kind === "ask" && ask.answer.choice === "a" && args.threadTarget ? args.threadTarget : args.target;
}

export function createSendContinuation(parts: SendContinuationParts): CliContinuationCommand<SendContinuationArgs, SendContinuationOutcome> {
  // Which question the run paused at, for its span: these asks count apart from holds.
  let cause: "held" | "thread_confirmation" = "held";
  const definition = defineCommand<SendContinuationArgs, SendContinuationOutcome>(MESSAGE_SEND_CONTINUATION, async (ctx, args) => {
    let target = args.target;
    if (args.threadTarget !== undefined) {
      const threadTarget = args.threadTarget;
      cause = "thread_confirmation";
      const where = await ctx.ask(TARGET_ASK, threadTargetContinuationAsk(args.target, threadTarget));
      if (where.choice === "c") return { status: "not_sent" };
      const choice: TargetChoice = { target: where.choice === "a" ? threadTarget : args.target };
      target = (await ctx.step<TargetChoice>(TARGET_STEP, () => choice, { readOnly: true })).target;
    }
    // The floors the args carry (rehold count, seen frontier) are the replaced draft's, under `target`: in the thread, its own draft's.
    const floors = target === args.target ? args : {
      ...args,
      reholdCount: args.threadDraft?.reholdCount ?? 0,
      seenUpToSeq: args.threadDraft?.seenUpToSeq ?? null,
      seenExactSeqs: args.threadDraft?.seenExactSeqs ?? [],
    };
    let content = args.content;
    let mode: SendAttemptMode = "new";
    let holds = 0;
    for (let attempt = 1; ; attempt += 1) {
      // A new message binds only the mentions it still names.
      const mentions = args.mentions.filter((mention) => structuredRaftMentionStillAppears(content, mention.name));
      const sent = await ctx.step(attempt === 1 ? "send" : `send#${attempt}`, ({ idempotencyKey }) => parts.attempt(floors, {
        target,
        content,
        mentions,
        mode,
        reholdCount: floors.reholdCount + holds,
        idempotencyKey,
      }));
      if (!sent.held) return { status: sent.status, target, messageId: sent.messageId };
      holds += 1;
      cause = "held";
      const answer = await ctx.ask(`fresh#${holds}`, heldSendContinuationAsk(target, sent));
      if (answer.choice === "a") return { status: "not_sent" };
      if (answer.choice === "b") {
        content = answer.input ?? content;
        mode = "new";
      } else {
        mode = answer.choice === "d" ? "anyway" : "same";
      }
    }
  });
  return defineCliContinuationCommand<SendContinuationArgs, SendContinuationOutcome>({
    definition,
    // Never the body: the agent writes it again. To the target it chose, once it chose one.
    rerun: (args, journal) => [
      `raft message send --target ${JSON.stringify(chosenSendTarget(args, journal))}${args.attachmentIds.map((id) => ` --attachment-id ${id}`).join("")} <<'${HEREDOC_DELIMITER}'`,
      "<your message>",
      HEREDOC_DELIMITER,
    ].join("\n"),
    check: (args, journal) => `raft message read --target ${args ? JSON.stringify(chosenSendTarget(args, journal)) : "<target>"}`,
    renderResult: (outcome) => formatSendContinuationOutcome(outcome, { printedAbove: outcome.status !== "not_sent" && parts.printedSentOutput() }),
    onPaused: () => parts.onPaused(),
    createdSpanAttrs: () => ({ pilot: true, cause }),
  });
}
