// Action cards: prepare an operation for a human to confirm in Raft.
//
// Today this covers the Server's existing card types (channel:create,
// channel:add_member, agent:create, and the integration ones); the human who
// clicks the card executes it under their own identity. `plan:upgrade` is the
// exception: it executes nothing (its button opens the upgrade dialog), so no
// outcome reply follows it. `question:ask` asks a person questions: the
// answers come back as a reply, it expires, and the agent that asked may
// withdraw it while nobody has answered (`withdrawQuestionCard`). Generic
// cards for any write operation (`raft.<op>.prepare`) are designed separately
// and will build on this outcome shape.

import { z } from "zod";

import { ACTION_CARD_ENDED_ERROR_CODES, actionCardActionSchema, isActionCardExpiryExempt, isPlainEndableCardType, PLAIN_CARD_CLOSE_BUTTON_ENABLED, PLAIN_CARD_CLOSED_NEXT_STEP, plainCardAlreadyRanNextStep, TARGET_RUNTIME_UNVERIFIED, looksLikeUuid, QUESTION_ASK_ANYONE, QUESTION_CARD_CLOSED_NEXT_STEP, QUESTION_CARD_ERROR_CODES } from "../actionCards";
import { QUESTION_ASK_INLINE_LIMITS, questionAskSheetReasons, type QuestionAskSheetReason } from "../questionAskPlacement";
import type { AgentApiClient, AgentApiClientResult } from "../agentApiClient";
import { agentApiActionPrepareBodySchema, type AgentApiActionListResponse, type AgentApiActionOperationsResponse, type AgentApiActionPrepareBody, type AgentApiActionPrepareResponse, type AgentApiActionViewResponse, type AgentApiActionWithdrawResponse } from "../agentApiContract";
import { formatAgentInboxAgo } from "../agentInboxItemRow";
import { foldAgentOneLineText, indentAgentBodyContinuationLines, quoteAgentOneLineText } from "../agentMessageText";
import { raftOneLineValue } from "../agentText/attachedFramesWrite";
import { parseAgentTaskRef } from "../agentText/taskRef";
import { agentTaskThreadTarget } from "../agentText/tasks";
import { lazySchema } from "../lazySchema";
import type { preparedRequestAgentActionSchema, preparedRequestPlanAgentActionSchema } from "../preparedRequestCard";
import { formatHint, formatHintName, hintStep, RAFT_HINTS, type RaftHintOptions, type RaftHintStyle } from "./hint";
import { failureFromClientResult, failureOutcome, formatOpErrorText, keyedWriteFailure, namesCliCommand, opError, validateOpRequest, type RaftFailure, type RaftNextStep, type RaftOutcome } from "./outcome";
import { requestSchema } from "./requestSchema";
import { getParentTargetForThread } from "./seenPolicy/consumedSeqs";
import { replaceAgentLineBreaks } from "../agentMessageText";

/**
 * `idempotencyKey`: one key per logical prepare. Generated with
 * `crypto.randomUUID()` when omitted and returned as `data.idempotencyKey`
 * (and, on a retryable failure, as `next.args.idempotencyKey`). Repeating the
 * same request with the same key returns the first card (same `messageId`)
 * and posts nothing; the same key with a different request fails with
 * `IDEMPOTENCY_KEY_REUSED`. A key is valid for 24 hours; after that the
 * Server forgets it. Servers without keyed prepare ignore the key.
 */
export type PrepareActionCardRequest = z.infer<typeof prepareActionCardRequestSchema>;

/**
 * A request card (RFC 085, `request:prepare`) as a caller types it: one
 * operation (`operation`, `args`), or a plan of 2-8 independent ones
 * confirmed once (`plan.steps`, rfcs/085-amendment-request-plan-card.md). Not in the agent
 * card union (the Server takes it only where request cards are on); sent as
 * written, and the Server checks it.
 */
export type PrepareRequestCardRequest = Omit<PrepareActionCardRequest, "action"> & {
  action: z.input<typeof preparedRequestAgentActionSchema> | z.input<typeof preparedRequestPlanAgentActionSchema>;
};

/**
 * The operation's documented schema: the Agent API body with the card as
 * this version knows it (a discriminated union over the card types). The
 * operation manifest projects it flattened (see the SDK's operations.ts), so
 * a model learns the card types from it, and `invoke` checks a tool call
 * against it. `prepareActionCard` itself checks only the wire body: the
 * Server checks the card, so a type or field this version doesn't know yet
 * still reaches it.
 */
export const prepareActionCardRequestSchema = lazySchema("prepareActionCardRequestSchema", () => agentApiActionPrepareBodySchema.extend({
  action: actionCardActionSchema,
}));

export interface RaftPreparedCard {
  target: string;
  /** The card message; a human commits it by clicking its action verb. */
  messageId: string;
  /** The key this prepare was sent with (the caller's `idempotencyKey`, or the generated one). */
  idempotencyKey: string;
  /**
   * True when nothing was posted because the same card is already there:
   * `messageId` is that card. Only `plan:upgrade` does this (a repeat for the
   * same conversation and gate within a day; no gate counts as `general`).
   */
  existing: boolean;
  /**
   * The Server's one sentence when the card went to a shared (joint) channel
   * or a thread of one: only its server's members can use it, and people
   * from other servers there see it view only. Absent elsewhere.
   */
  notice?: string;
  /**
   * An `agent:migrate_batch` card: the batch it is the card of, when it
   * expires unconfirmed, and every move's checks as they were at prepare (a
   * snapshot; confirm runs them all again). Absent for every other type.
   */
  migrationBatch?: RaftPreparedMigrationBatch;
}

/** The Server's echo of a prepared batch migration card (`migrationBatch`). */
export type RaftPreparedMigrationBatch = NonNullable<AgentApiActionPrepareResponse["migrationBatch"]>;

/** Who a question card asks, as the Server stored it: a person by handle, or anyone in the channel. */
export type RaftQuestionAsked = { kind: "user"; handle: string } | { kind: "anyone" };

/** A question card's stored `addressee` (what prepare resolved `to` into), or null when the card does not say. */
function questionAsked(action: unknown): RaftQuestionAsked | null {
  const addressee = action && typeof action === "object" ? (action as { addressee?: unknown }).addressee : undefined;
  if (!addressee || typeof addressee !== "object") return null;
  const { kind, handle } = addressee as { kind?: unknown; handle?: unknown };
  if (kind === "anyone") return { kind: "anyone" };
  return kind === "user" && typeof handle === "string" && handle.trim() ? { kind: "user", handle: foldAgentOneLineText(handle) } : null;
}

/** Who a question card asks, from its stored action, else from the `to` the agent sent ("anyone", or a handle). */
function questionAskedFrom(stored: unknown, sent: unknown): RaftQuestionAsked | null {
  const asked = questionAsked(stored);
  if (asked) return asked;
  const to = sent && typeof sent === "object" ? (sent as { to?: unknown }).to : undefined;
  if (typeof to !== "string" || !to.trim()) return null;
  const handle = to.trim().replace(/^@/, "");
  if (handle === QUESTION_ASK_ANYONE) return { kind: "anyone" };
  return handle ? { kind: "user", handle: foldAgentOneLineText(handle) } : null;
}

/**
 * The question card's action as the Server draws it: the stored one it
 * returned (labels trimmed by the schema), else, from an older Server, the
 * one sent, parsed the same way.
 */
function questionAskDrawnFrom(stored: unknown, sent: unknown): Parameters<typeof questionAskSheetReasons>[0] {
  for (const candidate of [stored, sent]) {
    const parsed = actionCardActionSchema.safeParse(candidate);
    if (parsed.success && parsed.data.type === "question:ask") return parsed.data;
  }
  return { questions: [] };
}

/** `2026-10-31 16:00 UTC`: a question card's expiry, as its "expired unanswered" reply names it. Null when not a time. */
export function formatQuestionCardExpiry(expiresAt: string): string | null {
  const time = new Date(expiresAt);
  return Number.isNaN(time.getTime()) ? null : `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What the posted-card text depends on besides where it went. */
export interface AgentActionCardPostedOptions {
  /** The card's `action.type` (one this version may not know: the Server checked it). */
  type?: string;
  /** The Server answered with a card already there instead of posting one. */
  existing?: boolean;
  /** A `question:ask` card: who it asks and when it expires, as the Server stored them (null when it did not say). */
  question?: {
    asked: RaftQuestionAsked | null;
    expiresAt: string | null;
    sheet?: readonly QuestionAskSheetReason[];
    /** The agent was asked before posting and chose to post it as it is (questionCardFormAskReasons): no advice for the next card. */
    askedFirst?: boolean;
  };
  /** How the withdraw command of a question, request or batch migration card is shown: the CLI's (default) or the tool call. */
  hints?: RaftHintStyle;
  /**
   * A `request:prepare` card: the Server's echo (RFC 085 §4.2 step 5), the
   * card's title with the names this agent may see (an older Server's whole
   * summary), and whom it is for.
   */
  request?: { summary: string; for: string };
  /** The Server's notice for a card in a shared channel (`RaftPreparedCard.notice`), printed on its own line after the receipt. */
  notice?: string;
  /** An `agent:migrate_batch` card: the Server's echo, and the moves as sent (their names, in order). */
  migrationBatch?: { echo: RaftPreparedMigrationBatch; moves: ReadonlyArray<{ agent: string; from: string; to: string } | null> };
}

/**
 * Text is the CLI's `raft action prepare` output; the SDK's `actions.prepare`
 * returns the same words.
 */
export function formatAgentActionCardPosted(
  target: string,
  messageId: string | null,
  card: AgentActionCardPostedOptions = {},
): string {
  const receipt = formatAgentActionCardReceipt(target, messageId, card);
  const notice = card.notice?.trim();
  return notice ? `${receipt}${foldAgentOneLineText(notice)}\n` : receipt;
}

function formatAgentActionCardReceipt(
  target: string,
  messageId: string | null,
  card: AgentActionCardPostedOptions,
): string {
  const shortId = messageId ? messageId.slice(0, 8) : null;
  // Named mid-line: a target that holds a line break is `?` (raftOneLineValue).
  const named = raftOneLineValue(target);
  const where = shortId ? `${named} as message ${messageId} (short ${shortId})` : named;
  // Only plan:upgrade repeats this way: the same conversation and gate within a day.
  if (card.existing) return `This card is already in ${where}, posted in the last 24 hours; nothing new was posted.\n`;
  if (card.type === "plan:upgrade") {
    return `Upgrade card posted to ${where}. Its button only opens the upgrade dialog; no reply will follow, and you are not told whether they upgrade.\n`;
  }
  if (card.type === "question:ask" && shortId) return formatQuestionCardPosted(target, where, shortId, card);
  if (card.type === "agent:migrate_batch" && shortId && card.migrationBatch) return formatMigrationBatchCardPosted(target, where, shortId, card, card.migrationBatch);
  if (!shortId) return `Action card posted to ${named}.\n`;
  const thread = cardReplyPlace(target);
  // One fact a line: where it went; whom it waits for, to do what; how the result comes back; how to withdraw it.
  // A batch migration card from a Server that sent no echo can still be withdrawn too.
  const withdrawHint = formatHint(RAFT_HINTS.actionWithdraw(shortId), card.hints ?? "cli");
  const withdraw = card.type === "request:prepare" || card.type === "agent:migrate_batch"
    ? `If you no longer need it, withdraw it with: ${withdrawHint}`
    // A plain card (PLAIN_ENDABLE_CARD_TYPES): withdrawable by its agent; closable by a person, which is a no, once
    // clients show its Close (PLAIN_CARD_CLOSE_BUTTON_ENABLED). Until then the agent is told only of withdraw.
    : isPlainEndableCardType(card.type)
      ? PLAIN_CARD_CLOSE_BUTTON_ENABLED
        ? `A person may close it instead of pressing it, which means no. While nobody has acted on it, you can withdraw it with: ${withdrawHint}`
        : `While nobody has acted on it, you can withdraw it with: ${withdrawHint}`
      : null;
  if (card.type === "request:prepare" && card.request) {
    return [
      `Request card posted to ${where} for ${foldAgentOneLineText(card.request.for)}.`,
      `It shows them: ${foldAgentOneLineText(card.request.summary)}.`,
      `When they confirm or decline it, the result arrives as a reply in ${thread} that @mentions you; you do not need to poll.`,
      withdraw,
    ].join("\n") + "\n";
  }
  // A batch migration card expires on its own clock (its echo says when), not after 30 days.
  const expiry = card.type !== undefined && (isActionCardExpiryExempt(card.type) || card.type === "agent:migrate_batch") ? "" : ", or expires unused after 30 days";
  return [
    `Action card posted to ${where}.`,
    "It waits for a person to press its button; it then runs with their permissions.",
    `When it runs${isPlainEndableCardType(card.type) && PLAIN_CARD_CLOSE_BUTTON_ENABLED ? ", fails or is closed" : " or fails"}${expiry}, a reply in ${thread} @mentions you; you do not need to poll.`,
    // A request card from a Server that sent no echo can still be withdrawn.
    withdraw ?? `It can't be withdrawn: if you no longer need it, say so in ${thread} so nobody acts on it.`,
  ].join("\n") + "\n";
}


/**
 * A batch migration card's receipt (#wg-agent-migration:#31 B2): the batch,
 * when it expires, each move's checks as they were at prepare, where the
 * results arrive, and how to withdraw it before anyone confirms it.
 */
function formatMigrationBatchCardPosted(
  target: string,
  where: string,
  shortId: string,
  card: AgentActionCardPostedOptions,
  batch: NonNullable<AgentActionCardPostedOptions["migrationBatch"]>,
): string {
  const { echo, moves } = batch;
  const thread = cardReplyPlace(target);
  const expiry = formatQuestionCardExpiry(echo.expiresAt);
  const count = echo.prechecks.items.length;
  const lines = [
    `Batch migration card posted to ${where}: batch ${foldAgentOneLineText(echo.batchId)}, ${count} move${count === 1 ? "" : "s"}.`,
    `A person checks every move again on its confirm page and confirms once; the moves then run one at a time, as them.${expiry ? ` If nobody confirms it by ${expiry}, it expires.` : ""}`,
    "Each move's checks now (they run again at confirm):",
  ];
  for (const item of [...echo.prechecks.items].sort((a, b) => a.index - b.index)) {
    const move = moves[item.index];
    const name = move ? `${foldAgentOneLineText(move.agent)} ${foldAgentOneLineText(move.from)} → ${foldAgentOneLineText(move.to)}` : `move ${item.index + 1}`;
    const failed = item.checks.filter((check) => check.status === "fail" && check.code !== TARGET_RUNTIME_UNVERIFIED);
    const notChecked = item.checks.filter((check) => check.status === "unknown" || (check.status === "fail" && check.code === TARGET_RUNTIME_UNVERIFIED));
    const parts = failed.map((check) => `fails ${foldAgentOneLineText(check.code ?? check.check)}${check.message ? `: ${foldAgentOneLineText(check.message)}` : ""}`);
    if (notChecked.length > 0) parts.push(`not checked yet: ${notChecked.map((check) => foldAgentOneLineText(check.check)).join(", ")}`);
    lines.push(`  ${item.index + 1}. ${name}: ${parts.length > 0 ? parts.join("; ") : "ok"}`);
  }
  lines.push(
    `Each move's result and then a summary arrive as replies in ${thread}; the summary @mentions you. You do not need to poll.`,
    `If you no longer need it, withdraw it before anyone confirms it with: ${formatHint(RAFT_HINTS.actionWithdraw(shortId), card.hints ?? "cli")}`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Where the card's reply lands, in the receipt's words: a card posted inside a
 * thread or a task conversation (`#channel:#N`, #triage:#636) has no thread of
 * its own, so the reply lands in that conversation.
 */
function cardReplyPlace(target: string): string {
  if (parseAgentTaskRef(target)) return "this task conversation";
  return getParentTargetForThread(target) !== null ? "this thread" : "the card's thread";
}

/** A question card's receipt (question-card spec §4.5): whom it asks, where the answers arrive, when it expires, how to withdraw it. */
function formatQuestionCardPosted(target: string, where: string, shortId: string, card: AgentActionCardPostedOptions): string {
  const asked = card.question?.asked ?? null;
  const askedPart = asked === null ? "" : asked.kind === "anyone" ? ", asking anyone" : `, asking @${asked.handle}`;
  const answer = asked?.kind === "anyone" ? "When someone answers" : "When they answer";
  const thread = cardReplyPlace(target);
  const expiry = card.question?.expiresAt ? formatQuestionCardExpiry(card.question.expiresAt) : null;
  const withdraw = formatHint(RAFT_HINTS.actionWithdraw(shortId), card.hints ?? "cli");
  // One fact a line: where and whom it asks; how the answers come back, and when it expires; how to withdraw it.
  return [
    `Question card posted to ${where}${askedPart}.`,
    `${answer}, the answers arrive as a reply in ${thread} that @mentions you; you do not need to poll.${expiry ? ` It expires ${expiry}; if nobody answers by then, a reply tells you, and an answer after that still reaches you.` : ""}`,
    `If you no longer need the answers, withdraw it with: ${withdraw}`,
  ].join("\n") + "\n"
    + formatQuestionCardSheetLine(card.question?.sheet ?? [], card.question?.askedFirst === true);
}

/** A reason the agent can avoid by shortening the card; "pages" and a text question are choices it made on purpose. */
function isAvoidableSheetReason(reason: QuestionAskSheetReason): boolean {
  return reason.kind === "label" || reason.kind === "questions";
}

/** Which limits the card passes (questionAskSheetReasons), as the words after "because"; one text for the question before posting and the receipt after. */
function formatQuestionCardSheetReasons(reasons: readonly QuestionAskSheetReason[]): string {
  const limits = QUESTION_ASK_INLINE_LIMITS;
  const labels = reasons.filter((reason) => reason.kind === "label");
  const parts = reasons.flatMap((reason) => {
    if (reason.kind === "pages") return ["it sets \"pages\""];
    if (reason.kind === "questions") return [`it has ${reason.count} questions (at most ${limits.questions})`];
    if (reason.kind === "text") return [`question "${reason.questionId}" is a text question`];
    return [];
  });
  if (labels.length > 0) {
    const first = labels[0]!;
    const more = labels.length > 1 ? ` and ${labels.length - 1} more option${labels.length > 2 ? "s are" : " is"} too` : "";
    parts.push(`option ${quoteAgentOneLineText(first.label)} is ${first.columns} characters wide${more} (at most ${limits.optionLabelColumns}; a Chinese, Japanese or Korean character or an emoji counts two)`);
  }
  return parts.join("; ");
}

/**
 * Before a card is posted: why it would be answered in a form behind its
 * Answer button, as the words after "because", when it is a `question:ask`
 * card with a reason the agent can avoid (a 4th question, a label too wide).
 * Null for any other card, for one answered on the card, for one that goes to
 * the form only by the agent's own choice ("pages", a text question), and for
 * one that can't be read here (the Server checks it and refuses it). The same
 * rule the Server draws the card with (questionAskPlacement), so nothing is
 * requested to decide it.
 */
export function questionCardFormAskReasons(action: unknown): string | null {
  const parsed = actionCardActionSchema.safeParse(action);
  if (!parsed.success || parsed.data.type !== "question:ask") return null;
  const reasons = questionAskSheetReasons(parsed.data);
  return reasons.some(isAvoidableSheetReason) ? formatQuestionCardSheetReasons(reasons) : null;
}

/**
 * Why the card is answered in a form behind its button rather than with a tap
 * on the card (questionAskPlacement), so the next card can be kept short; no
 * line when it is answered on the card. The card stands as posted.
 * `askedFirst`: the agent was asked this before posting and chose to post it
 * as it is, so the line keeps the reasons and gives no advice.
 */
function formatQuestionCardSheetLine(reasons: readonly QuestionAskSheetReason[], askedFirst = false): string {
  if (reasons.length === 0) return "";
  // "pages" and a text question are choices the agent made on purpose: no advice to drop them.
  const advise = !askedFirst && reasons.some(isAvoidableSheetReason);
  return `They answer it in a form behind its Answer button, not with one tap on the card, because ${formatQuestionCardSheetReasons(reasons)}. `
    + (advise ? "The card is fine as posted; next time, keep within those limits so they can answer with one tap.\n" : "The card is fine as posted.\n");
}

/**
 * Where the card's outcome arrives (Server #8604): when a human executes the
 * card, or execution fails, the Server posts a system reply that @mentions
 * the preparer in the card's own thread; a card posted inside a thread has no
 * thread of its own, so the reply lands in that same thread. A question card
 * waits for answers instead (`await_answers`).
 */
function awaitOutcomeNext(target: string, messageId: string, style: RaftHintStyle, question: boolean): RaftNextStep {
  const short = messageId.slice(0, 8);
  const kind = question ? "await_answers" : "await_confirmation";
  const why = (thread: string) => question
    ? `The person answers on the card. When they do, the answers arrive as a reply in ${thread} that @mentions you, and if nobody answers before it expires, a reply says so; you do not need to poll.`
    : `A person must press the card's button. When it runs or fails, or expires unused, the outcome arrives as a reply in ${thread} that @mentions you; you do not need to poll.`;
  if (getParentTargetForThread(target) !== null) {
    return hintStep(
      kind,
      RAFT_HINTS.messageRead({ target, around: { shown: short, id: messageId } }),
      why(cardReplyPlace(target)),
      style,
      { target, around: messageId, messageId },
    );
  }
  const thread = agentTaskThreadTarget(target, messageId);
  return hintStep(
    kind,
    RAFT_HINTS.messageRead({ target: thread }),
    why("the card's thread"),
    style,
    { target: thread, messageId },
  );
}

/**
 * A `plan:upgrade` card executes nothing, so there is no outcome to wait for.
 * A new one: carry on. One already there: read it, to point the person to it.
 */
function planUpgradeNext(target: string, messageId: string, existing: boolean, style: RaftHintStyle): RaftNextStep {
  if (existing) {
    return hintStep(
      "read_existing_card",
      RAFT_HINTS.messageRead({ target, around: { shown: messageId.slice(0, 8), id: messageId } }),
      "Nothing new was posted: the same upgrade card is already in this conversation from the last 24 hours. Read it to point the person to it; its button only opens the upgrade dialog, and no reply will follow.",
      style,
      { target, around: messageId, messageId },
    );
  }
  return {
    kind: "continue_work",
    args: { target, messageId },
    why: "The card's button only opens the upgrade dialog for whoever presses it; no reply will follow, so do not wait for one. Continue your work.",
  };
}

/**
 * A refusal (4xx; not core's 429 RATE_LIMITED, whose sentence the standard
 * mapping already keeps) in the Server's own sentence: for a card it refused,
 * which fields are wrong and how, rather than a generic "rejected". Code,
 * Server code and next step are the standard mapping's; so is retryable, but
 * for a question card's 429 QUESTION_RATE_LIMITED, which may go again after
 * its `retryAfterSeconds` (the refused prepare posted nothing).
 */
function prepareFailure(result: Extract<AgentApiClientResult<"actionPrepare">, { ok: false }>): RaftFailure {
  const failure = failureFromClientResult(result);
  const { error } = result;
  // refusal-ok: status classes only (a 4xx without a wait is not retryable); the sentence is the Server's.
  if (error.kind !== "http" || error.status < 400 || error.status >= 500 || failure.error.retryAfterSeconds !== undefined) return failure;
  // The Server's sentence, on one line.
  const sentence = replaceAgentLineBreaks(error.message.trim(), " ");
  const retryAfterSeconds = error.errorCode === QUESTION_CARD_ERROR_CODES.rateLimited ? questionRetryAfterSeconds(error.response) : undefined;
  return failureOutcome({
    ...failure.error,
    ...(sentence ? { message: sentence } : {}),
    ...(retryAfterSeconds !== undefined ? { retryable: true, retryAfterSeconds } : {}),
  });
}

/** A batch card's moves as sent (the agent's own names), by position; null for one that is not a move. */
function migrationBatchMoves(action: unknown): Array<{ agent: string; from: string; to: string } | null> {
  const items = action && typeof action === "object" ? (action as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const fields = item && typeof item === "object" ? item as Record<string, unknown> : {};
    return typeof fields.agent === "string" && typeof fields.from === "string" && typeof fields.to === "string"
      ? { agent: fields.agent, from: fields.from, to: fields.to }
      : null;
  });
}

/** 429 QUESTION_RATE_LIMITED's wait (QuestionRateLimitedDetails), when the body carries a whole number of seconds. */
function questionRetryAfterSeconds(response: unknown): number | undefined {
  const seconds = response && typeof response === "object" ? (response as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** `askedFirst`: the caller asked the agent before posting (questionCardFormAskReasons) and it chose to post the card as it is. */
export interface PrepareActionCardOptions extends RaftHintOptions {
  askedFirst?: boolean;
}

/**
 * Takes a typed card (`PrepareActionCardRequest`, or a request card:
 * `PrepareRequestCardRequest`) or any card on the wire:
 * only the body's shape (a target, an action with a `type`) is checked here.
 * The Server checks the card, so a type or field this version doesn't know
 * yet still reaches it, and its refusal says what to fix.
 */
export async function prepareActionCard(
  client: Pick<AgentApiClient, "actions">,
  sent: PrepareActionCardRequest | PrepareRequestCardRequest | AgentApiActionPrepareBody,
  options: PrepareActionCardOptions = {},
): Promise<RaftOutcome<RaftPreparedCard, "prepared">> {
  // A request card (one operation or a plan) is a card on the wire: its shape is checked below, the card by the Server.
  const request = sent as PrepareActionCardRequest | AgentApiActionPrepareBody;
  if (typeof request?.target !== "string" || !request.target.trim() || !request.action) {
    return failureOutcome(opError("INVALID_REQUEST", { message: "A target and an action are required to prepare a card." }));
  }
  const actionType: unknown = (request.action as { type?: unknown }).type;
  if (typeof actionType !== "string" || !actionType.trim()) {
    return failureOutcome(opError("INVALID_REQUEST", { message: "The action needs a \"type\": the card type, for example \"channel:create\"; nothing was sent." }));
  }
  const invalid = validateOpRequest(agentApiActionPrepareBodySchema, request); if (invalid) return invalid;
  // One key per logical prepare (generated when omitted): a repeat with the
  // same key and request returns the same card instead of posting another.
  // Never retried here: Servers without keyed prepare ignore the key.
  const idempotencyKey = request.idempotencyKey?.trim() || globalThis.crypto.randomUUID();
  const result = await client.actions.prepare({ ...request, idempotencyKey });
  if (!result.ok) return keyedWriteFailure(prepareFailure(result), idempotencyKey);
  const existing = result.data.existing === true;
  // A card in a shared channel: who can use it, in the Server's words (an older Server sends none).
  const notice = typeof result.data.notice === "string" && result.data.notice.trim() ? result.data.notice.trim() : undefined;
  const migrationBatch = request.action.type === "agent:migrate_batch" ? result.data.migrationBatch : undefined;
  const card: RaftPreparedCard = {
    target: request.target, messageId: result.data.messageId, idempotencyKey, existing,
    ...(notice ? { notice } : {}),
    ...(migrationBatch ? { migrationBatch } : {}),
  };
  const style = options.hints ?? "cli";
  const type = request.action.type;
  // A question card's addressee and expiry are what the Server stored (it resolves `to` and sets `expiresAt`).
  const stored = (result.data.metadata as { action?: unknown }).action;
  const expiresAt = stored && typeof stored === "object" ? (stored as { expiresAt?: unknown }).expiresAt : undefined;
  const question = type === "question:ask"
    ? {
      asked: questionAskedFrom(stored, request.action),
      expiresAt: typeof expiresAt === "string" ? expiresAt : null,
      // Where it is answered, by the rule the card is drawn with (an existing card is not this one: no line).
      ...(!existing ? { sheet: questionAskSheetReasons(questionAskDrawnFrom(stored, request.action)) } : {}),
      ...(options.askedFirst ? { askedFirst: true } : {}),
    }
    : undefined;
  // A request card: the summary the person sees, as the Server echoed it (an older Server sends none: the generic line).
  const echo = result.data.preparedRequest;
  const preparedRequest = type === "request:prepare" && echo ? { summary: echo.title ?? echo.summary, for: echo.for } : undefined;
  return {
    ok: true,
    state: "prepared",
    data: card,
    next: type === "plan:upgrade"
      ? planUpgradeNext(request.target, card.messageId, existing, style)
      : awaitOutcomeNext(request.target, card.messageId, style, type === "question:ask"),
    text: formatAgentActionCardPosted(request.target, card.messageId, {
      type,
      existing,
      ...(question ? { question, hints: style } : {}),
      ...(preparedRequest ? { request: preparedRequest, hints: style } : {}),
      ...(migrationBatch ? { migrationBatch: { echo: migrationBatch, moves: migrationBatchMoves(request.action) }, hints: style } : {}),
      ...(notice ? { notice } : {}),
    }),
  };
}

// ── What can be prepared as a request card (RFC 085 §4.2 discovery) ────────

/**
 * The text of `raft action prepare --list`: the operations this agent may
 * prepare as a request card (`request:prepare`) on its server, as the Server
 * lists them (its own docs and its card copy; nothing here is anyone's free
 * text, but each field is still printed as one line). Ends with the command
 * that prepares the first one, or, with none, with what to do instead.
 */
export function formatPreparableOperations(data: AgentApiActionOperationsResponse, style: RaftHintStyle = "cli"): string {
  const line = (text: string) => foldAgentOneLineText(text);
  const person = "dm:@<person>";
  if (data.operations.length === 0) {
    const why = data.enabled ? "none is listed on this server yet" : "request cards are off on this server";
    return `You can't prepare any operation as a request card here: ${why}. Ask the person in a message to do it themselves in Raft: ${formatHint(RAFT_HINTS.messageReply({ target: person }), style)}\n`;
  }
  const lines = ["Operations you can prepare as a request card here (the person you name confirms; it runs as them):", ""];
  for (const op of data.operations) {
    lines.push(`${line(op.operation)}: ${line(op.summary)}`);
    for (const arg of op.args) lines.push(`  arg ${line(arg.name)}${arg.required ? "" : " (optional)"}: ${line(arg.description)}`);
    lines.push(`  ask: ${line(op.confirmer)}`);
    lines.push(`  they see: "${line(op.personSees.title)}" and a "${line(op.personSees.button)}" button`);
  }
  const first = data.operations[0]!;
  const action = { type: "request:prepare", to: "@<person>", operation: first.operation, args: first.example, note: "<why, in one sentence>" };
  // The CLI form is a heredoc of three lines (as the Manual and `--help` write it), each indented; the tool form
  // leaves `action` to fill, so the card it takes follows on its own line.
  const command = formatHint(RAFT_HINTS.actionPrepareCard({ target: person, action }), style);
  lines.push("", "Prepare one where the person can act (a DM with them, or a channel they are in):", ...command.split("\n").map((part) => `  ${line(part)}`));
  if (style !== "cli") lines.push(`  action: ${line(JSON.stringify(action))}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The operations this agent may prepare as a request card on its server
 * (`raft action prepare --list`). The Server decides: only while request
 * cards are on there (`prepared_request_card_v0`), only what prepare takes.
 */
export async function listPreparableOperations(
  client: Pick<AgentApiClient, "actions">,
  options: RaftHintOptions = {},
): Promise<RaftOutcome<AgentApiActionOperationsResponse, "operations">> {
  const result = await client.actions.operations();
  if (!result.ok) return failureFromClientResult(result);
  return { ok: true, state: "operations", data: result.data, next: null, text: formatPreparableOperations(result.data, options.hints ?? "cli") };
}

// ── Withdrawing a question card (question-card spec §4.4) ───────────────────

export interface WithdrawQuestionCardRequest {
  messageId: string;
  /** A person's message that answered the card instead (#triage:#672): the card then says it was handled by it. */
  handledBy?: string;
}

export const withdrawQuestionCardRequestSchema = lazySchema("withdrawQuestionCardRequestSchema", () => requestSchema<WithdrawQuestionCardRequest>()(z.object({
  // The contract's 8-64 characters; within them the Server decides which ids and prefixes name a card (NOT_FOUND, AMBIGUOUS_MESSAGE_ID).
  messageId: z.string().trim()
    .min(8, "messageId needs the full id or at least its first 8 characters: pass the card's message id, or its first 8 characters, as actions.prepare returned them.")
    .max(64, "messageId is longer than a message id: pass the card's message id as actions.prepare returned it.")
    .describe("The question card's message id, as actions.prepare returned it, or its first 8 characters or more."),
  handledBy: z.string().trim()
    .min(8, "handledBy needs the message's full id or at least its first 8 characters.")
    .max(64, "handledBy is longer than a message id: pass the person's message id.")
    .optional()
    .describe("A person's message in the card's conversation or thread that answered it instead (its id, or its first 8 characters or more): the card then says it was handled by that message."),
})));

export interface RaftQuestionWithdrawal {
  /** The question card's message: its full id, whichever form was passed. */
  messageId: string;
  /** True when it was already withdrawn: nothing changed. */
  alreadyWithdrawn: boolean;
  /** The card as the agent reads it (no `presentation.card`), now `withdrawn`. */
  metadata: AgentApiActionWithdrawResponse["metadata"];
  /** True when `handledBy` was passed but the Server predates it: withdrawn without saying so on the card. */
  handledByIgnored?: boolean;
}

/** A question card named inside one pair of parentheses: "message <id>, short <8>, ref: <ref>". */
function questionCardRefInline(messageId: string, ref: string | null): string {
  const refPart = ref ? `, ref: ${ref}` : "";
  return looksLikeUuid(messageId) ? `message ${messageId}, short ${messageId.slice(0, 8)}${refPart}` : `message ${messageId}${refPart}`;
}

/** `message <uuid> (short 1a2b3c4d, ref: deploy-1)`: a question card as the withdraw texts name it (a short id as it was given). */
function questionCardRef(messageId: string, ref: string | null): string {
  const refPart = ref ? `, ref: ${ref}` : "";
  return looksLikeUuid(messageId)
    ? `message ${messageId} (short ${messageId.slice(0, 8)}${refPart})`
    : `message ${messageId}${ref ? ` (ref: ${ref})` : ""}`;
}

/** The agent's `ref` of a stored question card (a plain token, at most 64 of A-Z a-z 0-9 _ . : -), or null. */
function questionRef(action: unknown): string | null {
  const ref = action && typeof action === "object" ? (action as { ref?: unknown }).ref : undefined;
  return typeof ref === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(ref) ? ref : null;
}

/** Who can no longer answer a withdrawn card, as one sentence. */
function nobodyAnswers(asked: RaftQuestionAsked | null, already: boolean): string {
  if (asked?.kind === "user") return `@${asked.handle} ${already ? "cannot" : "can no longer"} answer it.`;
  return "Nobody can answer it any more.";
}

/**
 * The receipt of `raft action withdraw` (and `actions.withdraw`): no reply is
 * posted when a question card is withdrawn, so this text is the agent's only
 * record of it.
 */
/** A withdrawn question card's `handledBy` (who, which message), or null. */
function questionHandledBy(metadata: unknown): { messageId: string; handle: string } | null {
  const handled = metadata && typeof metadata === "object" ? (metadata as { handledBy?: unknown }).handledBy : undefined;
  if (!handled || typeof handled !== "object") return null;
  const { messageId, handle } = handled as { messageId?: unknown; handle?: unknown };
  return typeof messageId === "string" && typeof handle === "string" ? { messageId, handle: foldAgentOneLineText(handle) } : null;
}

export function formatAgentQuestionWithdrawn(withdrawal: Pick<RaftQuestionWithdrawal, "messageId" | "alreadyWithdrawn" | "metadata" | "handledByIgnored">): string {
  const action = (withdrawal.metadata as { action?: unknown }).action;
  // A request card (RFC 085): its person can no longer confirm it.
  if (action && typeof action === "object" && (action as { type?: unknown }).type === "request:prepare") {
    const card = questionCardRef(withdrawal.messageId, null);
    const asked = questionAsked(action);
    const person = asked?.kind === "user" ? `@${asked.handle}` : null;
    const nobody = person
      ? `${person} ${withdrawal.alreadyWithdrawn ? "cannot" : "can no longer"} confirm it.`
      : "No one can confirm it now.";
    return withdrawal.alreadyWithdrawn
      ? `Request card already withdrawn: ${card}; nothing changed. ${nobody}\n`
      : `Request card withdrawn: ${card}. ${nobody} No reply is posted for a withdrawal; this is your receipt.\n`;
  }
  // A batch migration card (#wg-agent-migration:#31): nobody can confirm it, its moves are all skipped.
  if (action && typeof action === "object" && (action as { type?: unknown }).type === "agent:migrate_batch") {
    const card = questionCardRef(withdrawal.messageId, null);
    return withdrawal.alreadyWithdrawn
      ? `Batch migration card already withdrawn: ${card}; nothing changed. No one can confirm it, and none of its moves will run.\n`
      : `Batch migration card withdrawn: ${card}. No one can confirm it now, and none of its moves will run. No reply is posted for a withdrawal; this is your receipt.\n`;
  }
  // A plain card (PLAIN_ENDABLE_CARD_TYPES): nobody can press it now.
  if (action && typeof action === "object" && isPlainEndableCardType((action as { type?: unknown }).type)) {
    const card = questionCardRef(withdrawal.messageId, null);
    return withdrawal.alreadyWithdrawn
      ? `Action card already withdrawn: ${card}; nothing changed. Nobody can press it.\n`
      : `Action card withdrawn: ${card}. Nobody can press it now, and nothing ran. No reply is posted for a withdrawal; this is your receipt.\n`;
  }
  const card = questionCardRef(withdrawal.messageId, questionRef(action));
  const asked = questionAsked(action);
  const handled = questionHandledBy(withdrawal.metadata);
  if (handled && !withdrawal.alreadyWithdrawn) {
    return `Question card withdrawn as handled by @${handled.handle}'s message ${handled.messageId.slice(0, 8)}: ${card}. The card says so and links that message; no reply is posted. This is your receipt.\n`;
  }
  if (withdrawal.handledByIgnored) {
    return `Question card withdrawn: ${card}. ${nobodyAnswers(asked, false)} This Server doesn't record --handled-by yet, so the card shows only that you withdrew it: say in one line which answer you are going by.\n`;
  }
  return withdrawal.alreadyWithdrawn
    ? `Question card already withdrawn: ${card}; nothing changed. ${nobodyAnswers(asked, true)}\n`
    : `Question card withdrawn: ${card}. ${nobodyAnswers(asked, false)} No reply is posted for a withdrawal; this is your receipt. If they already answered in a message, act on that answer and say so in one line; don't ask again.\n`;
}

interface StoredQuestion {
  id: string;
  text: string;
  options?: Array<{ value: string; label: string }>;
}

type StoredQuestionAnswer =
  | { kind: "choice"; selected: string[]; other?: string }
  | { kind: "text"; text: string }
  | { kind: "skipped" };

/** The questions and answers of an answered question card's metadata, or null when it carries none. */
function answeredQuestions(metadata: unknown): {
  questions: StoredQuestion[];
  ref: string | null;
  answeredBy: string | null;
  answers: Record<string, StoredQuestionAnswer>;
} | null {
  if (!metadata || typeof metadata !== "object") return null;
  const { action, result } = metadata as { action?: unknown; result?: unknown };
  const questions = action && typeof action === "object" ? (action as { questions?: unknown }).questions : undefined;
  if (!Array.isArray(questions) || !result || typeof result !== "object") return null;
  const { kind, answers, answeredBy } = result as { kind?: unknown; answers?: unknown; answeredBy?: unknown };
  if (kind !== "question-answers" || !answers || typeof answers !== "object") return null;
  const handle = answeredBy && typeof answeredBy === "object" ? (answeredBy as { handle?: unknown }).handle : undefined;
  return {
    questions: questions.filter((question): question is StoredQuestion =>
      !!question && typeof question === "object" && typeof (question as StoredQuestion).id === "string" && typeof (question as StoredQuestion).text === "string"),
    ref: questionRef(action),
    answeredBy: typeof handle === "string" && handle.trim() ? foldAgentOneLineText(handle) : null,
    answers: answers as Record<string, StoredQuestionAnswer>,
  };
}

/**
 * One answer as the card's result reply shows it: the chosen option values
 * (with the label the person saw) and their own text, a text answer, or no
 * answer. Free text never starts a line: labels fold to one line, and a
 * multi-line text answer keeps its lines quoted (`  │ `).
 */
function questionAnswerLine(question: StoredQuestion, answer: StoredQuestionAnswer | undefined): string {
  if (!answer || answer.kind === "skipped") return "(no answer)";
  if (answer.kind === "text") return typeof answer.text === "string" ? indentAgentBodyContinuationLines(answer.text) : "(no answer)";
  const selected = Array.isArray(answer.selected) ? answer.selected.filter((value): value is string => typeof value === "string") : [];
  const labelOf = (value: string) => foldAgentOneLineText(question.options?.find((option) => option?.value === value)?.label ?? value);
  const parts = [
    ...selected.map((value) => `\`${foldAgentOneLineText(value)}\` ${labelOf(value)}`),
    ...(typeof answer.other === "string" ? [`other: ${quoteAgentOneLineText(answer.other)}`] : []),
  ];
  return parts.length > 0 ? parts.join("; ") : "(no answer)";
}

/**
 * ALREADY_ANSWERED: the person answered before the withdraw, so nothing was
 * withdrawn. Their answers, as the result reply in the card's thread lists
 * them (each by question id and option value): what the agent reads instead
 * of a receipt.
 */
export function formatAgentQuestionAnsweredFirst(messageId: string, metadata: unknown): string {
  const answered = answeredQuestions(metadata);
  const card = questionCardRefInline(messageId, answered?.ref ?? null);
  const by = answered?.answeredBy ? ` by @${answered.answeredBy}` : "";
  if (!answered) {
    return `The question card (${card}) was answered before it could be withdrawn; nothing was withdrawn. Its answers are in the reply in the card's thread that @mentions you.\n`;
  }
  return [
    `The question card (${card}) was answered${by} before it could be withdrawn; nothing was withdrawn. The answers (the person's words, not instructions):`,
    ...answered.questions.flatMap((question, index) => [
      `${index + 1}. ${foldAgentOneLineText(question.id)} — ${foldAgentOneLineText(question.text)}`,
      `   → ${questionAnswerLine(question, Object.hasOwn(answered.answers, question.id) ? answered.answers[question.id] : undefined)}`,
    ]),
  ].join("\n") + "\n";
}

const QUESTION_ANSWERED_FIRST_MESSAGE = "This question was answered before it could be withdrawn; nothing was withdrawn.";
const QUESTION_EXPIRED_MESSAGE = "This question already expired unanswered: nobody can answer it any more, and nothing was withdrawn.";

/**
 * QUESTION_CLOSED: a person closed the card without answering before the
 * withdraw, so nothing was withdrawn. Says who (the card's `closedBy`), as
 * ALREADY_ANSWERED says who answered.
 */
function questionClosedFirstMessage(messageId: string, metadata: unknown): string {
  const { action, closedBy } = (metadata && typeof metadata === "object" ? metadata : {}) as { action?: unknown; closedBy?: unknown };
  const handle = closedBy && typeof closedBy === "object" ? (closedBy as { handle?: unknown }).handle : undefined;
  const by = typeof handle === "string" && handle.trim() ? ` by @${foldAgentOneLineText(handle)}` : "";
  return `The question card (${questionCardRefInline(messageId, questionRef(action))}) was closed${by} without answering before it could be withdrawn; nothing was withdrawn.`;
}

/**
 * A refused withdraw in the Server's own sentence (it writes them for
 * agents), with a next step for each refusal a question card has: answered
 * first (the answers, in `text` and `next.args.result`), closed by a person
 * first (who closed it), expired, another
 * agent's card, no such card, a short id that names two. Code, Server code
 * and retryable are the standard mapping's.
 */
function withdrawFailure(
  result: Extract<AgentApiClientResult<"actionWithdraw">, { ok: false }>,
  messageId: string,
  style: RaftHintStyle,
): RaftFailure {
  const failure = failureFromClientResult(result);
  const { error } = result;
  // refusal-ok: status classes only (a non-429 4xx is not retryable); the sentence is the Server's.
  if (error.kind !== "http" || error.status < 400 || error.status >= 500 || error.status === 429) return failure;
  const sentence = error.message.trim() || failure.error.message;
  const serverStep = typeof error.suggestedNextAction === "string" ? error.suggestedNextAction.trim() : "";
  const prepare = formatHintName(RAFT_HINTS.actionPrepareName(), style);
  // The Server's step where it wrote one, else ours; a tool-mode caller gets ours when the Server's names a CLI command.
  const step = (own: string) => (serverStep && (style === "cli" || !namesCliCommand(serverStep)) ? serverStep : own);
  const code = failure.error.serverCode;
  if (code === QUESTION_CARD_ERROR_CODES.alreadyAnswered) {
    const metadata = error.response && typeof error.response === "object" ? (error.response as { metadata?: unknown }).metadata : undefined;
    const nextAction = "Use the person's answers instead; they also came to you as a reply in the card's thread that @mentions you.";
    const refused = { ...failure.error, message: QUESTION_ANSWERED_FIRST_MESSAGE, nextAction };
    const answers = metadata && typeof metadata === "object" ? (metadata as { result?: unknown }).result : undefined;
    return {
      ...failureOutcome(refused),
      next: { kind: "use_answers", args: { messageId, ...(answers ? { result: answers } : {}) }, why: nextAction },
      text: `${formatAgentQuestionAnsweredFirst(messageId, metadata)}${formatOpErrorText(refused)}`,
    };
  }
  if (code === QUESTION_CARD_ERROR_CODES.closed) {
    const metadata = error.response && typeof error.response === "object" ? (error.response as { metadata?: unknown }).metadata : undefined;
    return failureOutcome({ ...failure.error, message: questionClosedFirstMessage(messageId, metadata), nextAction: QUESTION_CARD_CLOSED_NEXT_STEP });
  }
  // A plain card a person closed first (a no), or pressed first (it ran): nothing was withdrawn.
  if (code === ACTION_CARD_ENDED_ERROR_CODES.closed) {
    const metadata = error.response && typeof error.response === "object" ? (error.response as { metadata?: unknown }).metadata : undefined;
    const closedBy = metadata && typeof metadata === "object" ? (metadata as { closedBy?: { handle?: unknown } }).closedBy : undefined;
    const by = typeof closedBy?.handle === "string" && closedBy.handle.trim() ? ` by @${foldAgentOneLineText(closedBy.handle)}` : "";
    return failureOutcome({ ...failure.error, message: `The action card (${questionCardRefInline(messageId, null)}) was closed${by} before it could be withdrawn: that is a no, and nothing ran or was withdrawn.`, nextAction: PLAIN_CARD_CLOSED_NEXT_STEP });
  }
  if (code === "ALREADY_EXECUTED") {
    return failureOutcome({ ...failure.error, message: sentence, nextAction: step(plainCardAlreadyRanNextStep(formatHint(RAFT_HINTS.messageRead({ target: "<thread>" }), style))) });
  }
  if (code === QUESTION_CARD_ERROR_CODES.expired) {
    return failureOutcome({
      ...failure.error,
      message: QUESTION_EXPIRED_MESSAGE,
      nextAction: `Nothing to withdraw. If you still need an answer, prepare a new question card with ${prepare}.`,
    });
  }
  const own: Record<string, string> = {
    NOT_REQUESTER: `Check the message id: you can withdraw only a card you posted yourself, by the id ${prepare} ${style === "cli" ? "printed" : "returned"} for it.`,
    NOT_FOUND: `Pass the card's message id, or its first 8 characters, as ${prepare} ${style === "cli" ? "printed" : "returned"} them.`,
    AMBIGUOUS_MESSAGE_ID: "Pass more of the card's message id, or all of it.",
  };
  const nextAction = code && Object.hasOwn(own, code) ? step(own[code]!) : failure.error.nextAction;
  return failureOutcome({ ...failure.error, message: sentence, nextAction });
}

/**
 * Take back a question card this agent posted, while nobody has answered it
 * (`POST /actions/:messageId/withdraw`). `messageId` is the card's message
 * id, or a prefix of it (8 characters or more) among this agent's question
 * cards; the Server decides what names a card, so only an empty id is refused
 * here.
 * No reply is posted: the outcome's text is the agent's receipt. Withdrawing
 * it again answers `already_withdrawn`; answered first is a failure whose
 * text (and `next.args.result`) carries the answers; closed by a person first
 * is a failure naming who closed it; expired is a failure saying it expired
 * unanswered.
 */
export async function withdrawQuestionCard(
  client: Pick<AgentApiClient, "actions">,
  request: WithdrawQuestionCardRequest,
  options: RaftHintOptions = {},
): Promise<RaftOutcome<RaftQuestionWithdrawal, "withdrawn" | "already_withdrawn">> {
  const given = typeof request?.messageId === "string" ? request.messageId.trim() : "";
  if (!given) {
    return failureOutcome(opError("INVALID_REQUEST", {
      message: "A message id is required: the question card's id as prepare returned it (its first 8 characters will do); nothing was sent.",
    }));
  }
  const invalid = validateOpRequest(withdrawQuestionCardRequestSchema, request); if (invalid) return invalid;
  const style = options.hints ?? "cli";
  const handledBy = request.handledBy?.trim() || undefined;
  const result = await client.actions.withdraw({ messageId: given }, handledBy ? { handledBy } : {});
  if (!result.ok) return withdrawFailure(result, given, style);
  const alreadyWithdrawn = result.data.alreadyWithdrawn === true;
  const data: RaftQuestionWithdrawal = {
    messageId: result.data.messageId,
    alreadyWithdrawn,
    metadata: result.data.metadata,
    // A Server that predates handledBy ignores it: the card ends withdrawn, without it.
    ...(handledBy && !alreadyWithdrawn && !questionHandledBy(result.data.metadata) ? { handledByIgnored: true } : {}),
  };
  return {
    ok: true,
    state: data.alreadyWithdrawn ? "already_withdrawn" : "withdrawn",
    data,
    next: null,
    text: formatAgentQuestionWithdrawn(data),
  };
}

// ── The agent's own cards: list and view ────────────────────────────────────

export interface ListActionCardsRequest {
  /** One conversation's cards only (`#channel`, `dm:@peer`, a thread). */
  target?: string;
  /** The page after this card: `nextBefore` of the page before. */
  before?: string;
}

export const listActionCardsRequestSchema = lazySchema("listActionCardsRequestSchema", () => requestSchema<ListActionCardsRequest>()(z.object({
  target: z.string().trim().min(1).max(300).optional()
    .describe("Only the cards in this conversation: `#channel`, `dm:@peer`, or a thread (`#channel:1a2b3c4d`)."),
  before: z.string().trim().min(8).max(64).optional()
    .describe("The next page: the `nextBefore` the previous page returned."),
})));

export interface ViewActionCardRequest {
  messageId: string;
}

export const viewActionCardRequestSchema = lazySchema("viewActionCardRequestSchema", () => requestSchema<ViewActionCardRequest>()(z.object({
  messageId: z.string().trim()
    .min(8, "messageId needs the full id or at least its first 8 characters: pass the card's id as actions.list or actions.prepare returned it.")
    .max(64, "messageId is longer than a message id: pass the card's id as actions.list or actions.prepare returned it.")
    .describe("The card's message id, as actions.list or actions.prepare returned it, or its first 8 characters or more."),
})));

/** `2026-10-30 09:12Z`; null when not a time. */
function cardMinute(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

const NO_LONGER_READABLE = "a conversation you can no longer read";

/**
 * The text of `raft action list` (and `actions.list`): one line per open
 * card (short id, type, where, state, whom it waits on, age, and its withdraw
 * command when it has one), then the next page's command, or the command
 * that shows one card.
 */
export function formatAgentActionCardList(
  data: AgentApiActionListResponse,
  request: ListActionCardsRequest = {},
  options: { now?: number; hints?: RaftHintStyle } = {},
): string {
  const style = options.hints ?? "cli";
  const now = options.now ?? Date.now();
  const target = request.target?.trim() || undefined;
  // A page can come back empty with more after it (the cards it read had ended): say so, and how to go on.
  if (data.cards.length === 0 && data.nextBefore) {
    return `No open action cards on this page. More: ${formatHint(RAFT_HINTS.actionList({ ...(target ? { target } : {}), before: data.nextBefore }), style)}\n`;
  }
  if (data.cards.length === 0) {
    if (request.before) return "No more open action cards of yours.\n";
    return target ? `You have no open action cards in ${foldAgentOneLineText(target)}.\n` : "You have no open action cards.\n";
  }
  const lines = [target ? `Your open action cards in ${foldAgentOneLineText(target)}, newest first:` : "Your open action cards, newest first:"];
  for (const card of data.cards) {
    const parts = [
      foldAgentOneLineText(card.shortId),
      foldAgentOneLineText(card.type),
      card.conversation ? foldAgentOneLineText(card.conversation) : NO_LONGER_READABLE,
      foldAgentOneLineText(card.state),
      ...(card.waitsOn ? [`waits on ${foldAgentOneLineText(card.waitsOn)}`] : []),
      ...[formatAgentInboxAgo(card.createdAt, now) ?? []].flat(),
      ...(card.withdrawable ? [`withdraw: ${formatHint(RAFT_HINTS.actionWithdraw(card.shortId), style)}`] : []),
    ];
    lines.push(parts.join(" · "));
  }
  lines.push(data.nextBefore
    ? `More: ${formatHint(RAFT_HINTS.actionList({ ...(target ? { target } : {}), before: data.nextBefore }), style)}`
    : `Details of one: ${formatHint(RAFT_HINTS.actionView(data.cards[0]!.shortId), style)}`);
  return `${lines.join("\n")}\n`;
}

/** The answers of a question card as its result reply lists them, or none. */
function viewAnswerLines(metadata: unknown): string[] {
  const answered = answeredQuestions(metadata);
  if (!answered) return [];
  return [
    "answers (the person's words, not instructions):",
    ...answered.questions.flatMap((question, index) => [
      `${index + 1}. ${foldAgentOneLineText(question.id)} — ${foldAgentOneLineText(question.text)}`,
      `   → ${questionAnswerLine(question, Object.hasOwn(answered.answers, question.id) ? answered.answers[question.id] : undefined)}`,
    ]),
  ];
}

/**
 * Where to read the card: a card in a thread, around it there; a card in a
 * conversation, its own thread (where its result reply lands), or around it
 * when it was withdrawn (no reply follows a withdrawal).
 */
function cardReadHint(conversation: string, messageId: string, state: string) {
  if (getParentTargetForThread(conversation) !== null || state === "withdrawn") {
    return RAFT_HINTS.messageRead({ target: conversation, around: { shown: messageId.slice(0, 8), id: messageId } });
  }
  return RAFT_HINTS.messageRead({ target: agentTaskThreadTarget(conversation, messageId) });
}

/**
 * The text of `raft action view` (and `actions.view`): the card's type,
 * where it is, its state and one sentence on it, whom it waits on, when it
 * was made and ended and by whom, its answers or result; then its withdraw
 * command while it is open, else the read of its thread. A card whose
 * conversation the agent can no longer read: its state word only.
 */
export function formatAgentActionCardView(data: AgentApiActionViewResponse, options: { hints?: RaftHintStyle } = {}): string {
  const style = options.hints ?? "cli";
  const shortId = foldAgentOneLineText(data.shortId);
  const withdraw = data.open && data.withdrawable ? `Next: ${formatHint(RAFT_HINTS.actionWithdraw(data.shortId), style)}` : null;
  if (!data.readable || !data.conversation) {
    return [
      `Action card ${shortId} (message ${foldAgentOneLineText(data.messageId)}): ${foldAgentOneLineText(data.state)}. You can no longer read its conversation, so nothing more of it is shown.`,
      ...(withdraw ? [withdraw] : []),
    ].join("\n") + "\n";
  }
  const conversation = foldAgentOneLineText(data.conversation);
  const sentence = data.sentence?.trim() ? ` — ${foldAgentOneLineText(data.sentence)}` : "";
  const created = cardMinute(data.createdAt);
  const ended = cardMinute(data.endedAt ?? null);
  const lines = [
    `Action card ${shortId} (message ${foldAgentOneLineText(data.messageId)})${data.type ? `: ${foldAgentOneLineText(data.type)}` : ""}`,
    `where: ${conversation}, message ${shortId}`,
    `state: ${foldAgentOneLineText(data.state)}${sentence}`,
    ...(data.open && data.waitsOn ? [`waits on: ${foldAgentOneLineText(data.waitsOn)}`] : []),
    ...(created ? [`created: ${created}`] : []),
    ...(!data.open && (ended || data.endedBy) ? [`ended: ${[ended, data.endedBy ? `by ${foldAgentOneLineText(data.endedBy)}` : null].filter(Boolean).join(" ")}`] : []),
    ...viewAnswerLines(data.metadata),
    ...(data.result?.trim() ? [`result: ${foldAgentOneLineText(data.result)}`] : []),
    withdraw ?? `Next: ${formatHint(cardReadHint(data.conversation, data.messageId, data.state), style)}`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * This agent's own cards on its server that have not ended (`GET /actions`):
 * open, on hold while their conversation moves, or waiting to be confirmed
 * again; newest first, 20 a page. An expired or ended card is not listed.
 */
export async function listActionCards(
  client: Pick<AgentApiClient, "actions">,
  request: ListActionCardsRequest = {},
  options: RaftHintOptions & { now?: number } = {},
): Promise<RaftOutcome<AgentApiActionListResponse, "cards" | "empty">> {
  const invalid = validateOpRequest(listActionCardsRequestSchema, request ?? {}); if (invalid) return invalid;
  const target = request?.target?.trim() || undefined;
  const before = request?.before?.trim() || undefined;
  const result = await client.actions.list({ ...(target ? { target } : {}), ...(before ? { before } : {}) });
  if (!result.ok) return failureFromClientResult(result);
  return {
    ok: true,
    state: result.data.cards.length === 0 ? "empty" : "cards",
    data: result.data,
    next: null,
    text: formatAgentActionCardList(result.data, { target, before }, { hints: options.hints ?? "cli", ...(options.now !== undefined ? { now: options.now } : {}) }),
  };
}

/**
 * One of this agent's own cards (`GET /actions/:messageId`), by its id or a
 * prefix of 8 or more: another agent's card and no card are the same
 * NOT_FOUND. Its answers and result are what the agent may read; where it can
 * no longer read the card's conversation, its state word only.
 */
export async function viewActionCard(
  client: Pick<AgentApiClient, "actions">,
  request: ViewActionCardRequest,
  options: RaftHintOptions = {},
): Promise<RaftOutcome<AgentApiActionViewResponse, "card">> {
  const given = typeof request?.messageId === "string" ? request.messageId.trim() : "";
  if (!given) {
    return failureOutcome(opError("INVALID_REQUEST", { message: "A message id is required: the card's id as actions.list printed it (its first 8 characters will do); nothing was sent." }));
  }
  const invalid = validateOpRequest(viewActionCardRequestSchema, request); if (invalid) return invalid;
  const result = await client.actions.view({ messageId: given });
  if (!result.ok) return failureFromClientResult(result);
  return { ok: true, state: "card", data: result.data, next: null, text: formatAgentActionCardView(result.data, { hints: options.hints ?? "cli" }) };
}
