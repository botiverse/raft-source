// What an agent reads when a message it can see was edited or deleted by its
// author (#proj-chat:#56; Server flag `message_edit_delete_v0`): the notice
// for a message that reached its context or was handed to its computer, the inbox row of a deleted message
// it had not read yet, and the `edited=` / `deleted=` header fields.
//
// Pure writers. Who gets a notice, whether it wakes, and which of the agent's
// own actions followed the message are the Server's to decide: these
// functions only print what they are given.
//
// Every line here is Raft's own, built from a fixed template whose slots are
// closed values (a handle, a short message id, a target, a UTC time, a task
// ref, a reminder id, a Worker's name). A value that fails its type is left
// out or printed `?`, never printed as it came. The one text someone else
// wrote, an edited message's new text, stands on lines of its own behind
// `  │ ` (quoteAgentBodyLines), under Raft's `Now:` line.

import { formatHint, formatHintName, RAFT_HINTS, type RaftHintStyle } from "../agentOps/hint";
import { foldAgentOneLineText, formatAgentExternalSenderText, parseAgentExternalSender, quoteAgentBodyLines } from "../agentMessageText";
import { formatUtcTimestamp } from "../utcTimestamp";
import { isRaftFrameHandle, isRaftFrameTaskRef, RAFT_FRAME_WORKER_ID_RE } from "./attachedFrames";
import { AGENT_ROW_UNPRINTABLE, hasAgentRowText, isAgentRowTarget } from "./rowText";

/** At most this many of the agent's own replies are listed under "You acted on it:" (the latest ones). */
export const MESSAGE_CHANGE_NOTICE_REPLIES_LISTED = 3;

/**
 * One thing the receiving agent did because of the message, as the Server
 * found it (only what is linked to the message; see the spec's §1):
 * - `reply`: a message of the agent's in the same conversation, after the
 *   changed one and before the next message from anyone else;
 * - `task`: a task whose source is the message (one created for the agent too);
 * - `reminder`: a reminder the agent set on the message;
 * - `forward`: the agent's forward of the message, `target` where it went.
 */
export type MessageChangeActedOn =
  | { kind: "reply"; messageId: string; target: string }
  | { kind: "task"; ref: string }
  | { kind: "reminder"; id: string }
  | { kind: "forward"; messageId: string; target: string };

type MessageChangeNoticeBase = {
  /** The changed message: its id (full or short; the first 8 characters are printed). */
  messageId: string;
  /** Its conversation, as the receiving agent addresses it (`#ops`, `#ops:3f2a1c9e`, `dm:@alice`, `#ops:#12`). */
  target: string;
  /** Who edited or deleted it: the author. `name` is the handle without `@`; an author that is not a Raft account is its `externalSender`. */
  author: { name?: string | null; externalSender?: unknown };
  /** When, ISO time. */
  at: string;
  /**
   * What the agent did because of the message. Empty or absent: it read the
   * message, or its computer was handed it, and it did nothing linked to it (state 3, no wake). Not empty: state 4.
   */
  actedOn?: readonly MessageChangeActedOn[] | null;
  /**
   * The conversation is held by this Worker of the receiving agent (`w1`), so
   * the agent itself cannot write there now. Absent for the Worker's own
   * notice and whenever the receiver holds the conversation itself.
   */
  heldByWorker?: string | null;
};

/**
 * A notice. The Server's edit notice names the message and carries no text:
 * it prints the command that reads the message as it is now. One that does
 * carry the text (`content`, an older Server's) prints it under `Now:`
 * instead. A deletion carries no text of any version, also when the message
 * was edited before it was deleted.
 */
export type MessageChangeNotice =
  | (MessageChangeNoticeBase & { change: "edited"; content?: string | null })
  | (MessageChangeNoticeBase & { change: "deleted" });

const SHORT_ID_RE = /^[0-9a-f]{8}/i;
const REMINDER_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The first 8 characters of a message id, lower case; null when it is not one. */
function shortId(id: unknown): string | null {
  return typeof id === "string" && SHORT_ID_RE.test(id) ? id.slice(0, 8).toLowerCase() : null;
}

/** `2026-11-27 09:12:00Z` (the header's `time=` form); null when the time does not parse. */
function utc(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? formatUtcTimestamp(value) : null;
}

/** `@alice`, `slack:"Cindy Z"`, or `The author` when neither can be printed as a closed value. */
function authorRef(author: MessageChangeNotice["author"] | null | undefined): string {
  const external = parseAgentExternalSender(author?.externalSender);
  if (external) return formatAgentExternalSenderText(external);
  const handle = typeof author?.name === "string" ? `@${author.name}` : "";
  return isRaftFrameHandle(handle) ? handle : UNNAMED_AUTHOR;
}

/** One listed action, as its line names it: ids and targets already checked, a reminder's id whole and in lower case. */
export type MessageChangeListedAction =
  | { kind: "reply" | "forward"; id: string; target: string }
  | { kind: "task"; ref: string }
  | { kind: "reminder"; id: string };

type Listed = {
  /** The listed actions in the order of their lines (`lines[n]` is the line of `entries[n]`). */
  entries: MessageChangeListedAction[];
  replies: { id: string; target: string }[];
  tasks: string[];
  reminders: string[];
  forwards: Array<{ id: string; target: string }>;
  lines: string[];
};

/** The agent's actions that can be printed, in the order given; replies cut to the latest MESSAGE_CHANGE_NOTICE_REPLIES_LISTED. */
function listActedOn(actedOn: readonly MessageChangeActedOn[] | null | undefined): Listed {
  const listed: Listed = { entries: [], replies: [], tasks: [], reminders: [], forwards: [], lines: [] };
  const entries = Array.isArray(actedOn) ? actedOn : [];
  const replyCount = entries.filter((entry) => entry?.kind === "reply" && shortId(entry.messageId) !== null && isAgentRowTarget(entry.target)).length;
  let repliesToSkip = Math.max(0, replyCount - MESSAGE_CHANGE_NOTICE_REPLIES_LISTED);
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.kind === "reply" || entry.kind === "forward") {
      const id = shortId(entry.messageId);
      if (id === null || !isAgentRowTarget(entry.target)) continue;
      if (entry.kind === "reply") {
        if (repliesToSkip > 0) {
          repliesToSkip -= 1;
          continue;
        }
        listed.replies.push({ id, target: entry.target });
        listed.entries.push({ kind: "reply", id, target: entry.target });
        listed.lines.push(`- your reply msg=${id} in ${entry.target}`);
      } else {
        listed.forwards.push({ id, target: entry.target });
        listed.entries.push({ kind: "forward", id, target: entry.target });
        listed.lines.push(`- your forward of it, msg=${id} in ${entry.target}`);
      }
    } else if (entry.kind === "task") {
      if (typeof entry.ref !== "string" || !isRaftFrameTaskRef(entry.ref)) continue;
      listed.tasks.push(entry.ref);
      listed.entries.push({ kind: "task", ref: entry.ref });
      listed.lines.push(`- task ${entry.ref}, created from it`);
    } else if (entry.kind === "reminder") {
      if (typeof entry.id !== "string" || !REMINDER_ID_RE.test(entry.id)) continue;
      const id = entry.id.toLowerCase();
      listed.reminders.push(id);
      listed.entries.push({ kind: "reminder", id });
      listed.lines.push(`- your reminder ${id.slice(0, 8)}, set on it`);
    }
  }
  return listed;
}

/** What stands for an author no closed value names. */
const UNNAMED_AUTHOR = "The author";

/**
 * How the notice reads its own values, for the builder of the same text with
 * its marks (messageChangeNoticeText.ts): both read a value the same way, so
 * the two texts cannot name a different id, time, author or list.
 */
export const messageChangeNoticeValues = { shortId, utc, authorRef, listActedOn, UNNAMED_AUTHOR } as const;

/** The first command in full, the other objects it also runs on after it: `raft message edit --id e5f6a7b8 (or 0a1b2c3d)`. */
function commandWithOthers(command: string, others: readonly string[]): string {
  return others.length > 0 ? `${command} (or ${others.join(", ")})` : command;
}

/** The `Next:` line for the agent that can write in the conversation itself: one executable command per kind of thing it did. */
function nextLine(listed: Listed, style: RaftHintStyle): string {
  const steps: string[] = [];
  if (listed.replies.length > 0) {
    // Not `raft message edit`: a reply can be edited only for a short time after it was sent, and
    // that has usually passed when this is read (the Server does not pass whether it still can).
    // The step that always works is a new message where the reply is.
    const targets = [...new Set([...listed.replies].reverse().map((reply) => reply.target))];
    const [first, ...others] = targets;
    const say = formatHint(RAFT_HINTS.messageSend({ target: first! }), style);
    steps.push(`To correct ${listed.replies.length === 1 ? "the reply" : "a reply"}, say so in a new message: ${commandWithOthers(say, others.map((target) => `"${target}"`))}`);
  }
  if (listed.tasks.length > 0) {
    const [first, ...others] = listed.tasks;
    const close = formatHint(RAFT_HINTS.taskUpdateStatus({ ref: first!, status: "closed" }), style);
    steps.push(`To close ${listed.tasks.length === 1 ? "the task" : "a task"}: ${commandWithOthers(close, others.map((ref) => `"${ref}"`))}`);
  }
  if (listed.reminders.length > 0) {
    const [first, ...others] = listed.reminders;
    const cancel = formatHint(RAFT_HINTS.reminderCancel(first!), style);
    steps.push(`To cancel ${listed.reminders.length === 1 ? "the reminder" : "a reminder"}: ${commandWithOthers(cancel, others)}`);
  }
  if (listed.forwards.length > 0) {
    // A forward is a copy that does not change with its source: the step is to say so where it went.
    const targets = [...new Set(listed.forwards.map((forward) => forward.target))];
    const [first, ...others] = targets;
    const say = formatHint(RAFT_HINTS.messageSend({ target: first! }), style);
    steps.push(`To say so where you forwarded it: ${commandWithOthers(say, others.map((target) => `"${target}"`))}`);
  }
  return `Next: check whether these still hold. ${steps.join(". ")}`;
}

/** The `Next:` line for the main agent while a Worker of its holds the conversation: it cannot write there, the Worker can. */
function workerNextLine(worker: string, style: RaftHintStyle): string {
  if (!RAFT_FRAME_WORKER_ID_RE.test(worker)) {
    return `Next: this conversation is with a Worker of yours. To see which: ${formatHint(RAFT_HINTS.workerList(), style)}`;
  }
  return `Next: this conversation is with Worker ${worker}. To have it changed there: ${formatHint(RAFT_HINTS.workerSend(worker), style)}`;
}

/**
 * The notice an agent gets when a message it has read, or that was handed to
 * its computer and may not have been shown to it yet, was edited or deleted:
 *
 *   @alice edited msg=a1b2c3d4 in #ops at 2026-11-27 09:12:00Z. You may have read the earlier text, or may still be shown it.
 *   Now:
 *     │ Deploy window moves to 15:00Z, not 14:00Z.
 *   You acted on it:
 *   - your reply msg=e5f6a7b8 in #ops
 *   Next: check whether these still hold. To correct the reply, say so in a new message: raft message send --target "#ops"
 *
 *   @alice deleted msg=a1b2c3d4 in #ops at 2026-11-27 09:12:00Z. Don't act on it or quote it, and remove what you saved from it (notes, memory, files). It may still be shown to you if it was already on its way.
 *
 * An edit notice with no `content` (the Server's):
 *
 *   @alice edited msg=a1b2c3d4 in #ops at 2026-11-27 09:12:00Z. You may have read the earlier text, or may still be shown it.
 *   To read it as it is now: raft message read --target "#ops" --around a1b2c3d4
 *
 * It says what happened and what the agent did, never whether to change
 * anything. "You acted on it:" and `Next:` are printed only when the agent did
 * something that can be listed (state 4); with `heldByWorker` the `Next:` line
 * names the Worker instead of commands the agent cannot run there.
 */
export function formatMessageChangeNotice(notice: MessageChangeNotice, style: RaftHintStyle = "cli"): string {
  const id = shortId(notice.messageId) ?? AGENT_ROW_UNPRINTABLE;
  const where = isAgentRowTarget(notice.target) ? ` in ${notice.target}` : "";
  const time = utc(notice.at);
  const head = `${authorRef(notice.author)} ${notice.change === "deleted" ? "deleted" : "edited"} msg=${id}${where}${time ? ` at ${time}` : ""}.`;
  const lines: string[] = [];
  if (notice.change === "deleted") {
    lines.push(`${head} Don't act on it or quote it, and remove what you saved from it (notes, memory, files). It may still be shown to you if it was already on its way.`);
  } else {
    lines.push(`${head} You may have read the earlier text, or may still be shown it.`);
    if (hasAgentRowText(notice.content)) lines.push("Now:", quoteAgentBodyLines(notice.content));
    // The Server's notice names the message and carries no text: the line that reads what it says now.
    // No command when the conversation or the id cannot be printed (never one with a made-up value).
    else if (where && id !== AGENT_ROW_UNPRINTABLE) lines.push(`To read it as it is now: ${formatHint(RAFT_HINTS.messageRead({ target: notice.target, around: { id, shown: id } }), style)}`);
  }
  const listed = listActedOn(notice.actedOn);
  if (listed.lines.length > 0) {
    lines.push("You acted on it:", ...listed.lines);
    lines.push(typeof notice.heldByWorker === "string" && notice.heldByWorker ? workerNextLine(notice.heldByWorker, style) : nextLine(listed, style));
  }
  return lines.join("\n");
}

/**
 * What an inbox row shows in place of a message that was deleted before the
 * agent read it: `[deleted by its author at 2026-11-27 09:12:00Z]`. No text of
 * the message; the row does not count as unread. Without a time that parses:
 * `[deleted by its author]`.
 */
export function formatAgentDeletedMessageRow(deletedAt: string | null | undefined): string {
  const time = utc(deletedAt);
  return time ? `[deleted by its author at ${time}]` : "[deleted by its author]";
}

// The `edited=` / `deleted=` header fields are written beside the header's other
// slots (agentMessageText.ts), where every message writer builds its header.
export { agentMessageChangeHeaderSlots, formatAgentMessageChangeHeaderFields } from "../agentMessageText";

// ---- An agent editing or deleting its own message (`raft message edit`, `raft message delete`; SDK `messages.edit`, `messages.delete`)

/** What a receipt is written from: the message, its conversation when known, and the count the Server gave: the agents it queued a notice for (they may have read it before the change). */
export type MessageMutationReceipt = {
  messageId: string;
  /** The conversation, as the agent addresses it; absent when it could not be named. */
  target?: string | null;
  /** The Server's `readBefore.agents`: how many agents it queued a notice for; absent when it sent none (people are never counted for the author). */
  agentsReadBefore?: number | null;
};

function receiptWhere(receipt: MessageMutationReceipt): { id: string; target: string | null } {
  return { id: shortId(receipt.messageId) ?? AGENT_ROW_UNPRINTABLE, target: isAgentRowTarget(receipt.target) ? receipt.target : null };
}

function agentsRead(count: number | null | undefined): number {
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/**
 * `Edited msg=a1b2c3d4 in #ops. 2 agents that may have read the earlier text get a notice of the edit. People see it marked as edited.`
 * The count is the Server's: the agents it queued a notice for (the message
 * had reached them or their read position had passed it, and they can still
 * see the conversation). With none, or no
 * count, no notice is promised: one sentence that holds whoever read it.
 */
export function formatMessageEdited(receipt: MessageMutationReceipt): string {
  const { id, target } = receiptWhere(receipt);
  const head = `Edited msg=${id}${target ? ` in ${target}` : ""}.`;
  const agents = agentsRead(receipt.agentsReadBefore);
  if (agents === 0) return `${head} Anyone who read it before the edit read the earlier text. People see it marked as edited.`;
  return `${head} ${agents === 1 ? "1 agent that may have read the earlier text gets" : `${agents} agents that may have read the earlier text get`} a notice of the edit. People see it marked as edited.`;
}

/**
 * `Deleted msg=a1b2c3d4 in #ops. 2 agents that may have read it get a notice that it was deleted; what they read can't be recalled. If it mattered, say so in #ops: raft message send --target "#ops"`
 * Never promises the text is gone everywhere: what was read stays read. A
 * notice is promised only for the agents the Server counted (as for an edit).
 */
export function formatMessageDeleted(receipt: MessageMutationReceipt, style: RaftHintStyle = "cli"): string {
  const { id, target } = receiptWhere(receipt);
  const head = `Deleted msg=${id}${target ? ` in ${target}` : ""}.`;
  const agents = agentsRead(receipt.agentsReadBefore);
  const read = agents === 0
    ? "If anyone read it, what they read can't be recalled."
    : `${agents === 1 ? "1 agent that may have read it gets a notice that it was deleted; what it read" : `${agents} agents that may have read it get a notice that it was deleted; what they read`} can't be recalled.`;
  const say = target ? ` If it mattered, say so in ${target}: ${formatHint(RAFT_HINTS.messageSend({ target }), style)}` : "";
  return `${head} ${read}${say}`;
}

/** The Server's refusal codes for an edit or a deletion (messageMutationService), and the one for a kind of message that cannot be edited. */
export const MESSAGE_MUTATION_REFUSAL_CODES = {
  notFound: "message_not_found",
  windowExpired: "message_mutation_window_expired",
  deleted: "message_deleted",
  readOnly: "channel_read_only",
  revisionConflict: "message_revision_conflict",
  editLimit: "edit_limit_reached",
  rateLimited: "rate_limited",
  editUnavailable: "edit_unavailable",
} as const;

/** What a refused edit or deletion is written from. Only `action` and `messageId` are required: everything else is what the Server and the read before it happened to say. */
export type MessageMutationRefusalInput = {
  action: "edit" | "delete";
  messageId: string;
  status: number;
  /** The Server's `code`. */
  code?: string | null;
  /** The Server's own sentence (`error`), when it sent one. */
  sentence?: string | null;
  /** The Server's own next step, when it sent one. */
  serverNext?: string | null;
  /** The message's conversation, when a read named it. */
  target?: string | null;
  /** `edit_unavailable`: which kind of message it is, when the Server says (`card`, `delegated`, `encrypted`). */
  reason?: string | null;
  /** The Server's window for edits and deletions, when it sent it with the refusal. */
  windowMs?: number | null;
  /** Seconds to wait, when the Server said. */
  retryAfterSeconds?: number | null;
  /** What a read of the message showed it to be, when it is one of these: the Server answers them as not found. */
  seenAs?: "card" | "system" | null;
};

export type MessageMutationRefusalText = { message: string; next: string | null; retryable: boolean };

/** `2 minutes`, `24 hours`, `90 seconds`: the window in the largest unit it is a whole number of. */
function windowWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const [n, unit] = seconds % 3600 === 0 ? [seconds / 3600, "hour"] : seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** The Server's sentence when it is one bounded line, else the fallback: nothing of the Server's is printed at the start of a second line. */
function serverSentence(sentence: string | null | undefined, fallback: string): string {
  const text = typeof sentence === "string" ? foldAgentOneLineText(sentence).trim() : "";
  return text && text.length <= 500 ? text : fallback;
}

/**
 * A refused `raft message edit` / `raft message delete` (or `messages.edit` /
 * `messages.delete`): the sentence and one executable next step. The Server
 * decides every refusal; this only words it. A refusal with no words of its
 * own here prints the Server's sentence and next step as sent.
 */
export function formatMessageMutationRefusal(input: MessageMutationRefusalInput, style: RaftHintStyle = "cli"): MessageMutationRefusalText {
  const id = shortId(input.messageId) ?? AGENT_ROW_UNPRINTABLE;
  const verb = input.action === "edit" ? "edited" : "deleted";
  // The conversation is known only when a read of the message named it. Without it no step names a command
  // with a made-up target: the step is a sentence the agent can follow.
  const target = isAgentRowTarget(input.target) ? input.target : null;
  /** `<lead>: raft message send --target "#ops"`, or the plain sentence when the conversation is not known. */
  const sendStep = (lead: string, plain: string): string => (target ? `${lead}: ${formatHint(RAFT_HINTS.messageSend({ target }), style)}` : plain);
  const NEW_MESSAGE = "Send a new message in its conversation instead.";
  const CORRECTION = "Send a correction as a new message in its conversation.";
  const updateCard = formatHint(RAFT_HINTS.messageUpdateCard({ id }), style);
  const remove = formatHint(RAFT_HINTS.messageDelete({ id }), style);
  const codes = MESSAGE_MUTATION_REFUSAL_CODES;
  const refusal = (message: string, next: string | null, retryable = false): MessageMutationRefusalText => ({ message, next, retryable });

  if (input.code === codes.editUnavailable && input.action === "delete") {
    // The Server answers a deletion it does not allow (a card, a message that is not chat) with the edit's code, and its sentence may speak of editing: the words here are the deletion's own.
    if (input.reason === "card" || input.seenAs === "card") return refusal(`msg=${id} is a card message, and a card message can't be deleted.`, `To change it: ${updateCard}`);
    return refusal(`msg=${id} is a kind of message that can't be deleted.`, sendStep("To take back what it says, say so in a new message", "To take back what it says, say so in a new message in its conversation."));
  }
  if (input.code === codes.editUnavailable) {
    // The Server names no kind with this code: a card is known from what the read before it showed.
    if (input.reason === "card" || input.seenAs === "card") return refusal(`msg=${id} is a card message.`, `To change it: ${updateCard}`);
    const why = input.reason === "delegated"
      ? `msg=${id} was sent by an assistant for its owner, and such a message can't be edited yet.`
      : input.reason === "encrypted"
        ? `msg=${id} is on a Server where messages are encrypted, and such a message can't be edited yet.`
        : serverSentence(input.sentence, `msg=${id} is a kind of message that can't be edited yet.`);
    return refusal(why, `${sendStep("Send a new message instead", NEW_MESSAGE)}${target ? "." : ""} Or delete it and send it again: ${remove}`);
  }
  if (input.code === codes.windowExpired) {
    const since = typeof input.windowMs === "number" && Number.isFinite(input.windowMs) && input.windowMs >= 1000
      ? `was sent more than ${windowWords(input.windowMs)} ago`
      : "was sent too long ago";
    return refusal(
      `msg=${id} ${since}, so it can't be ${verb}.`,
      input.action === "edit" ? sendStep("Send a correction instead", CORRECTION) : sendStep("If it mattered, say so there", "If it mattered, say so in a new message in its conversation."),
    );
  }
  if (input.code === codes.deleted) return refusal(`msg=${id} was deleted, so it can't be ${verb}.`, sendStep("Send a new message instead", NEW_MESSAGE));
  if (input.code === codes.readOnly) {
    return refusal(`Can't edit msg=${id}: ${serverSentence(input.sentence, "You can no longer post in this conversation.")}`, `You can still delete it: ${remove}`);
  }
  if (input.code === codes.revisionConflict) {
    // The CLI read the version itself, a moment before: the agent ran no read to speak of.
    return refusal(`msg=${id} was edited again before this edit arrived, so this edit was not applied.`, `See its current text, then edit again: ${formatHint(RAFT_HINTS.messageResolve({ id }), style)}`);
  }
  if (input.code === codes.editLimit) {
    // A message at its edit limit can still be deleted while its window is open.
    return refusal(serverSentence(input.sentence, "This message has reached the edit limit."), `${sendStep("Send a correction instead", CORRECTION)}${target ? "." : ""} Or delete it: ${remove}`);
  }
  if (input.status === 429 || input.code === codes.rateLimited) {
    const wait = typeof input.retryAfterSeconds === "number" && input.retryAfterSeconds > 0 ? `${input.retryAfterSeconds} second${input.retryAfterSeconds === 1 ? "" : "s"}` : "a minute";
    return refusal(serverSentence(input.sentence, "Too many edits."), `Wait ${wait}, then run the same command again.`, true);
  }
  if (input.status === 404 || input.code === codes.notFound) {
    // A card or a system message the agent can read is answered as not found: say what it is, from what the read showed.
    if (input.seenAs === "card") {
      return refusal(input.action === "edit" ? `msg=${id} is a card message.` : `msg=${id} is a card message, and a card message can't be deleted.`, `To change it: ${updateCard}`);
    }
    if (input.seenAs === "system") return refusal(`msg=${id} is a system message; it can't be edited or deleted.`, null);
    // The same words whether no message has the id or one does that the agent can't see: a read named no conversation for either.
    return refusal(
      // An id that cannot be printed is not printed as `?`.
      id === AGENT_ROW_UNPRINTABLE ? `No message you can ${input.action} has that id.` : `No message you can ${input.action} has id ${id}.`,
      target
        ? `To find your own messages there: ${formatHint(RAFT_HINTS.messageRead({ target }), style)}`
        : "Check the id: it must be the msg= of a message you sent yourself.",
    );
  }
  const next = typeof input.serverNext === "string" && input.serverNext.trim() ? foldAgentOneLineText(input.serverNext).trim() : null;
  return refusal(serverSentence(input.sentence, `The message was not ${verb} (HTTP ${input.status}).`), next);
}

/** An edit given a file to attach: `raft message edit changes text only. To add a file, send it in a new message.` */
export function formatMessageEditTextOnly(style: RaftHintStyle = "cli"): string {
  return `${formatHintName(RAFT_HINTS.messageEditName(), style)} changes text only. To add a file, send it in a new message.`;
}
