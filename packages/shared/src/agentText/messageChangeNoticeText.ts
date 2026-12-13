// The message-change notice (messageChanges.ts formatMessageChangeNotice) as a
// text with its marks: the same string, built through the system-text builder
// (systemText.ts), so the Server can tell an agent's reader which later lines
// of it are Raft's own (#wg-ax:#81, step 3).
//
// The stored string stays formatMessageChangeNotice's, byte for byte: this
// builder never writes a row. The Server runs it on what an event stored and
// sends its marks only when its string is the stored one (the Server's
// systemAppEventText.ts).
//
// Everything in the text is one of Raft's own words, a token an existing
// constructor validates (the author's handle and each conversation: a target;
// each message's short id; each task's ref; each command) or a number. No
// plain string is interpolated anywhere, the first line included: the Server
// sends no marks for a text that holds one (systemTextHoldsPlainText). The
// time is a token too (raftUtcTimeToken: the header's `time=` form, whole). A
// notice with a value that is none of these has no marked text (null), and
// its event is printed as it was before the marks:
//
// - an author that is not a Raft account (`externalSender`: a name from
//   another service is that service's text);
// - a reminder in "You acted on it:" (its line shows the reminder's short id,
//   and a reminder's id is a token only whole: raftReminderIdToken);
// - the edited text itself (`content`; the Server's notice carries none);
// - a Worker's name (`heldByWorker`; the Server's notice carries none);
// - an id, a time or a target the notice prints as `?` or leaves out.
//
// A file of its own, apart from messageChanges.ts: the CLI imports that
// module's receipts by path (agentCliSurface.ts) and never this one. It is
// exported from the shared root, so the Server, the daemon and the web bundle
// load it; only the Server calls it.

import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import { parseAgentExternalSender } from "../agentMessageText";
import {
  joinRaftLine,
  raftCommandToken,
  raftLine,
  raftMessageIdToken,
  raftTargetToken,
  raftTaskRefToken,
  raftTokenIsValid,
  raftUtcTimeToken,
  systemTextHoldsPlainText,
  systemTextLineBreaks,
  systemTextLines,
  type RaftLine,
  type RaftToken,
  type SystemText,
} from "../systemText";
import { formatMessageChangeNotice, messageChangeNoticeValues, type MessageChangeActedOn, type MessageChangeNotice } from "./messageChanges";
import { AGENT_ROW_UNPRINTABLE, hasAgentRowText, isAgentRowTarget } from "./rowText";

/**
 * What the Server keeps with a message-change event beside the message's id
 * and the change, so the summary's marks can be rebuilt from the event alone:
 * the conversation as the receiving agent addressed it, the time, the
 * author's name (without `@`; null when the Server had none) and the agent's
 * own actions, each as it was when the summary was written.
 */
export type MessageChangeNoticeSummaryFields = { target: string; at: string; author: string | null; actedOn: MessageChangeActedOn[] };

/** A value no token names: the notice has no marked text. */
class NoToken extends Error {}

/** `token`, or no marked text at all when its constructor refused the value. */
function valid(token: RaftToken): RaftToken {
  if (!raftTokenIsValid(token)) throw new NoToken();
  return token;
}

/** The command a hint prints, as a token: the one of `forms` whose text is the hint's string. */
function commandToken(hint: string, forms: readonly RaftToken[]): RaftToken {
  const token = forms.find((form) => raftTokenIsValid(form) && form.text === hint);
  if (!token) throw new NoToken();
  return token;
}

/** `raft message read --target "#ops" --around a1b2c3d4`, or a task conversation's `raft task read "#ops:#12" --around a1b2c3d4`. */
function readCommand(target: string, id: string): RaftToken {
  const to = raftTargetToken(target);
  const around = raftMessageIdToken(id);
  return commandToken(formatHint(RAFT_HINTS.messageRead({ target, around: { id, shown: id } })), [
    raftCommandToken`raft message read --target "${to}" --around ${around}`,
    raftCommandToken`raft task read "${to}" --around ${around}`,
  ]);
}

/** `raft message send --target "#ops"`, or a task conversation's `raft task reply "#ops:#12"`. */
function sendCommand(target: string): RaftToken {
  const to = raftTargetToken(target);
  return commandToken(formatHint(RAFT_HINTS.messageSend({ target })), [
    raftCommandToken`raft message send --target "${to}"`,
    raftCommandToken`raft task reply "${to}"`,
  ]);
}

/** `raft task update "#ops:#12" --status closed`. */
function closeCommand(ref: string): RaftToken {
  return commandToken(formatHint(RAFT_HINTS.taskUpdateStatus({ ref, status: "closed" })), [
    raftCommandToken`raft task update "${raftTaskRefToken(ref)}" --status closed`,
  ]);
}

/** ` (or "#ops", "#other")` after a command: the other objects it also runs on. Nothing when there are none. */
function others(tokens: readonly RaftToken[]): RaftLine {
  if (tokens.length === 0) return raftLine``;
  return raftLine` (or ${joinRaftLine(tokens.map((token) => raftLine`"${valid(token)}"`), ", ")})`;
}

/**
 * The notice's text with its marks, or null when the notice holds a value no
 * token names (the list at the top of this file) or the built string is not
 * formatMessageChangeNotice's own. Never throws.
 */
export function messageChangeNoticeText(notice: MessageChangeNotice): SystemText | null {
  try {
    const text = build(notice);
    if (text === null || text.content !== formatMessageChangeNotice(notice) || systemTextHoldsPlainText(text)) return null;
    // Every later line is one of Raft's own, or the text is not a marked one.
    const later = text.content.split("\n").length - 1;
    return systemTextLineBreaks(text).length === later ? text : null;
  } catch {
    // A value no token names (NoToken), or a notice read from stored JSON in a shape the string writer itself cannot print.
    return null;
  }
}

function build(notice: MessageChangeNotice): SystemText | null {
  const { shortId, utc, authorRef, listActedOn, UNNAMED_AUTHOR } = messageChangeNoticeValues;
  if (parseAgentExternalSender(notice.author?.externalSender)) return null;
  if (typeof notice.heldByWorker === "string" && notice.heldByWorker) return null;
  const id = shortId(notice.messageId);
  const time = utc(notice.at);
  if (id === null || id === AGENT_ROW_UNPRINTABLE || time === null || !isAgentRowTarget(notice.target)) return null;
  const when = valid(raftUtcTimeToken(time));
  const author = authorRef(notice.author);
  const who = author === UNNAMED_AUTHOR ? raftLine`The author` : raftLine`${valid(raftTargetToken(author))}`;
  const msg = valid(raftMessageIdToken(id));
  const where = valid(raftTargetToken(notice.target));
  const first = notice.change === "deleted"
    ? raftLine`${who} deleted msg=${msg} in ${where} at ${when}. Don't act on it or quote it, and remove what you saved from it (notes, memory, files). It may still be shown to you if it was already on its way.`
    : raftLine`${who} edited msg=${msg} in ${where} at ${when}. You may have read the earlier text, or may still be shown it.`;
  const later: RaftLine[] = [];
  if (notice.change === "edited") {
    if (hasAgentRowText(notice.content)) return null;
    later.push(raftLine`To read it as it is now: ${readCommand(notice.target, id)}`);
  }
  const listed = listActedOn(notice.actedOn);
  if (listed.entries.length > 0) {
    later.push(raftLine`You acted on it:`);
    for (const entry of listed.entries) {
      if (entry.kind === "reminder") return null;
      if (entry.kind === "task") later.push(raftLine`- task ${valid(raftTaskRefToken(entry.ref))}, created from it`);
      else if (entry.kind === "reply") later.push(raftLine`- your reply msg=${valid(raftMessageIdToken(entry.id))} in ${valid(raftTargetToken(entry.target))}`);
      else later.push(raftLine`- your forward of it, msg=${valid(raftMessageIdToken(entry.id))} in ${valid(raftTargetToken(entry.target))}`);
    }
    const steps: RaftLine[] = [];
    if (listed.replies.length > 0) {
      const [target, ...rest] = [...new Set([...listed.replies].reverse().map((reply) => reply.target))];
      const reply = listed.replies.length === 1 ? raftLine`the reply` : raftLine`a reply`;
      steps.push(raftLine`To correct ${reply}, say so in a new message: ${sendCommand(target!)}${others(rest.map(raftTargetToken))}`);
    }
    if (listed.tasks.length > 0) {
      const [ref, ...rest] = listed.tasks;
      const task = listed.tasks.length === 1 ? raftLine`the task` : raftLine`a task`;
      steps.push(raftLine`To close ${task}: ${closeCommand(ref!)}${others(rest.map(raftTaskRefToken))}`);
    }
    if (listed.forwards.length > 0) {
      const [target, ...rest] = [...new Set(listed.forwards.map((forward) => forward.target))];
      steps.push(raftLine`To say so where you forwarded it: ${sendCommand(target!)}${others(rest.map(raftTargetToken))}`);
    }
    later.push(raftLine`Next: check whether these still hold. ${joinRaftLine(steps, ". ")}`);
  }
  return systemTextLines(first, later);
}
