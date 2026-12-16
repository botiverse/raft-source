// Worker v1: every agent-facing line the daemon's proxy says about Workers
// (the inbox "with" row is the CLI's, commands/inbox/_format.ts),
// copied verbatim from the reviewed surfaces page (drafts/worker-v1-surfaces,
// Sage's review) with only the object, the parent's handle and the Worker's
// name substituted. Sage reviews these exact strings: change them only with
// the page.
//
// A refusal is the text the CLI prints after `Error: `: its sentence, and the
// `Next:` line where the page has one, in one string (the proxy's `error`,
// code `worker_scope_refused`, which the CLI prints as it is, with no code).

import { quoteAgentOneLineText, workerHandedBackClause, workerOneLine as one } from "@botiverse/raft-shared";

/** The Worker posted outside its object. `outside`: what it tried to post in. */

/** A `raft worker send|stop|list` argument: a Worker's name (`w1`) bare (Sage, #22 part 7), a conversation quoted. */
function workerArg(value: string): string {
  return /^w[1-9][0-9]*$/u.test(value) ? value : `"${one(value)}"`;
}

export function workerOutOfScopePostText(object: string, outside: string, parentHandle: string, also: readonly string[] = []): string {
  return (also.length > 0
    ? `You can post only in ${one(object)} and, from --also, in ${also.map(one).join(", ")}. ${one(outside)} is outside them.\n`
    : `You can only post in ${one(object)} while it is delegated to you. ${one(outside)} is outside it.\n`)
    + outOfScopePostNext(outside, parentHandle);
}

function outOfScopePostNext(outside: string, parentHandle: string): string {
  return `Next: ask @${one(parentHandle)}: raft worker report --kind needs_parent, saying what you would post in ${one(outside)} and why (text on stdin).`;
}

/**
 * A question card, an artifact or an attachment aimed at a conversation in the
 * Worker's `--also` (Sage's line): `--also` grants messages only. `target`: as
 * the Worker wrote it. The Next line is the post refusal's.
 */
export function workerAlsoNotCardsText(target: string, parentHandle: string): string {
  return `--also lets you send messages in ${one(target)}, not question cards, artifacts or attachments.\n`
    + `Next: ask @${one(parentHandle)}: raft worker report --kind needs_parent, saying what you would post in ${one(target)} and why (text on stdin).`;
}

/** The Worker read outside its object. `outside`: what it tried to read. */
export function workerOutOfScopeReadText(object: string, outside: string, parentHandle: string): string {
  return `You can only read ${one(object)} while it is delegated to you. ${one(outside)} is outside it.\n` + OUT_OF_SCOPE_READ_NEXT;
}

const OUT_OF_SCOPE_READ_NEXT = "Next: if someone here asked you for something there, raft worker report --kind out_of_scope, quoting them; if you need what is there for your own work, raft worker report --kind needs_parent.";

/** The Worker read a conversation it was given with `--also` (posting only). */
export function workerAlsoReadText(target: string, parentHandle: string): string {
  return `${one(target)} was given to you with --also for posting only: you can't read it.\n`
    + `Next: if you need what is there, ask @${one(parentHandle)}: raft worker report --kind needs_parent, saying what you need and why (text on stdin).`;
}

export function workerReminderText(): string {
  return "raft reminder is not available to a Worker.\n"
    + "Next: if something must happen later, say so when you end (raft worker end --done or --waiting-on).";
}

/** The Worker tried to send to `worker:parent`. */
export function workerParentTargetText(parentHandle: string): string {
  return `worker:parent is where @${one(parentHandle)}'s messages reach you, not a conversation. To tell @${one(parentHandle)} something: raft worker report --kind <kind>, or raft worker end when you are finished.`;
}

export function workerReassignText(parentHandle: string): string {
  return `You can change the task's status, not who it is assigned to. Reassigning is @${one(parentHandle)}'s call.\n`
    + "Next: if it should go to someone else, raft worker report --kind needs_decision.";
}

export function workerTaskDeleteText(): string {
  return "A Worker cannot delete the task.\n"
    + "Next: if it should be deleted, raft worker report --kind needs_decision.";
}

/** `raft task amend` of the Worker's own task. */
export function workerTaskAmendText(parentHandle: string): string {
  return `A Worker cannot change the task's title or description. That is @${one(parentHandle)}'s call.\n`
    + "Next: if it should change, raft worker report --kind needs_decision.";
}

export function workerProcText(parentHandle: string): string {
  return "raft proc is not available to a Worker: a background job would outlive you.\n"
    + `Next: to run it in the background, ask @${one(parentHandle)}: raft worker report --kind needs_parent. To run it and wait, run it in your own shell instead.`;
}

export function workerStartText(parentHandle: string): string {
  return "raft worker start is not available to a Worker. A Worker cannot hand work to another Worker.\n"
    + `Next: if this needs more hands, tell @${one(parentHandle)}: raft worker report --kind needs_parent.`;
}

/** What `raft task update --status done` prints when the Worker marks its own task done. */
export function workerMarkedDoneText(object: string): string {
  return `Marked ${one(object)} done. Now run raft worker end --done; until then, ${one(object)} stays with you.`;
}

/** The parent wrote into an object one of its Workers holds. */
export function parentWritesIntoDelegatedText(object: string, worker: string): string {
  return `${one(object)} is with ${one(worker)}. Your messages there would cross its messages.\n`
    + `Next: have ${one(worker)} say it: raft worker send ${workerArg(object)}; see what it is doing: raft worker list ${workerArg(object)}; take it back to do it yourself: raft worker stop ${workerArg(object)}`;
}

/** HH:MMZ: every time an agent is shown is UTC, and says so. */
export function utcClockText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--Z" : `${date.toISOString().slice(11, 16)}Z`;
}

/**
 * `raft worker start` of something one of the parent's Workers already has:
 * the object itself (`already with w2 (since 09:40Z)`), or a thread that is
 * a held task's source thread (or the held thread a new task was asked in).
 * Two tasks from the same message do not conflict: they share its thread.
 */
export function delegationConflictText(conflict: { holder: string; heldObject: string; collides: string; since?: string }, runsOn?: string, choseModel = false): string {
  const held = one(conflict.heldObject);
  // `runsOn` (not on the page): what the holder runs on (`claude / claude-opus-5-5`), so a start on another model sees why it gets none.
  const about = [conflict.since ? `since ${utcClockText(conflict.since)}` : null, runsOn ? `on ${one(runsOn)}` : null].filter(Boolean).join(", ");
  return conflict.collides === held
    ? `${held} is already with ${one(conflict.holder)}${about ? ` (${about})` : ""}.\n`
      + `Next: see what it is doing: raft worker list ${workerArg(held)}; take it back first: raft worker stop ${workerArg(held)}`
      // `choseModel` (Sage): the start gave --model or --effort; one Worker per conversation, so another model is a stop and a new start.
      + (choseModel ? `\nTo run it on another model: raft worker stop ${workerArg(held)}, then start it again with --model.` : "")
    : `${one(conflict.collides)} is part of ${held}, which is with ${one(conflict.holder)}.\n`
      + `Next: tell ${one(conflict.holder)}: raft worker send ${workerArg(held)}; or take it back: raft worker stop ${workerArg(held)}`;
}

/** `raft worker end --waiting-on` naming the Worker's own parent: its answer comes as a message. */
export function workerWaitingOnParentText(object: string, parentHandle: string): string {
  return `--waiting-on is for someone you asked in ${one(object)}, not @${one(parentHandle)}: @${one(parentHandle)}'s answer comes to you as a message.\n`
    + `Next: finish your turn without raft worker end; if you have not asked @${one(parentHandle)} yet, raft worker report --kind needs_parent first.`;
}

/** The parent sent to `worker:<name>`. `object`: what that Worker holds (its name again when it holds nothing now). */
export function parentWorkerTargetText(worker: string, object: string): string {
  return `worker:${one(worker)} is a Worker's reports, not a conversation. To tell ${one(worker)} something: raft worker send ${workerArg(object)}`;
}

// ── Page v14 ──

/** How the Worker reads its own object: `raft task read "#eng:#7"`, or `raft message read --target "#ops:5be3e1aa"` for a thread. */
export function workerObjectReadCommand(object: string, kind: "task" | "thread"): string {
  return kind === "task" ? `raft task read "${one(object)}"` : `raft message read --target "${one(object)}"`;
}

/** A Worker's command that names no conversation (or an unknown path). */
export function workerReachesOutsideText(object: string, readCommand: string, parentHandle: string): string {
  return `This command reaches outside ${one(object)}, the only conversation you can use while it is delegated to you.\n`
    + `Next: read it with ${one(readCommand)}; for anything elsewhere, ask @${one(parentHandle)}: raft worker report --kind needs_parent.`;
}

export function workerSearchText(readCommand: string, parentHandle: string): string {
  return "raft message search is not available to a Worker: it searches the whole server.\n"
    + `Next: read your conversation instead: ${one(readCommand)}; for anything elsewhere, ask @${one(parentHandle)}: raft worker report --kind needs_parent.`;
}

/** A reaction on a message the Worker was not shown in its object. */
export function workerReactUnreadText(object: string, messageId: string, readCommand: string): string {
  return `You can react only to messages you have read in ${one(object)}. msg=${one(messageId)} is not one of them.\n`
    + `Next: if it is in ${one(object)}, read it first (${one(readCommand)}), then react again.`;
}

/** `raft worker list/send/stop` from a Worker. */
export function workerParentVerbText(verb: string, parentHandle: string): string {
  return `raft worker ${one(verb)} is for @${one(parentHandle)}, not for a Worker.\n`
    + `Next: to tell @${one(parentHandle)} something, raft worker report --kind <kind>; when you are finished, raft worker end.`;
}

/** A Worker's token used after it ended; without its object when that is no longer known. */
export function workerEndedText(ended: { object: string; objects?: readonly string[]; parentHandle: string } | null): string {
  if (!ended) return "You have ended. End your turn now.";
  // #22: a Worker that held more than one conversation hears them all.
  const objects = ended.objects && ended.objects.length > 1 ? ended.objects.map(one) : null;
  return objects
    ? `You have ended: ${objects.slice(0, -1).join(", ")} and ${objects.at(-1)} are @${one(ended.parentHandle)}'s again. End your turn now.`
    : `You have ended: ${one(ended.object)} is @${one(ended.parentHandle)}'s again. End your turn now.`;
}

/** What `raft task update --status closed` prints when the Worker closes its own task. */
export function workerMarkedClosedText(object: string): string {
  return `Marked ${one(object)} closed. Now run raft worker end --done; until then, ${one(object)} stays with you.`;
}

/** The parent changed a task one of its Workers holds (update, assign, claim, unclaim, amend). `nothingClaimed`: a claim of several tasks. */
export function parentChangesDelegatedText(object: string, worker: string, nothingClaimed = false): string {
  return `${one(object)} is with ${one(worker)}. Changing it now would cross what ${one(worker)} is doing.\n`
    + (nothingClaimed ? "Nothing was claimed.\n" : "")
    + `Next: see what it is doing: raft worker list ${workerArg(object)}; take it back to do it yourself: raft worker stop ${workerArg(object)}`;
}

/** The parent created a task from a message in an object one of its Workers holds. */
export function parentTaskCreateIntoDelegatedText(object: string, worker: string): string {
  return `${one(object)} is with ${one(worker)}, and a new task from a message there would post into it.\n`
    + `Next: tell ${one(worker)} instead: raft worker send ${workerArg(object)}; or take it back first: raft worker stop ${workerArg(object)}`;
}

// ── Artifacts, attachments and cards (not on the page: plain, one Next step) ──

/** An artifact named by a title (or anything that is not an id or a link). */
export function workerArtifactTitleText(object: string, readCommand: string): string {
  return "A Worker names an artifact by its id or link, not its title: pass its id or link.\n"
    + `Next: copy it from the message in ${one(object)} that shows it (${one(readCommand)}).`;
}

/** An artifact the Worker was not shown in its object and did not push. `artifact`: as it named it. */
export function workerArtifactUnseenText(object: string, artifact: string, parentHandle: string): string {
  return `You can open only artifacts shown to you in ${one(object)}, or ones you pushed. ${one(artifact)} is not one of them.\n`
    + `Next: if you need it, ask @${one(parentHandle)}: raft worker report --kind needs_parent, saying which artifact and why.`;
}

/** An attachment of no message the Worker was shown in its object. */
export function workerAttachmentUnseenText(object: string, attachmentId: string, readCommand: string): string {
  return `You can download only attachments of messages you have read in ${one(object)}. ${one(attachmentId)} is not one of them.\n`
    + `Next: if its message is in ${one(object)}, read it first (${one(readCommand)}), then download again.`;
}

/** A card other than a question. `type`: its `action.type` (empty when it has none). */
export function workerCardTypeText(type: string, parentHandle: string): string {
  return `A Worker can post only question cards (question:...)${type ? `, not ${one(type)}` : ""}.\n`
    + `Next: if this needs another card, ask @${one(parentHandle)}: raft worker report --kind needs_parent.`;
}

/** `raft action view/withdraw` of a card the Worker did not prepare, or `raft action list` without its object. */
export function workerCardNotOwnText(object: string, messageId: string | null): string {
  return (messageId === null
    ? `A Worker lists only the cards in ${one(object)}.\n`
    : `You can view or withdraw only cards you posted. msg=${one(messageId)} is not one of them.\n`)
    + `Next: raft action list --target "${one(object)}"`;
}

// ── #22: a Worker holding no conversation, or several (Sage's wording, msg ddfdda5c) ──
//
// Each `...HeldText` takes what the Worker holds (its full holdings, in the
// order it took them). With exactly one it is the text above, byte for byte
// (except the parent's `worker:` line, which names the Worker always).

/** A conversation a Worker holds (a full holding), as its texts name it. */
export interface WorkerHeldConversation {
  target: string;
  kind: "task" | "thread";
}

/** `A`, `A and B`, `A, B and C`. */
function andList(given: readonly string[]): string {
  const items = given.map(one);
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** `A`, `A or B`, `A, B or C`. */
function orList(given: readonly string[]): string {
  const items = given.map(one);
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

const targetsOf = (held: readonly WorkerHeldConversation[]) => held.map((each) => each.target);
/** How it reads each one, as alternatives: `raft task read "#eng:#7" or raft message read --target "#ops:5be3e1aa"`. */
const readCommandsOf = (held: readonly WorkerHeldConversation[]) => orList(held.map((each) => workerObjectReadCommand(each.target, each.kind)));
const askParent = (parentHandle: string) => `ask @${one(parentHandle)}: raft worker report --kind needs_parent`;
/** Holding none, with `--also` grants: what it can still do (a line of its own). */
const stillPostsLine = (also: readonly string[]) => (also.length > 0 ? `You can still post in ${andList(also)} (from --also).\n` : "");

/** `workerReachesOutsideText` for what it holds: a command that names no conversation (or an unknown path). */
export function workerReachesOutsideHeldText(held: readonly WorkerHeldConversation[], parentHandle: string, also: readonly string[] = []): string {
  if (held.length === 1) return workerReachesOutsideText(held[0]!.target, workerObjectReadCommand(held[0]!.target, held[0]!.kind), parentHandle);
  if (held.length === 0) {
    return "You hold no conversation yet, and this command needs one.\n"
      + stillPostsLine(also)
      + `Next: wait for @${one(parentHandle)} to hand you one (it arrives as a message), or ask now: raft worker report --kind needs_parent.`;
  }
  return `This command reaches outside ${andList(targetsOf(held))}, the conversations you can use while they are delegated to you.\n`
    + `Next: read one: ${readCommandsOf(held)}. For anything elsewhere, ${askParent(parentHandle)}.`;
}

/**
 * The command a design §10.3 hint completes. `message read` and `message
 * send` take no task ref (a task has `raft task read` / `raft task reply`);
 * `attachment upload` and `action prepare` do (the server resolves a task
 * conversation); `artifact push` homes a new artifact in a channel, a DM or
 * a thread, so it prefers a thread too.
 */
export type WorkerUnnamedCommand = "message_read" | "message_send" | "attachment_upload" | "action_prepare" | "artifact_push";

/** Design §10.3: a command that needs a conversation, names none, and the Worker holds several: the list, and a `--target` the command takes. */
export function workerNamesNoConversationText(held: readonly WorkerHeldConversation[], command: WorkerUnnamedCommand): string {
  const head = `This command needs a conversation, and you hold ${held.length}: ${andList(targetsOf(held))}.\n`;
  const takesTask = command === "attachment_upload" || command === "action_prepare";
  const pick = takesTask ? held[0] : held.find((each) => each.kind === "thread") ?? (command === "artifact_push" ? held[0] : undefined);
  if (pick) return `${head}Next: add --target with one of them, e.g. --target "${one(pick.target)}".`;
  // Only tasks, for a message command: a task's own command.
  return command === "message_read"
    ? `${head}Next: read one: ${orList(held.map((each) => `raft task read "${each.target}"`))}.`
    : `${head}Next: reply in one: ${orList(held.map((each) => `raft task reply "${each.target}"`))}.`;
}

/** `workerOutOfScopeReadText` for what it holds (none: its `--also` grants on a line). */
export function workerOutOfScopeReadHeldText(held: readonly WorkerHeldConversation[], outside: string, parentHandle: string, also: readonly string[] = []): string {
  if (held.length === 1) return workerOutOfScopeReadText(held[0]!.target, outside, parentHandle);
  return (held.length === 0
    ? `You hold no conversation yet, so you can't read ${one(outside)}.\n${stillPostsLine(also)}`
    : `You can only read ${andList(targetsOf(held))} while they are delegated to you. ${one(outside)} is outside them.\n`)
    + OUT_OF_SCOPE_READ_NEXT;
}

/** `workerOutOfScopePostText` for what it holds (and its `--also`). */
export function workerOutOfScopePostHeldText(held: readonly WorkerHeldConversation[], outside: string, parentHandle: string, also: readonly string[] = []): string {
  if (held.length === 1) return workerOutOfScopePostText(held[0]!.target, outside, parentHandle, also);
  const list = andList(targetsOf(held));
  const sentence = held.length === 0
    ? (also.length > 0 ? `You can post only in ${also.map(one).join(", ")}, from --also. ${one(outside)} is outside ${also.length === 1 ? "it" : "them"}.` : `You hold no conversation yet, so you can't post in ${one(outside)}.`)
    : (also.length > 0 ? `You can post only in ${list} and, from --also, in ${also.map(one).join(", ")}. ${one(outside)} is outside them.` : `You can post only in ${list} while they are delegated to you. ${one(outside)} is outside them.`);
  return `${sentence}\n${outOfScopePostNext(outside, parentHandle)}`;
}

/** `workerSearchText` for what it holds. */
export function workerSearchHeldText(held: readonly WorkerHeldConversation[], parentHandle: string): string {
  if (held.length === 1) return workerSearchText(workerObjectReadCommand(held[0]!.target, held[0]!.kind), parentHandle);
  return "raft message search is not available to a Worker: it searches the whole server.\n"
    + (held.length === 0
      ? `Next: if you need something found, ${askParent(parentHandle)}.`
      : `Next: read your conversations instead: ${readCommandsOf(held)}. For anything elsewhere, ${askParent(parentHandle)}.`);
}

/** `workerArtifactTitleText` for what it holds. */
export function workerArtifactTitleHeldText(held: readonly WorkerHeldConversation[], parentHandle: string): string {
  if (held.length === 1) return workerArtifactTitleText(held[0]!.target, workerObjectReadCommand(held[0]!.target, held[0]!.kind));
  return "A Worker names an artifact by its id or link, not its title: pass its id or link.\n"
    + (held.length === 0
      ? `Next: pass the id or link of one you pushed; for another, ${askParent(parentHandle)}.`
      : `Next: copy it from the message that shows it, in ${orList(targetsOf(held))} (${readCommandsOf(held)}).`);
}

/** `workerArtifactUnseenText` for what it holds. */
export function workerArtifactUnseenHeldText(held: readonly WorkerHeldConversation[], artifact: string, parentHandle: string): string {
  if (held.length === 1) return workerArtifactUnseenText(held[0]!.target, artifact, parentHandle);
  return (held.length === 0
    ? `You hold no conversation yet: you can open only artifacts you pushed. ${one(artifact)} is not one of them.\n`
    : `You can open only artifacts shown to you in ${orList(targetsOf(held))}, or ones you pushed. ${one(artifact)} is not one of them.\n`)
    + `Next: if you need it, ${askParent(parentHandle)}, saying which artifact and why.`;
}

/** `workerAttachmentUnseenText` for what it holds. */
export function workerAttachmentUnseenHeldText(held: readonly WorkerHeldConversation[], attachmentId: string, parentHandle: string): string {
  if (held.length === 1) return workerAttachmentUnseenText(held[0]!.target, attachmentId, workerObjectReadCommand(held[0]!.target, held[0]!.kind));
  return held.length === 0
    ? `You hold no conversation yet, so you can't download ${one(attachmentId)}.\n`
      + `Next: if you need it, ${askParent(parentHandle)}, saying which attachment and why.`
    : `You can download only attachments of messages you have read in ${orList(targetsOf(held))}. ${one(attachmentId)} is not one of them.\n`
      + `Next: if its message is in one of them, read it first (${readCommandsOf(held)}), then download again.`;
}

/** `workerReactUnreadText` for what it holds. */
export function workerReactUnreadHeldText(held: readonly WorkerHeldConversation[], messageId: string, parentHandle: string): string {
  if (held.length === 1) return workerReactUnreadText(held[0]!.target, messageId, workerObjectReadCommand(held[0]!.target, held[0]!.kind));
  return held.length === 0
    ? `You hold no conversation yet, so you can't react to msg=${one(messageId)}.\n`
      + `Next: if you need to react there, ${askParent(parentHandle)}.`
    : `You can react only to messages you have read in ${orList(targetsOf(held))}. msg=${one(messageId)} is not one of them.\n`
      + `Next: if it is in one of them, read it first (${readCommandsOf(held)}), then react again.`;
}

/** `workerCardNotOwnText` for what it holds (null: `raft action list` without `--target`). */
export function workerCardNotOwnHeldText(held: readonly WorkerHeldConversation[], messageId: string | null, parentHandle: string): string {
  if (held.length === 1) return workerCardNotOwnText(held[0]!.target, messageId);
  const lists = held.map((each) => `raft action list --target "${one(each.target)}"`).join(" or ");
  if (held.length === 0) {
    return (messageId === null ? "You hold no conversation yet, so there are no cards you can list.\n" : `You can view or withdraw only cards you posted. msg=${one(messageId)} is not one of them.\n`)
      + `Next: for a card elsewhere, ${askParent(parentHandle)}.`;
  }
  return (messageId === null
    ? `A Worker lists only the cards in the conversations it holds: ${andList(targetsOf(held))}.\nNext: add --target with one of them: ${lists}`
    : `You can view or withdraw only cards you posted. msg=${one(messageId)} is not one of them.\nNext: list the cards you posted: ${lists}`);
}

/** `workerMarkedDoneText` / `workerMarkedClosedText` for its task when it holds more than that one: its end hands back all of them. */
export function workerMarkedHeldText(task: string, marked: "done" | "closed", held: readonly WorkerHeldConversation[]): string {
  if (held.length <= 1) return marked === "done" ? workerMarkedDoneText(task) : workerMarkedClosedText(task);
  // #22 part 6 (design §3, a draft for Sage): the per-object end, now that it exists.
  return `Marked ${one(task)} ${one(marked)}. You still hold ${andList(targetsOf(held))}. To give back only ${one(task)}: raft worker end --object "${one(task)}" --done. When all your work is finished: raft worker end --done (it hands back ${held.length === 2 ? "both" : "all of them"}).`;
}

/** The parent sent to `worker:<name>`: the Worker is named, whatever it holds (`null`: no such Worker runs, today's text with the name quoted). */
export function parentWorkerTargetHeldText(worker: string, held: readonly string[] | null): string {
  if (held === null) return parentWorkerTargetText(worker, worker);
  return `worker:${one(worker)} is a Worker's reports, not a conversation. To tell ${one(worker)} something: raft worker send ${one(worker)}`;
}

// ── raft worker start --also (not on the page: plain, one Next step) ──

export function workerAlsoNotAConversationText(given: string): string {
  return `--also ${quoteAgentOneLineText(given)} is not a conversation. Give a channel, a thread, a task or a DM: #eng, #eng:abcd1234, #eng:#7, dm:@alice.\n`
    + "Next: run raft worker start again with that --also fixed.";
}

export function workerAlsoHeldText(target: string, worker: string): string {
  return `--also ${one(target)} is delegated to ${one(worker)}, so only ${one(worker)} can post there now.\n`
    + `Next: start the Worker again without that --also, or after ${one(worker)} ends.`;
}

/**
 * A start on a conversation a running Worker of the same parent may post in from its `--also` (a post-only
 * holding, whether or not it holds a full conversation). Sage's wording (T25, #22 part 7); `undelegate`
 * takes a start's `--also` back like any post-only holding.
 */
export function workerAlsoGrantedText(target: string, worker: string): string {
  // The same words as a full delegate onto another Worker's post-only holding (T9): one source for them.
  return workerDelegatePostedByText(target, worker);
}

export function workerAlsoTooManyText(count: number): string {
  return `--also takes at most 5 conversations; you gave ${count}.\n`
    + "Next: run raft worker start again with only the ones it must post in.";
}

/** The end item's last line: what the Worker posted under `--also`, by message id. */
export function workerAlsoPostsText(also: readonly string[], posts: ReadonlyArray<{ target: string; messageId: string }>, dropped = 0): string {
  if (posts.length === 0) return `It posted nothing under --also (${also.map(one).join(", ")}).`;
  const earlier = dropped > 0 ? `, and ${dropped} earlier ${dropped === 1 ? "one" : "ones"} not listed` : "";
  return `It posted under --also: ${posts.map((post) => `${one(post.target)} msg=${one(post.messageId).slice(0, 8)}`).join(", ")}${earlier}.`;
}

/**
 * To a Worker whose task's source thread another task's Worker now shares
 * (Tenny's review: two tasks from one message can both be with Workers).
 * Not on the page; its parent's line, through `worker:parent`.
 */
export function workerSourceSharedText(input: { sourceThread: string; worker: string; object: string }): string {
  return `${one(input.worker)} now has ${one(input.object)}, a task from the same message, so it may post in your source thread ${one(input.sourceThread)} too. Read it before you post there: raft message read --target "${one(input.sourceThread)}"`;
}

// ── #22 part 6: delegate / undelegate (drafts for Sage, not on the page yet) ──

/** `#eng:#7 (a task: "Plan it")`, `#ops:5be3e1aa (a thread)`. */
function heldPhrase(object: string, kind: "task" | "thread", taskTitle: string | null): string {
  return kind === "task" ? `${one(object)} (a task${taskTitle ? `: ${quoteAgentOneLineText(taskTitle)}` : ""})` : `${one(object)} (a thread)`;
}

/**
 * To the Worker, as its parent's line: a conversation it was handed while it
 * runs (`raft worker delegate`), what kind it is, where a task was asked, how
 * to read it, how to give it back alone, and the parent's note.
 */
export function workerDelegatedText(input: {
  parentHandle: string;
  object: string;
  kind: "task" | "thread";
  taskTitle?: string | null;
  sourceThread?: string | null;
  sharedWith?: ReadonlyArray<{ worker: string; object: string }>;
  note?: string | null;
  /** #22: this one makes it two conversations held (ever): its ending note will be posted in none (workerEndingNoteHeldSeveralLine). */
  heldSeveralLine?: string | null;
  /** #22 part 6b: it holds two full conversations now (its RAFT_CONVERSATION_FILE is empty): a PR's must be named. */
  holdsSeveral?: boolean;
}): string {
  const lines = [`@${one(input.parentHandle)} handed you ${heldPhrase(input.object, input.kind, input.taskTitle ?? null)}. Read it first: ${workerObjectReadCommand(input.object, input.kind)}`];
  if (input.kind === "task" && input.sourceThread) {
    lines.push(`It was asked in ${one(input.sourceThread)}: you may post there too, and @${one(input.parentHandle)} still receives what is posted there.`);
    for (const each of input.sharedWith ?? []) lines.push(`${one(each.worker)} has ${one(each.object)}, a task from the same message, and may post there too.`);
  }
  // Its note goes on the parent's item only: the record a conversation given back gets carries none (#22 part 5).
  lines.push(`When you are finished with it: raft worker end --object "${one(input.object)}" --done (you keep any other conversation you hold; what you write with it goes only to @${one(input.parentHandle)}).`);
  if (input.heldSeveralLine) lines.push(input.heldSeveralLine);
  // Sage's wording: with several held, its conversation file is empty, so a PR's notices come to it only when the PR names one.
  if (input.holdsSeveral) lines.push(`You now hold more than one conversation, so updates on a PR you open with Stamp arrive in none of them unless you name one: stamp pr create --conversation "${one(input.object)}" for this one (--conversation "" names none).`);
  const note = input.note?.trim();
  if (note) lines.push(`@${one(input.parentHandle)}'s note: ${note}`);
  return lines.join("\n");
}

/** To the Worker: a conversation it may post in from now on (`raft worker delegate --post-only`). */
export function workerDelegatedPostText(input: { parentHandle: string; object: string; note?: string | null }): string {
  const note = input.note?.trim();
  return `@${one(input.parentHandle)} lets you post in ${one(input.object)} too (post-only): you may send messages there; what is posted there still goes to @${one(input.parentHandle)}, not to you.`
    + (note ? `\n@${one(input.parentHandle)}'s note: ${note}` : "");
}

/** To the Worker: a conversation it held was taken back (an undelegate; the server's record after a reconnect). */
export function workerUndelegatedText(input: { parentHandle: string; object: string }): string {
  return `${one(input.object)} is @${one(input.parentHandle)}'s again; don't post there. What you had not handled there went back to @${one(input.parentHandle)}.`;
}

/** `raft worker delegate` of a conversation another Worker of the parent holds (or a part of it). */
export function workerDelegateHeldText(conflict: { holder: string; heldObject: string; collides: string }): string {
  return (conflict.collides === conflict.heldObject
    ? `${one(conflict.heldObject)} is with ${one(conflict.holder)}.\n`
    : `${one(conflict.collides)} is part of ${one(conflict.heldObject)}, which is with ${one(conflict.holder)}.\n`)
    + `Next: take it back there first: raft worker undelegate ${one(conflict.holder)} "${one(conflict.heldObject)}"`;
}

/** A full delegate of a conversation another Worker may post in (`--post-only`): two Workers would post there. */
export function workerDelegatePostedByText(target: string, poster: string): string {
  return `${one(target)} is with ${one(poster)} (post-only), and only one Worker posts in a conversation.\n`
    + `Next: take it back there first: raft worker undelegate ${one(poster)} "${one(target)}"`;
}

/** A full delegate of a conversation the Worker itself may post in already. */
export function workerDelegateOwnPostText(target: string, worker: string): string {
  return `${one(worker)} may already post in ${one(target)} (post-only).\n`
    + `Next: to hand it over in full, take that back first: raft worker undelegate ${one(worker)} "${one(target)}", then delegate it again.`;
}

/** `--post-only` of a conversation another Worker holds. */
export function workerDelegatePostHeldText(target: string, holder: string): string {
  return `${one(target)} is with ${one(holder)}, and only one Worker posts in a conversation.\n`
    + `Next: take it back there first: raft worker undelegate ${one(holder)} "${one(target)}"`;
}

/** `--post-only` of something that is not a conversation. */
export function workerDelegatePostNotAConversationText(given: string): string {
  return `--post-only ${quoteAgentOneLineText(given)} is not a conversation. Give a channel, a thread, a task or a DM: #eng, #eng:abcd1234, #eng:#7, dm:@alice.`;
}

/** The Worker holds the most it can of that mode already. */
export function workerDelegateLimitText(worker: string, mode: "full" | "post", max: number): string {
  return `${one(worker)} holds ${max} ${mode === "full" ? "conversations" : "post-only conversations"} already, the most a Worker can hold.\n`
    + `Next: take one back first (raft worker undelegate ${one(worker)} "<conversation>"), or start another Worker for this one.`;
}

/** Design §10.2: `raft worker stop "<conversation>"` while its Worker holds several. */
export function workerStopHoldsSeveralText(worker: string, target: string, held: readonly string[]): string {
  return `${one(worker)} holds ${held.length} conversations: ${andList(held)}.\n`
    + `Next: to take back only ${one(target)}: raft worker undelegate ${one(worker)} "${one(target)}"; to end ${one(worker)} and take back all of them: raft worker stop ${one(worker)}`;
}

/** `raft worker end --object` naming a conversation the Worker does not hold. */
export function workerEndObjectNotHeldText(object: string, held: readonly string[]): string {
  const first = held[0];
  return `You don't hold ${one(object)}.\n`
    + (first
      ? `Next: give back one you hold (${andList(held)}): raft worker end --object "${one(first)}" --done; or all of them: raft worker end --done.`
      : "Next: you hold no conversation; when your work is finished: raft worker end --done.");
}

/** What the Worker keeps, after one comes back (a line of the parent's item). */
function keepsLine(worker: string, keeps: readonly string[]): string {
  return keeps.length > 0 ? `It keeps working on ${andList(keeps)}.` : `${one(worker)} holds no conversation now and keeps running until it ends.`;
}

/**
 * The parent's `worker:<name>` item when its Worker gives back one
 * conversation and keeps running (`raft worker end --object X --done |
 * --waiting-on @x`). `handedBack`: that conversation's messages it had not handled.
 */
export function workerGaveBackItem(input: { worker: string; object: string; how: "done" | "waiting_on"; who?: string; note: string; handedBack: number; keeps: readonly string[] }): { head: string; quote: string; tail: string } {
  const who = input.who ? (input.who.startsWith("@") ? one(input.who) : `@${one(input.who)}`) : "";
  const clause = workerHandedBackClause(input.handedBack);
  return {
    head: `${one(input.worker)} gave back ${one(input.object)}: ${input.how === "done" ? "done" : `waiting for ${who}`}. ${keepsLine(input.worker, input.keeps)}`,
    quote: input.note,
    tail: `${one(input.object)} is yours again${clause ? `; ${clause}` : ""}.${input.how === "waiting_on" ? ` When ${who} answers, it comes to you with this note.` : ""}`,
  };
}

/** The parent's item when the Raft server's record took a conversation back (contract §resync: an older server keeps one per Worker). */
export function workerServerTookBackItem(input: { worker: string; object: string; handedBack: number; keeps: readonly string[] }): { head: string; tail: string } {
  const clause = workerHandedBackClause(input.handedBack);
  return {
    head: `${one(input.object)} was taken back from ${one(input.worker)}: this Raft server allows a Worker one conversation until it is upgraded. ${input.keeps.length > 0 ? `${one(input.worker)} keeps working on ${andList(input.keeps)}.` : keepsLine(input.worker, input.keeps)}`,
    tail: `${one(input.object)} is yours again${clause ? `; ${clause}` : ""}.`,
  };
}

/**
 * #22 follow-up: the Worker's own end item (`raft worker end`, a person's
 * Stop in Raft) when it held no conversation then: what ended it, and that
 * none comes back (the head of `formatWorkerEndItemWithoutConversation`).
 */
export function workerSelfEndWithoutConversationItem(input: { worker: string; how: "done" | "waiting_on" | "stopped_by" | "stopped_by_person"; who?: string | null; note?: string | null }): { head: string; quote: string | null; tail: string | null } {
  const who = input.who ? (input.who.startsWith("@") ? one(input.who) : `@${one(input.who)}`) : null;
  const what = input.how === "done" ? `${one(input.worker)} ended: done.`
    : input.how === "waiting_on" ? `${one(input.worker)} ended: waiting for ${who}.`
      : input.how === "stopped_by" ? `${one(input.worker)} ended: ${who} told it to stop.`
        : `${one(input.worker)} was stopped in Raft${who ? ` by ${who}` : ""}.`;
  return { head: `${what} It held no conversation, so none comes back to you.`, quote: input.note?.trim() || null, tail: null };
}

/**
 * #22, Tenny: giving back a Worker's last full conversation would leave it
 * holding none, which a server without holdings can't show: refused, and
 * nothing changes. `to`: the parent's `undelegate` (the step is `stop`), or
 * the Worker's `end --object` (the step is a whole end). A draft for Sage.
 */
export function workerLastHoldingRefusal(input: { upgrade: "daemon" | "server" | "both"; worker: string; object: string; to: "parent" | "worker" }): string {
  // Sage's wording for the server case (the only one this daemon can meet: it reads holdings itself).
  const subject = input.upgrade === "daemon" ? "Raft on this Computer does not" : input.upgrade === "server" ? "This Raft server does not" : "Neither Raft on this Computer nor this Raft server";
  const verb = input.upgrade === "both" ? "supports" : "support";
  const whose = input.to === "parent" ? `the only one ${one(input.worker)} holds` : "the only one you hold";
  const lifts = input.upgrade === "daemon"
    ? "An upgrade of Raft on this Computer, by its owner, lifts this limit."
    : input.upgrade === "server"
      ? "An upgrade of the Raft server, by its admin, lifts this limit."
      : "Upgrades of Raft on this Computer, by its owner, and of the Raft server, by its admin, lift this limit.";
  const next = input.to === "parent"
    ? `Next: to take it back on this server, end ${one(input.worker)}: raft worker stop ${one(input.worker)}. ${lifts}`
    : `Next: keep it until your work there is finished, then: raft worker end --done (it hands ${one(input.object)} back).`;
  return `${subject} ${verb} a Worker that holds no conversation, and ${one(input.object)} is ${whose}.\n${next}`;
}
