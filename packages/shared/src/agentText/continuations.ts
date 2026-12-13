// What an agent reads when a command stops to ask it something (a
// continuation, shared/src/continuations) and when answering one is refused.
// Pure functions over content-free views: the CLI wraps them in its axSurface
// registrations (commands/continuation/_format.ts) and the SDK will print the
// same words. A view never carries the command's arguments, an answer's text
// or the journal: what to run again comes as `rerun`/`check` lines the
// command renders itself, with placeholders where its stdin content goes.
// Like the runtime it describes, not on the package root: imported as
// "@botiverse/raft-shared/src/agentText/continuations".

import type { AskOption, AskSpec, InvalidAnswerCategory } from "../continuations/index";
import { CONTINUATION_ANSWER_TOOL_NAME } from "../continuations/tool";
import { formatHintName, RAFT_HINTS } from "../agentOps/hint";
import { AGENT_BODY_CONTINUATION_PREFIX, replaceAgentLineBreaks } from "../agentMessageText";
import { RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { raftOneLineValue } from "./attachedFramesWrite";

/** Typed where a heredoc closes; the same delimiter `raft message send` teaches. */
const HEREDOC_DELIMITER = "RAFTMSG";

/** A paused continuation, as the agent is asked it. */
export interface ContinuationPausedView {
  id: string;
  ask: AskSpec;
  expiresAt: number;
}

/**
 * A refused answer, without content. `rerun` is the original command line and
 * `check` a command that shows whether it took effect; null when there is
 * none to give, and the text then says so in words alone. `mayHaveTakenEffect`:
 * part of the command (a step before its first question, an earlier
 * continuation's answer, or this one's own earlier run) may already have done
 * something, so the text gives `check`, never `rerun`.
 */
export type ContinuationRefusalView =
  | { code: "UNKNOWN"; id: string }
  | { code: "NOT_YOURS"; id: string }
  | { code: "EXPIRED"; id: string; createdAt: number; expiresAt: number; mayHaveTakenEffect: boolean; rerun: string | null; check: string | null }
  | { code: "RESULT_EXPIRED"; id: string; retentionMs: number; check: string | null }
  | {
    code: "PROGRAM_CHANGED" | "FORMAT_CHANGED" | "UNKNOWN_COMMAND" | "REPLAY_DIVERGED";
    id: string;
    mayHaveTakenEffect: boolean;
    rerun: string | null;
    check: string | null;
  }
  /** `choice`: the option key the agent typed, if any. */
  | { code: "INVALID_ANSWER"; id: string; category: InvalidAnswerCategory; ask: AskSpec; choice?: string }
  | { code: "ALREADY_ANSWERED"; id: string; previous: { choice?: string; withInput: boolean }; answeredAt: number | null }
  | { code: "IN_PROGRESS"; id: string }
  /**
   * The store failed (`read`: could not be read; `write`: could not be
   * saved). `id` is null when a command's first question could not be saved,
   * so there is no continuation yet. `mayHaveTakenEffect` unless it is
   * provable that no step ran: then `rerun` (a first question) or the same
   * `cont` again; else `check`.
   */
  | {
    code: "STORE_FAILED";
    id: string | null;
    operation: "read" | "write";
    mayHaveTakenEffect: boolean;
    rerun: string | null;
    check: string | null;
  };

/** HH:MM in UTC: the agent's clock may be anywhere, and the deadline is short. */
function utcClock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A lifetime in words: "10 minutes", "45 seconds", "24 hours". */
export function formatContinuationSpan(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 120 && minutes % 60 === 0) return plural(minutes / 60, "hour", "hours");
  if (minutes >= 1) return plural(minutes, "minute", "minutes");
  return plural(Math.max(1, Math.round(ms / 1_000)), "second", "seconds");
}

const indent = (text: string, by: string): string => text.split("\n").map((line) => (line ? `${by}${line}` : line)).join("\n");
/**
 * A preview's indent in the frames writing (RAFT_MESSAGE_FRAMES_WRITING): a
 * quoted line (`  │ …`, someone else's text under a line of Raft's) keeps its
 * own two spaces. Indented further it would no longer read as a content line.
 */
const indentPreview = (text: string, by: string): string => text.split("\n").map((line) => (line && !line.startsWith(AGENT_BODY_CONTINUATION_PREFIX) ? `${by}${line}` : line)).join("\n");

const heredoc = (command: string, by: string): string[] => [
  `${by}${command} <<'${HEREDOC_DELIMITER}'`,
  `${by}<your text>`,
  `${by}${HEREDOC_DELIMITER}`,
];

/** One option and the command that picks it, as listed under "Answer with one of these". */
function optionLines(id: string, key: string, option: AskOption): string[] {
  const under = " ".repeat(key.length + 4);
  if (typeof option === "string") return [`  ${key}) ${option}`, `${under}cont ${id} ${key}`];
  return [`  ${key}) ${option.label} (your text on stdin)`, ...heredoc(`cont ${id} ${key}`, under)];
}

function answerLines(id: string, ask: AskSpec): string[] {
  if (ask.options === undefined) return heredoc(`cont ${id}`, "  ");
  return Object.entries(ask.options).flatMap(([key, option]) => optionLines(id, key, option));
}

/**
 * How the paused text tells the agent to answer. `answerTool`: its launch
 * offers the daemon's answer tool (RAFT_CONTINUATION_TOOL), so the options are
 * listed once and one line names the tool, with `cont` as the shell fallback,
 * instead of a `cont` line per option. Absent or false: the `cont` lines.
 */
export interface ContinuationPausedOptions {
  answerTool?: boolean;
  /** The writing (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING). */
  frames?: boolean;
}

/** The options as a list, without commands: what the tool's one line refers to. */
function toolOptionLines(ask: AskSpec & { options: Record<string, AskOption> }): string[] {
  return Object.entries(ask.options).map(([key, option]) => (typeof option === "string" ? `  ${key}) ${option}` : `  ${key}) ${option.label} (your text)`));
}

/** The question, its preview, and every way to answer it. */
export function formatContinuationPaused(view: ContinuationPausedView, options: ContinuationPausedOptions = {}): string {
  const { id, ask } = view;
  const lines = [ask.question];
  const preview = ask.preview?.replace(/\n+$/, "");
  if (preview) lines.push((options.frames ?? RAFT_MESSAGE_FRAMES_WRITING) ? indentPreview(preview, "  ") : indent(preview, "  "));
  const where = `continuation ${id}, expires at ${utcClock(view.expiresAt)} UTC`;
  if (options.answerTool === true) {
    const tool = CONTINUATION_ANSWER_TOOL_NAME;
    if (ask.options === undefined) {
      lines.push(`Your text is the answer (${where}).`);
      lines.push(`Answer with the ${tool} tool (id ${id} and text); or in a shell: cont ${id}, your text on stdin`);
    } else {
      lines.push(`Choose one of these (${where}):`);
      lines.push(...toolOptionLines(ask));
      const takesText = Object.values(ask.options).some((option) => typeof option !== "string");
      lines.push(`Answer with the ${tool} tool (id ${id}, choice${takesText ? ", and text for an option that takes text" : ""}); or in a shell: cont ${id} <choice>${takesText ? " (text on stdin)" : ""}`);
    }
    if (ask.note) lines.push(ask.note);
    return lines.join("\n");
  }
  lines.push(ask.options === undefined ? `Answer with your text on stdin (${where}):` : `Answer with one of these (${where}):`);
  lines.push(...answerLines(id, ask));
  if (ask.note) lines.push(ask.note);
  return lines.join("\n");
}

/** A paragraph, then the command to run next (indented), or the paragraph closed when there is none. */
function thenRun(paragraph: string, command: string | null): string {
  return command === null ? `${paragraph}.` : `${paragraph}:\n${indent(command, "  ")}`;
}

function invalidAnswer(view: Extract<ContinuationRefusalView, { code: "INVALID_ANSWER" }>): string {
  const { id, ask, choice } = view;
  switch (view.category) {
    case "no_such_option": {
      const opening = choice === undefined ? `Continuation ${id} needs one of its options.` : `Continuation ${id} has no option "${choice}".`;
      const how = ask.options === undefined ? "Answer with your text on stdin:" : "Answer with one of these:";
      return [`${opening} ${how}`, ...answerLines(id, ask)].join("\n");
    }
    case "missing_input":
      if (choice === undefined || ask.options === undefined) {
        return [`Continuation ${id} needs your text on stdin:`, ...heredoc(`cont ${id}`, "  ")].join("\n");
      }
      return [`Option ${choice} needs your text on stdin:`, ...heredoc(`cont ${id} ${choice}`, "  ")].join("\n");
    case "unexpected_input":
      return `Option ${choice ?? ""} takes no text. Run it without stdin:\n  cont ${id} ${choice ?? ""}`;
  }
}

function alreadyAnswered(view: Extract<ContinuationRefusalView, { code: "ALREADY_ANSWERED" }>): string {
  const { id, previous } = view;
  const at = view.answeredAt === null ? "" : ` at ${utcClock(view.answeredAt)} UTC`;
  const choice = previous.choice;
  const given = choice === undefined ? "your text" : previous.withInput ? `"${choice}" and your text` : `"${choice}"`;
  const opening = `Continuation ${id} was already answered with ${given}${at}, so a different answer can't be applied.`;
  const command = choice === undefined ? `cont ${id}` : `cont ${id} ${choice}`;
  if (!previous.withInput) return `${opening} To get its result, run the same answer again: ${command}`;
  return [
    `${opening} To get its result, run the same answer again, with the same text on stdin:`,
    `  ${command} <<'${HEREDOC_DELIMITER}'`,
    "  <the same text>",
    `  ${HEREDOC_DELIMITER}`,
  ].join("\n");
}

/**
 * Whenever part of the command may have done something (an earlier answer, a
 * step before the first question, this continuation's own earlier run):
 * running it again could do it twice.
 */
const PART_MAY_HAVE_TAKEN_EFFECT = "Part of this command already ran and may have taken effect, so check before running anything again";

/** Why answering it did not work, and the next command; never the command's content. */
export function formatContinuationRefusal(view: ContinuationRefusalView): string {
  const { id } = view;
  switch (view.code) {
    case "UNKNOWN":
      return `No continuation ${id} here. Check the id in the output that gave it to you; a continuation can only be answered by the agent it was given to.`;
    case "NOT_YOURS":
      return `Continuation ${id} was given to another agent; only that agent can answer it.`;
    case "EXPIRED": {
      const expiredAt = `Continuation ${id} expired at ${utcClock(view.expiresAt)} UTC (${formatContinuationSpan(view.expiresAt - view.createdAt)} to answer); nothing after its question ran.`;
      return view.mayHaveTakenEffect
        ? thenRun(`${expiredAt} ${PART_MAY_HAVE_TAKEN_EFFECT}`, view.check)
        : thenRun(`${expiredAt} To start over, run the original command again`, view.rerun);
    }
    case "RESULT_EXPIRED":
      return thenRun(
        `The result of continuation ${id} is no longer kept (results are kept ${formatContinuationSpan(view.retentionMs)}). It may already have taken effect, so check before running anything again`,
        view.check,
      );
    case "PROGRAM_CHANGED":
    case "FORMAT_CHANGED":
    case "UNKNOWN_COMMAND":
    case "REPLAY_DIVERGED": {
      const why = view.code === "REPLAY_DIVERGED"
        ? `Continuation ${id} could not be resumed (the command changed while it waited)`
        : view.code === "UNKNOWN_COMMAND"
          // Same program and version, no such command: not "a different version".
          ? `Continuation ${id} can no longer be resumed by this raft CLI`
          : `Continuation ${id} was started by a different version of the raft CLI, so it can't be resumed safely`;
      return view.mayHaveTakenEffect
        ? thenRun(`${why}. ${PART_MAY_HAVE_TAKEN_EFFECT}`, view.check)
        : thenRun(`${why}; nothing after its question ran. Run the original command again`, view.rerun);
    }
    case "INVALID_ANSWER":
      return invalidAnswer(view);
    case "ALREADY_ANSWERED":
      return alreadyAnswered(view);
    case "IN_PROGRESS":
      return `Continuation ${id} is being answered right now. Wait a few seconds, then run the same command again to get its result.`;
    case "STORE_FAILED":
      return storeFailed(view);
  }
}

function storeFailed(view: Extract<ContinuationRefusalView, { code: "STORE_FAILED" }>): string {
  if (view.id === null) {
    return view.mayHaveTakenEffect
      ? thenRun("The command could not save its question on this computer; steps before it may already have taken effect. Check before running it again", view.check)
      : thenRun("The command could not save its question on this computer, so nothing was done. Run it again", view.rerun);
  }
  if (view.mayHaveTakenEffect) {
    return thenRun(`Continuation ${view.id} could not be saved on this computer, so its last step may already have taken effect. Check before running anything again`, view.check);
  }
  // Nothing ran in this call: the same `cont` again is safe (a run replays under the same idempotency keys).
  return `Continuation ${view.id} could not be ${view.operation === "read" ? "read" : "saved"} on this computer, so nothing was done this time. Run the same command again; if it keeps failing, report it.`;
}

/** A held send, as the continuation that asks instead of saving a draft has it. */
export interface HeldSendAskData {
  /** From renderAgentHoldPreview: what a hold for a card alone is about, or null for unread messages. */
  cardOnlyLead: string | null;
  preview: string;
  /** From renderAgentHoldPreview: no model-seen boundary, the latest window of a conversation this context has not shown (not "new messages"). */
  contextFirstTouch?: boolean;
  /** The server suggested sending anyway (the send was held 3 or more times), as `--send-draft --anyway` is offered today. */
  anywayOffered: boolean;
}

/**
 * The question a held `raft message send` asks when it keeps the message in
 * a continuation instead of a draft (the continuation pilot): don't send it
 * (first, as the held text puts sending nothing first), write a new one (text
 * on stdin), send it as it is, and, once the server suggests it, send anyway.
 */
export function heldSendContinuationAsk(target: string, held: HeldSendAskData): AskSpec {
  const lead = held.cardOnlyLead;
  return {
    question: lead
      ? `${lead.charAt(0).toUpperCase()}${lead.slice(1)} is not in your current context yet.`
      : held.contextFirstTouch
        ? `Your current context doesn't show the latest messages in ${raftOneLineValue(target)}.`
        : `New messages arrived in ${raftOneLineValue(target)} since you last read it.`,
    preview: held.preview,
    options: {
      a: lead
        ? "Don't send it: what's shown above makes it unnecessary"
        : "Don't send it: what's shown above already says it (for example, someone already answered), or makes it unnecessary",
      b: { label: "Write a new message", input: "stdin" },
      c: "Send your message as it is",
      ...(held.anywayOffered && !lead
        ? { d: held.contextFirstTouch ? "Send it anyway, without reading the messages shown" : "Send it anyway, without reading the new messages" }
        : {}),
    },
  };
}

/**
 * The question a top-level `raft message send` asks first, in the
 * continuation pilot, when this context read one of the target's threads
 * more recently than the target itself (the thread-target check, glimpse
 * G2-5): send it in that thread, at top level as given, or not at all.
 * Nothing was sent before it.
 */
export function threadTargetContinuationAsk(target: string, threadTarget: string): AskSpec {
  return {
    question: `You last read the thread ${raftOneLineValue(threadTarget)}, but this message goes to ${raftOneLineValue(target)} at top level.`,
    options: {
      a: `Send it in the thread you just read (${raftOneLineValue(threadTarget)})`,
      b: `Send it at top level as given (${raftOneLineValue(target)})`,
      c: "Don't send it",
    },
  };
}

/** One target a forward would show the messages to people or agents who can't see them now (from the Server's external-audience hold). */
export type ForwardAudienceAskTarget = {
  target: string;
  outsideSourceHumanCount: number;
  outsideSourceAgentCount: number;
  crossServer: boolean;
};

function countWords(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Who and where, in the words the external-audience hold uses ("3 people and
 * 1 agent in #general", "#partners, shared with another server"), one target
 * after another, separated by "; ".
 */
function forwardAudienceWhoWhere(targets: readonly ForwardAudienceAskTarget[]): string {
  return targets.map((entry) => {
    const who: string[] = [];
    if (entry.outsideSourceHumanCount > 0) who.push(countWords(entry.outsideSourceHumanCount, "person", "people"));
    if (entry.outsideSourceAgentCount > 0) who.push(countWords(entry.outsideSourceAgentCount, "agent", "agents"));
    const target = raftOneLineValue(entry.target);
    const count = who.length > 0 ? `${who.join(" and ")} in ${target}` : target;
    return entry.crossServer ? `${count}, shared with another server` : count;
  }).join("; ");
}

/**
 * The first question a `raft message forward` asks in the continuation pilot
 * when the Server held it because a target widens who can see the messages
 * (the external-audience hold): forward it (someone asked you to), or don't.
 * Asked before the unread question, never merged with it.
 */
export function forwardAudienceContinuationAsk(targets: readonly ForwardAudienceAskTarget[]): AskSpec {
  return {
    question: `Forwarding this shows it to people who can't see it now: ${forwardAudienceWhoWhere(targets)}.`,
    options: {
      a: "Forward it (someone asked you to)",
      b: "Don't forward it",
    },
  };
}

/** One target a forward was held for, with its held window as a held send's question shows it (renderAgentHoldPreview). */
export type HeldForwardAskTarget = {
  target: string;
  held: { cardOnlyLead: string | null; preview: string; contextFirstTouch?: boolean };
};

function listTargets(targets: readonly string[]): string {
  if (targets.length <= 1) return targets[0] ?? "";
  return `${targets.slice(0, -1).join(", ")} and ${targets[targets.length - 1]}`;
}

/**
 * The question a held `raft message forward` asks in the continuation pilot
 * when targets have messages this context has not read: the same question
 * and preview as a held send's for each target, then don't forward it (a,
 * first, as for a send) or forward it as it is (c; the letters are a held
 * send's). Asked after the audience question, never merged with it.
 */
export function heldForwardContinuationAsk(targets: readonly HeldForwardAskTarget[]): AskSpec {
  const names = listTargets(targets.map((entry) => raftOneLineValue(entry.target)));
  const allNew = targets.every((entry) => !entry.held.cardOnlyLead && !entry.held.contextFirstTouch);
  const only = targets.length === 1 ? targets[0] : undefined;
  return {
    // One target: a held send's question itself.
    question: only
      ? heldSendContinuationAsk(only.target, { ...only.held, anywayOffered: false }).question
      : allNew
        ? `New messages arrived in ${names} since you last read them.`
        : `Your current context doesn't show the latest messages in ${names}.`,
    // One target: its preview as a held send's. Several: each says which target it is.
    preview: targets.map((entry) => {
      const preview = entry.held.preview.replace(/\n+$/, "");
      return targets.length === 1 ? preview : `In ${raftOneLineValue(entry.target)}: ${preview}`;
    }).join("\n"),
    options: {
      a: "Don't forward it",
      c: "Forward it as is",
    },
  };
}

/** The verb a held task write's question names, per command (`unclaim` releases the task). */
export type HeldTaskWriteVerb = "create" | "claim" | "assign" | "unassign" | "release" | "update" | "amend";

const HELD_TASK_WRITE_DONE: Record<HeldTaskWriteVerb, string> = {
  create: "created",
  claim: "claimed",
  assign: "assigned",
  unassign: "unassigned",
  release: "released",
  update: "updated",
  amend: "amended",
};

/** What a held task write says when the agent answers "don't": by the command's own verb, and that nothing changed. */
export function heldTaskWriteNotDoneText(verb: HeldTaskWriteVerb): string {
  return `Not ${HELD_TASK_WRITE_DONE[verb]}: nothing was changed.`;
}

/** What a held task write's options name: the task by number (`task #7`), several (`tasks #7 and #8`), else "it". */
export type HeldTaskWriteObject = { name: string; several?: boolean };

/**
 * The question a held task write (`raft task create`, `claim`, `assign`,
 * `unassign`, `unclaim`, `update`, `amend`) asks in the continuation pilot:
 * a held send's question and preview for the conversation the write lands
 * in, opened with what was held ("Not assigned yet: new messages arrived in
 * #ops:#7 since you last read it."), then don't do it (a, first, as for a
 * send) or do it as given (c; the letters are a held send's), each naming the
 * task when `object` does, and the line for doing something else first.
 * Nothing was applied before it.
 */
export function heldTaskWriteContinuationAsk(target: string, held: Omit<HeldSendAskData, "anywayOffered">, verb: HeldTaskWriteVerb, object?: HeldTaskWriteObject): AskSpec {
  const send = heldSendContinuationAsk(target, { ...held, anywayOffered: false });
  return {
    question: `Not ${HELD_TASK_WRITE_DONE[verb]} yet: ${send.question.charAt(0).toLowerCase()}${send.question.slice(1)}`,
    preview: send.preview,
    note: "To do something else first, don't answer: nothing was changed.",
    options: {
      a: `Don't ${verb} ${object?.name ?? "it"}`,
      c: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${object?.several ? "them" : "it"} as given`,
    },
  };
}

/**
 * The question `raft task create` and `raft task claim` ask in the
 * continuation pilot the first time they run in a context, after printing the
 * command's guidance (ax/commandGuidance.ts), instead of asking the agent to
 * run the command again: don't run it (a), or run it as it is (c). The first
 * question of the same continuation as a held write's (`fresh#1` comes after
 * it). Nothing was sent before it.
 */
export function commandGuidanceContinuationAsk(): AskSpec {
  return {
    question: "Not run yet: the guidance above is new to this context. Read it first.",
    options: {
      a: "Don't run it",
      c: "Run it as is",
    },
  };
}

/**
 * The question `raft action prepare` asks in the continuation pilot before it
 * posts a question card that would be answered in a form behind an Answer
 * button for a reason the agent can avoid (a 4th question, a label too wide;
 * `reasons` from questionCardFormAskReasons, the receipt's own words): don't
 * post it (a) or post it as it is (c; a held send's letters). Nothing was
 * posted before it.
 */
export function questionCardFormContinuationAsk(reasons: string): AskSpec {
  return {
    question: `Not posted yet: this card would be answered in a form behind an Answer button, not with one tap, because ${reasons}.`,
    options: {
      a: "Don't post it (shorten it, or ask where the person is already working on this)",
      c: "Post it as it is",
    },
  };
}

/**
 * The question a `raft artifact push` the Server held asks in the
 * continuation pilot (409 UNSEEN_CHANGES, all the comments shown in full; or
 * SETTLED): the hold's first line as the question, the rest of it (the
 * comments shown, and the line that lists them again) as the preview, then
 * don't push (a) or push as is (c; a held send's letters), and the line for
 * changing the files first (a changed file fits neither option). Nothing was
 * pushed before it.
 */
export function heldArtifactPushContinuationAsk(held: { message: string; listAgain?: string | null }): AskSpec {
  const [question = "", ...rest] = held.message.split("\n");
  const preview = [...rest, ...(held.listAgain ? [held.listAgain] : [])].join("\n");
  return {
    question,
    ...(preview ? { preview } : {}),
    note: `To change your files first, don't answer: nothing was pushed, and your next \`${formatHintName(RAFT_HINTS.artifactPublishName())}\` starts fresh.`,
    options: {
      a: "Don't push",
      c: "Push as is",
    },
  };
}

/**
 * The question a command that holds itself once (a new artifact with no page:
 * `raft artifact push`; an HTML or Markdown file: `raft attachment upload`)
 * asks in the continuation pilot instead of asking for the same command
 * again: the hold's own sentences as the question, the alternative's commands
 * (`alternatives`, the ones printed again after a) as the preview, then don't
 * do it (a) or do it anyway (c), and the line that says running the
 * alternative needs no answer. Nothing was sent before it.
 */
export function heldOnceContinuationAsk(message: string, verb: "push" | "upload", alternatives?: string | null): AskSpec {
  const preview = alternatives?.replace(/\n+$/, "");
  return {
    question: message,
    ...(preview ? { preview, note: `If you run those instead, this question needs no answer: nothing was ${verb === "push" ? "pushed" : "uploaded"}.` } : {}),
    options: {
      a: `Don't ${verb}`,
      c: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} it anyway`,
    },
  };
}

/** What a command that asked before pushing or uploading says when a file changed after the question: nothing was sent. */
export function changedAfterQuestionText(file: string, command: "artifact push" | "attachment upload"): string {
  const name = formatHintName(command === "artifact push" ? RAFT_HINTS.artifactPublishName() : RAFT_HINTS.attachmentUploadName());
  // The file's name is the file system's: on one line.
  return `Not ${command === "artifact push" ? "pushed" : "uploaded"}: ${replaceAgentLineBreaks(file, " ")} changed after the question. Run ${name} again.`;
}

/**
 * A held `raft attachment upload`'s line in place of a check command (printed
 * after "check before running anything again:" once its upload step may have
 * run): an upload posts nothing, so no read shows whether it went through,
 * and running it again costs only a second attachment id.
 */
export function attachmentUploadNothingToCheckText(): string {
  return `An upload posts nothing, so there is nothing to check: running ${formatHintName(RAFT_HINTS.attachmentUploadName())} again only makes another attachment id.`;
}
