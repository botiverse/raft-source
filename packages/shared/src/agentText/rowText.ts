/**
 * Someone else's text under a row (#wg-ax:#102). A row is a line of Raft's
 * in a list an agent is given without asking (an inbox row, a task in the
 * idle-task notice, an Artifact notice, a reaction notice): not a message, so
 * it has no `[raft …]` frames. With the frames writing on
 * (RAFT_MESSAGE_FRAMES_WRITING) the row's own line holds only closed values,
 * and each text someone else wrote stands on lines of its own right under
 * it, every line behind `  │ ` (quoteAgentBodyLines), unchanged. What Raft
 * says about a text (which text it is, that it was cut) is a line of Raft's:
 * a label line above it (`  title:`), a note line after it (`  (preview
 * cut)`).
 */
import { AGENT_BODY_LINE_SEPARATOR, quoteAgentBodyLines } from "../agentMessageText";
import { isRaftFrameHandle } from "./attachedFrames";
import { isRaftHeaderTarget, raftHoldsLineBreak } from "./attachedFramesWrite";

/** One text under a row. `label`: what it is (`title`); `cut`: Raft cut it short, and `cutNote` is what Raft adds to saying so (a command for the whole text). */
export type AgentRowText = { label: string; text: string; cut?: boolean; cutNote?: string };

const SEPARATORS = new RegExp(AGENT_BODY_LINE_SEPARATOR.source, "g");

/** Whether a text has anything to show: not empty, and not only whitespace and line breaks. */
export function hasAgentRowText(text: string | null | undefined): text is string {
  return typeof text === "string" && text.replace(SEPARATORS, "").trim().length > 0;
}

/**
 * The lines of a row's texts, in order. `labels`: `always` prints a label
 * line above each text; `several` prints them only when the row has more
 * than one text (the row's line already says what its one text is).
 */
export function formatAgentRowTexts(texts: readonly AgentRowText[], labels: "always" | "several" = "always"): string[] {
  const shown = texts.filter((entry) => hasAgentRowText(entry.text));
  const labelled = labels === "always" || shown.length > 1;
  return shown.flatMap((entry) => [
    ...(labelled ? [`  ${entry.label}:`] : []),
    quoteAgentBodyLines(entry.text),
    ...(entry.cut ? [`  (${entry.label} cut${entry.cutNote ? `; ${entry.cutNote}` : ""})`] : []),
  ]);
}

/**
 * A row's texts where one kind needs no label when it stands alone (`sole`: a
 * task's or an Artifact's `title`, a comment's own text: the row's line says
 * what it is). Any other text, and every text of a row that has several, has
 * its label line.
 */
export function formatAgentRowTextsUnder(texts: readonly AgentRowText[], sole: string): string[] {
  const shown = texts.filter((entry) => hasAgentRowText(entry.text));
  return formatAgentRowTexts(shown, shown.length === 1 && shown[0]!.label === sole ? "several" : "always");
}

/**
 * One plain sentence of Raft's as a row's own line may hold it (a refusal's
 * reason, a hint's copy and command): a string on one line with no bracket,
 * gutter or control character, so it cannot read as a frame or a header.
 * Anything else goes under the line, behind the gutter.
 */
export function isAgentRowPlainSentence(value: unknown, maxChars = 300): value is string {
  return typeof value === "string" && value.length <= maxChars && !raftHoldsLineBreak(value) && !/[\[\]│\p{Cc}]/u.test(value);
}

/** `@name` when the name is a handle (isRaftFrameHandle), else null: a row's line names nobody it cannot name as a handle. */
export function agentRowHandle(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const handle = `@${name}`;
  return isRaftFrameHandle(handle) ? handle : null;
}

/** The longest target a row's line prints. The header type caps an App's ref (200) but not its key, and an App chooses both. */
export const AGENT_ROW_TARGET_MAX_CHARS = 300;

/** Whether a row's line may print this target: the same closed type as a message header's `target=`, and no longer than AGENT_ROW_TARGET_MAX_CHARS. */
export function isAgentRowTarget(target: unknown): target is string {
  return typeof target === "string" && target.length <= AGENT_ROW_TARGET_MAX_CHARS && isRaftHeaderTarget(target);
}

/** What a row's line prints where a value failed its closed type and the row cannot go without it. */
export const AGENT_ROW_UNPRINTABLE = "?";

/** An Artifact's id as the Server makes them (`pt_abc`; a comment's, a review's and an image's read the same). */
export const AGENT_ROW_ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
