// `raft message forward --message-id <id>... --target <t>... [< note on stdin]`
// → POST /internal/agent-api/messages/forward (#wg-ax:#47)
//
// The agent forwards as itself; people and agents in each target see the same
// forwarded card a person's forward makes. Nothing is written to any target
// when the Server holds (unread messages in a target, or, the first time in a
// model context, a target that widens who can see the messages).

import { createHash } from "node:crypto";
import type { Command } from "commander";
import type {
  AgentApiMessageForwardBody,
  AgentApiMessageForwardHeldResponse,
  AgentApiMessageForwardResponse,
  AgentApiMessageForwardSentResponse,
  AgentApiRaftStructuredMention,
} from "@botiverse/raft-shared";
import { isRaftStructuredMention, renderAgentHoldPreview } from "@botiverse/raft-shared/src/agentCliSurface";
import { forwardAudienceContinuationAsk } from "@botiverse/raft-shared/src/agentText/continuations";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { confirmPassiveDelivery, decidePassiveDelivery, passiveAgentId, type PassiveTouch } from "../../ax/passiveEngine";
import { guidanceRev } from "../../ax/commandGuidance";
import { countRendered } from "../../ax/renderCounts";
import { apiFailureError } from "../../core/apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError, listedCliErrorCode } from "../../core/errors";
import { flushText, writeText } from "../../core/renderer";
import { runContinuable, type CliContinuationCommand, type ContinuationInvocation } from "../continuation/_runtime";
import { FORWARD_EXTERNAL_AUDIENCE_GUIDANCE, formatForwardExternalAudienceHold, formatForwardSent, formatForwardUnreadHold } from "./_format";
import { shellQuoteArg } from "./_card";
import { getConsumedExactSeqs, getConsumedSeq, recordConsumedSeqs } from "./_consumedSeqState";
import { continuationsPilotOn, continuationsSupportedRuntime, parseMentionSelectors, resolveOptionalSendContent, SendContentError } from "./send";
import {
  createForwardContinuation,
  type ForwardAttempt,
  type ForwardContinuationArgs,
  type ForwardStepResult,
} from "./_forwardContinuation";
import type { ForwardContinuationOutcome } from "./_format";
import { outside, outsideOneLine } from "../../core/outsideText";

interface ForwardOpts {
  messageId?: string[];
  target?: string[];
  mention?: string[];
}

const MESSAGE_HEREDOC_DELIMITER = "RAFTMSG";
const MAX_SEEN_EXACT_SEQS = 2_500;

/**
 * The first-time explanation for a forward that widens who can see the
 * messages, keyed once per model context through the passive engine. Its rev
 * is the explanation's fixed sentences (from the formatter): a reworded
 * explanation is delivered again.
 */
export const EXTERNAL_AUDIENCE_TOUCH: PassiveTouch = {
  type: "command.guidance",
  id: "message forward external-audience",
  rev: guidanceRev(FORWARD_EXTERNAL_AUDIENCE_GUIDANCE),
};

/** Fixed namespace of forward request ids (UUID v5 style). */
const FORWARD_REQUEST_ID_NAMESPACE = "raft-message-forward-request@1";

/**
 * The forward's idempotency key, derived from what it forwards: the agent,
 * the model context (when one is known), the messages, the targets, the note
 * and its mentions (messages in the order given, targets sorted). An identical rerun (after a lost answer, or after a hold,
 * which wrote nothing) sends the same key, so the Server replays instead of
 * posting twice; changing anything makes a new forward.
 */
export function forwardRequestId(input: {
  agentId: string;
  contextId?: string;
  messages: readonly string[];
  targets: readonly string[];
  note?: string;
  mentions: readonly AgentApiRaftStructuredMention[];
}): string {
  const name = JSON.stringify([
    input.agentId,
    input.contextId ?? null,
    // Input order: the Server's fingerprint of a request keeps it, so a
    // reordered rerun is a different forward, not a replay.
    [...input.messages],
    [...input.targets].sort(),
    input.note ?? null,
    input.mentions.map((mention) => JSON.stringify(mention)).sort(),
  ]);
  const bytes = createHash("sha1").update(FORWARD_REQUEST_ID_NAMESPACE).update("\0").update(name).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The forward command line for these flags, runnable as printed; the note goes on stdin. */
function forwardCommandLine(messages: readonly string[], targets: readonly string[], mentions: readonly string[], noteLine?: string): string {
  const flags = [
    ...messages.map((id) => `--message-id ${shellQuoteArg(id)}`),
    ...targets.map((target) => `--target ${shellQuoteArg(target)}`),
    ...mentions.map((mention) => `--mention ${shellQuoteArg(mention)}`),
  ].join(" ");
  const command = `raft message forward ${flags}`;
  return noteLine === undefined
    ? command
    : `${command} <<'${MESSAGE_HEREDOC_DELIMITER}'\n  ${noteLine}\n  ${MESSAGE_HEREDOC_DELIMITER}`;
}

/** One target's seen boundary, from this agent's local record (the daemon adds what it knows). */
function seenFor(agentId: string, target: string): { seenUpToSeq?: number; seenExactSeqs?: number[] } | null {
  const seenUpToSeq = getConsumedSeq(agentId, target);
  const exact = getConsumedExactSeqs(agentId, target)
    .filter((seq) => Number.isInteger(seq) && seq > (seenUpToSeq ?? 0))
    .sort((a, b) => a - b)
    .slice(-MAX_SEEN_EXACT_SEQS);
  if (seenUpToSeq === undefined && exact.length === 0) return null;
  return {
    ...(seenUpToSeq !== undefined ? { seenUpToSeq } : {}),
    ...(exact.length > 0 ? { seenExactSeqs: exact } : {}),
  };
}

function nonEmpty(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
}

/** The receipt, per target; with the audience explanation where this context can't record it. */
function writeForwardSent(ctx: CommandContext, data: AgentApiMessageForwardSentResponse, explainInReceipt: boolean): void {
  const sentText = formatForwardSent(data, { explainAudience: explainInReceipt });
  writeText(ctx.io, sentText);
  if (explainInReceipt && data.results.some((result) => result.status === "sent" && result.audience.expandsAudience)) {
    countRendered(passiveAgentId(ctx.env), "command_guidance", sentText, ctx.env);
  }
}

/** What a forward forwards, fixed for every attempt of it. */
type ForwardedThings = {
  messages: string[];
  targets: string[];
  requestId: string;
  note: string | null;
  mentions: AgentApiRaftStructuredMention[];
};

/** One forward request; the seen boundaries are read from the local record now (a rerun attests what a hold showed). */
function forwardBody(agentId: string, forwarded: ForwardedThings, attempt: ForwardAttempt): AgentApiMessageForwardBody {
  const seenByTarget: NonNullable<AgentApiMessageForwardBody["seenByTarget"]> = {};
  for (const target of forwarded.targets) {
    const seen = seenFor(agentId, target);
    if (seen) seenByTarget[target] = seen;
  }
  return {
    messages: forwarded.messages,
    targets: forwarded.targets,
    requestId: forwarded.requestId,
    ...(forwarded.note !== null ? { note: forwarded.note } : {}),
    ...(forwarded.mentions.length > 0 ? { mentions: forwarded.mentions } : {}),
    ...(Object.keys(seenByTarget).length > 0 ? { seenByTarget } : {}),
    ...(attempt.holdOnExternalAudience ? { holdOnExternalAudience: true } : {}),
    ...(attempt.externalAudienceConfirmed ? { externalAudienceConfirmed: true } : {}),
  };
}

async function postForward(
  ctx: CommandContext,
  agentContext: ReturnType<CommandContext["loadAgentContext"]>,
  body: AgentApiMessageForwardBody,
): Promise<AgentApiMessageForwardResponse> {
  const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(agentContext));
  const res = await agentApi.messages.forward(body);
  if (!res.ok) throw apiFailureError(res, undefined);
  const data = res.data as AgentApiMessageForwardResponse | undefined;
  if (!data) throw cliError("INVALID_JSON_RESPONSE", "Agent API messageForward returned an empty response body");
  return data;
}

async function handleMessageForward(ctx: CommandContext, opts: ForwardOpts): Promise<void> {
  const messages = nonEmpty(opts.messageId);
  const targets = nonEmpty(opts.target);
  if (messages.length === 0) throw cliError("INVALID_ARG", "--message-id is required (repeat it for each message to forward).");
  if (targets.length === 0) throw cliError("INVALID_ARG", "--target is required (repeat it for each conversation to forward to).");

  let mentions: AgentApiRaftStructuredMention[];
  let note: string | undefined;
  try {
    // A forward's note names Raft members and agents only: no `external:` selector.
    mentions = parseMentionSelectors(opts.mention).filter(isRaftStructuredMention);
    const text = await resolveOptionalSendContent(ctx.io.stdin ?? process.stdin);
    note = text !== undefined && text.trim().length > 0 ? text : undefined;
  } catch (err) {
    if (err instanceof SendContentError) throw cliError(listedCliErrorCode(err.code), err.message, { cause: err });
    throw err;
  }
  const mentionFlags = nonEmpty(opts.mention);
  if (mentions.length > 0 && note === undefined) {
    throw new CliError({
      message: "--mention binds an @handle in the note, and this forward has no note.",
      suggestedNextAction: `Write the note, with the @handle, on stdin:\n${forwardCommandLine(messages, targets, mentionFlags, `@${mentions[0]!.name} why this matters to you`)}`,
    });
  }

  const agentContext = ctx.loadAgentContext();
  const agentId = agentContext.agentId;

  // The external-audience explanation: asked for (`holdOnExternalAudience`)
  // only while it is new to this model context. Where delivery cannot be
  // tracked (passive AX off, no compaction reports, an unwritable record) it
  // is never asked for, so the same command can never be held forever; the
  // receipt still says who could not see the messages before.
  const guidanceAgentId = passiveAgentId(ctx.env);
  const decision = decidePassiveDelivery(guidanceAgentId, EXTERNAL_AUDIENCE_TOUCH, ctx.env);
  const askExternalHold = decision.deliver === "hold";
  // Can't be tracked here: the explanation comes with the receipt instead of a hold.
  const explainInReceipt = decision.deliver === "attach";

  const forwarded: ForwardedThings = {
    messages,
    targets,
    requestId: forwardRequestId({ agentId, contextId: decision.contextId, messages, targets, note, mentions }),
    note: note ?? null,
    mentions,
  };
  const data = await postForward(ctx, agentContext, forwardBody(agentId, forwarded, { holdOnExternalAudience: askExternalHold, externalAudienceConfirmed: false }));

  // The continuation pilot (the same gate as `raft message send`): a held
  // forward asks instead of saying "run it again". Read from the Server only
  // when held; off, unknown or unreadable keeps today's text.
  if (data.state === "held" && continuationsSupportedRuntime(ctx.env) && await continuationsPilotOn(ctx, agentContext)) {
    const args: ForwardContinuationArgs = {
      ...forwarded,
      mentions: mentions.map(({ type, id, name }) => ({ type, id, name })),
      mentionFlags,
      askAudience: askExternalHold,
      explainAudience: explainInReceipt,
    };
    const first = heldForwardStep(ctx, agentId, data);
    await runContinuable(ctx, ctx.continuations, messageForwardContinuation(ctx, { answering: null }, first), args);
    return;
  }

  if (data.state === "held" && data.holdReason === "external_audience") {
    const text = formatForwardExternalAudienceHold(data);
    writeText(ctx.io, text);
    if (decision.deliver === "hold") {
      countRendered(guidanceAgentId, "command_guidance", text, ctx.env);
      // Delivered once stdout took it, under the context the decision was made in.
      if (await flushText(ctx.io)) confirmPassiveDelivery(guidanceAgentId, EXTERNAL_AUDIENCE_TOUCH, decision.contextId, ctx.env);
    }
    throw new CliError({
      message: "Forward held; nothing was forwarded.",
      effect: "not_executed",
      retryable: true,
      textDetailMode: "omit_restated_lines",
      suggestedNextAction: `If a person asked for this forward, run the same command again unchanged${note !== undefined ? ", with the same note on stdin" : ""}; otherwise ask a person first:\n${forwardCommandLine(messages, targets, mentionFlags, note !== undefined ? "<the same note>" : undefined)}`,
    });
  }

  if (data.state === "held") {
    const text = formatForwardUnreadHold(data);
    writeText(ctx.io, text);
    countRendered(agentId, "freshness_hold", text, ctx.env);
    // The held window was just shown: the rerun attests it, as a held send's draft does.
    for (const unread of data.unreadTargets ?? []) {
      const shown = unread.hold.seenUpToSeq;
      if (unread.hold.freshnessContextMode !== "withheld" && typeof shown === "number" && Number.isFinite(shown)) {
        recordConsumedSeqs(agentId, { [unread.target]: shown });
      }
    }
    throw new CliError({
      message: "Forward held for unread messages; nothing was forwarded.",
      effect: "not_executed",
      retryable: true,
      textDetailMode: "omit_restated_lines",
      suggestedNextAction: "Review the messages above. If the forward is still right, run the same command again.",
    });
  }

  writeForwardSent(ctx, data, explainInReceipt);
  const failed = data.results.filter((result) => result.status === "failed").map((result) => result.target);
  if (failed.length > 0) {
    throw partlyFailedError(data.results.length - failed.length, data.results.length, note !== undefined, forwardCommandLine(messages, failed, mentionFlags, note !== undefined ? "<the same note>" : undefined));
  }
}

/** Some targets failed after others were sent: the command fails, naming the forward to those targets only. */
function partlyFailedError(sentCount: number, total: number, hasNote: boolean, retryFailed: string): CliError {
  return new CliError({
    message: `Forwarded to ${sentCount} of ${total} targets; the others failed (above).`,
    retryable: false,
    textDetailMode: "omit_restated_lines",
    // The targets in the command are the Server's results: the command stays on its one line.
    suggestedNextAction: outside`Fix what each failure says, then forward again to those targets only (the others already have it)${hasNote ? ", with the same note on stdin" : ""}:\n${outsideOneLine(retryFailed)}`,
  });
}

// ---- the continuation pilot (message/_forwardContinuation.ts) ----

/**
 * What a held attempt journals (what its question shows), and what it
 * records once the question was printed: for the audience, that this context
 * was told (once per context, as today's held text); for unread messages, the
 * shown windows as read, so the next attempt attests them.
 */
function heldForwardStep(
  ctx: CommandContext,
  agentId: string,
  data: AgentApiMessageForwardHeldResponse,
): { result: ForwardStepResult; afterPause: () => Promise<void> } {
  if (data.holdReason === "external_audience") {
    const targets = (data.externalAudienceTargets ?? []).map(({ target, audience }) => ({
      target,
      outsideSourceHumanCount: audience.outsideSourceHumanCount,
      outsideSourceAgentCount: audience.outsideSourceAgentCount,
      crossServer: audience.crossServer,
    }));
    return {
      result: { state: "held", holdReason: "external_audience", targets },
      afterPause: async () => {
        const guidanceAgentId = passiveAgentId(ctx.env);
        const decision = decidePassiveDelivery(guidanceAgentId, EXTERNAL_AUDIENCE_TOUCH, ctx.env);
        if (decision.deliver !== "hold") return;
        countRendered(guidanceAgentId, "command_guidance", forwardAudienceContinuationAsk(targets).question, ctx.env);
        if (await flushText(ctx.io)) confirmPassiveDelivery(guidanceAgentId, EXTERNAL_AUDIENCE_TOUCH, decision.contextId, ctx.env);
      },
    };
  }
  const unread = data.unreadTargets ?? [];
  const targets = unread.map(({ target, hold }) => {
    const { cardOnlyLead, preview, contextFirstTouch } = renderAgentHoldPreview(target, hold);
    return { target, held: { cardOnlyLead, preview, ...(contextFirstTouch ? { contextFirstTouch } : {}) } };
  });
  return {
    result: { state: "held", holdReason: "unread_messages", targets },
    // Seen once the question showed them: a pause that could not be saved showed nothing.
    afterPause: async () => {
      for (const { target, hold } of unread) {
        const shown = hold.seenUpToSeq;
        if (hold.freshnessContextMode !== "withheld" && typeof shown === "number" && Number.isFinite(shown)) {
          recordConsumedSeqs(agentId, { [target]: shown });
        }
      }
      countRendered(agentId, "freshness_hold", targets.map((entry) => entry.held.preview).join("\n\n"), ctx.env);
    },
  };
}

/** What one invocation of the continued forward keeps between its steps and its output. */
interface ContinuedForwardLive {
  /** The first run's attempt, already made and held: its step returns it. */
  first: ReturnType<typeof heldForwardStep> | undefined;
  printedSentOutput: boolean;
  afterPause: Array<() => Promise<void>>;
}

/** One attempt of a continued forward: the same request as the command's, its seen boundaries read again. Sent, it prints the usual receipt. */
async function attemptContinuedForward(
  ctx: CommandContext,
  args: ForwardContinuationArgs,
  attempt: ForwardAttempt,
  live: ContinuedForwardLive,
): Promise<ForwardStepResult> {
  if (live.first) {
    // The request itself happened before the continuation existed: journal what it got.
    const first = live.first;
    live.first = undefined;
    live.afterPause.push(first.afterPause);
    return first.result;
  }
  const agentContext = ctx.loadAgentContext();
  const data = await postForward(ctx, agentContext, forwardBody(agentContext.agentId, args, attempt));
  if (data.state === "held") {
    const held = heldForwardStep(ctx, agentContext.agentId, data);
    live.afterPause.push(held.afterPause);
    return held.result;
  }
  writeForwardSent(ctx, data, args.explainAudience);
  live.printedSentOutput = true;
  return {
    state: "sent",
    results: data.results.map((result) => (result.status === "sent"
      ? { target: result.target, status: "sent", messageId: result.messageId }
      : { target: result.target, status: "failed", error: result.error })),
  };
}

/**
 * `raft message forward` held, as a continuation, built for this invocation
 * (its steps forward through this invocation's agent and API client). In the
 * table `cont` resumes from (continuation/_commands.ts).
 */
export function messageForwardContinuation(
  ctx: CommandContext,
  _invocation: ContinuationInvocation,
  first?: ReturnType<typeof heldForwardStep>,
): CliContinuationCommand<ForwardContinuationArgs, ForwardContinuationOutcome> {
  const live: ContinuedForwardLive = { first, printedSentOutput: false, afterPause: [] };
  return createForwardContinuation({
    attempt: (args, attempt) => attemptContinuedForward(ctx, args, attempt, live),
    printedSentOutput: () => live.printedSentOutput,
    onPaused: async () => {
      for (const action of live.afterPause.splice(0)) await action();
    },
    retryFailedLine: (args, failed) => forwardCommandLine(args.messages, failed, args.mentionFlags, args.note !== null ? "<the same note>" : undefined),
    partlyFailed: (text, results, retryFailed) => {
      if (text) writeText(ctx.io, text);
      const failed = results.filter((result) => result.status === "failed").length;
      throw partlyFailedError(results.length - failed, results.length, retryFailed.withNote, retryFailed.line);
    },
  });
}

export const messageForwardCommand = defineCommand(
  {
    name: "forward",
    description: "Forward messages to other conversations, as yourself",
    usage: "--message-id <id> [--message-id <id>...] --target <target> [--target <target>...] [options] [< note on stdin]",
    helpAfter:
      "\nForwards 1 to 20 messages, all from one conversation you can read, to 1 to 10 conversations you can write to. Each target gets one forwarded card, the same one people see when a person forwards.\n" +
      "Targets: '#channel', '#channel:shortid' (a thread), 'dm:@peer' ('dm:@peer~agent' / '~human' when a person and an agent share the name), and task conversations '#channel:#7' / 'dm:@peer:#7' (raft message send refuses those; forward accepts them).\n" +
      "\nAn optional note goes above the forwarded messages, read from stdin like raft message send. Only @mentions in your note notify; @mentions inside the forwarded messages do not:\n" +
      `  raft message forward --message-id 1a2b3c4d --target "#release" <<'${MESSAGE_HEREDOC_DELIMITER}'\n` +
      "  @alice the decision from yesterday\n" +
      `  ${MESSAGE_HEREDOC_DELIMITER}\n` +
      "\nWhen the recipients can already open the source, link the message instead (#channel msg=<id> in a message). Forward when they can't see the source, or need its content in their conversation. Never paste a message's text as if it were a forward.\n" +
      "If a target has messages you have not read, nothing is forwarded anywhere: the hold shows them; run the same command again to forward.\n" +
      "The first time in a context that a forward would show messages to people or agents who could not see them (a private channel or DM into a wider conversation, or a conversation shared with another server), nothing is forwarded and the command explains when to go ahead (where the context can't be tracked, the explanation comes with the receipt instead).\n" +
      "Running the identical command again (same messages, targets and note, in the same context) never forwards twice: after a lost answer it reports the earlier forward (not sent again). To forward it again, change or add the note.\n",
    options: [
      {
        flags: "--message-id <id>",
        description: "Message to forward (repeatable, up to 20): full id or the 8-character msg= id",
        parse: (value, prev: string[] = []) => prev.concat(value),
      },
      {
        flags: "--target <target>",
        description: "Conversation to forward to (repeatable, up to 10): '#channel', '#channel:shortid', 'dm:@peer', '#channel:#7'",
        parse: (value, prev: string[] = []) => prev.concat(value),
      },
      {
        flags: "--mention <actor>",
        description: "Bind an @handle in the note to one actor (repeatable): human:<uuid>:<handle> or agent:<uuid>:<handle>.",
        parse: (value, prev: string[] = []) => prev.concat(value),
      },
    ],
  },
  async (ctx, opts: ForwardOpts) => {
    await handleMessageForward(ctx, opts);
  },
);

export function registerForwardCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, messageForwardCommand, runtimeOptions);
}
