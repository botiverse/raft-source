import type { ComposerEditMode, ComposerField } from "./composerField";

/**
 * The expanded composer's formatting tools (#triage:#629, cindyz): each one
 * writes Markdown into the text, the same text a person could type, so the
 * message is sent and drawn exactly as before.
 *  - `wrap`: around the selection (`**bold**`); with nothing selected the
 *    caret lands between the two marks.
 *    `ownLines`: the marks sit on lines of their own (a code fence), so a
 *    line break goes before or after where the text does not already break.
 *  - `line`: at the start of each line the selection touches (`- `, `> `); a
 *    selection that ends just after a line break leaves the next line alone.
 */
export type ComposerMarkdownTool =
  | { kind: "wrap"; before: string; after: string; ownLines?: true }
  | { kind: "line"; prefix: string };

/**
 * The format bar's inline tools, the marks each writes. Their keyboard
 * shortcuts (composerFormatShortcuts.ts) write the same marks.
 */
export const COMPOSER_INLINE_TOOLS = {
  bold: { kind: "wrap", before: "**", after: "**" },
  italic: { kind: "wrap", before: "_", after: "_" },
  strikethrough: { kind: "wrap", before: "~~", after: "~~" },
  code: { kind: "wrap", before: "`", after: "`" },
  link: { kind: "wrap", before: "[", after: "](https://)" },
} as const satisfies Record<string, ComposerMarkdownTool>;

export type ComposerInlineToolId = keyof typeof COMPOSER_INLINE_TOOLS;

export interface ComposerMarkdownEdit {
  /** The range the insertion replaces. */
  start: number;
  end: number;
  text: string;
  /** The selection after the insertion. */
  selectionStart: number;
  selectionEnd: number;
}

/** What `tool` inserts into `value` with the selection `start`..`end`. */
export function composerMarkdownEdit(value: string, start: number, end: number, tool: ComposerMarkdownTool): ComposerMarkdownEdit {
  if (tool.kind === "wrap") {
    const selected = value.slice(start, end);
    const before = tool.ownLines && start > 0 && value[start - 1] !== "\n" ? `\n${tool.before}` : tool.before;
    const after = tool.ownLines && end < value.length && value[end] !== "\n" ? `${tool.after}\n` : tool.after;
    const text = `${before}${selected}${after}`;
    const innerStart = start + before.length;
    return { start, end, text, selectionStart: innerStart, selectionEnd: innerStart + selected.length };
  }
  const stop = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const lines = value.slice(lineStart, stop).split("\n");
  const text = lines.map((line) => `${tool.prefix}${line}`).join("\n");
  const caret = lineStart + text.length;
  return { start: lineStart, end: stop, text, selectionStart: start === end ? caret : lineStart, selectionEnd: caret };
}

/**
 * Applies `tool` to the field as typing would, so the field's Undo takes it
 * back and the composer's change handler sees it. `mode` "paste": in an undo
 * step of its own, never joined with what was typed just before (a shortcut).
 */
export function applyComposerMarkdown(input: ComposerField, tool: ComposerMarkdownTool, mode: Extract<ComposerEditMode, "typing" | "paste"> = "typing") {
  if (!input.isEditable()) return;
  const { start, end } = input.getSelection();
  const edit = composerMarkdownEdit(input.getValue(), start, end, tool);
  input.replaceRange({
    from: edit.start,
    to: edit.end,
    text: edit.text,
    selection: { start: edit.selectionStart, end: edit.selectionEnd },
    mode,
  });
}
