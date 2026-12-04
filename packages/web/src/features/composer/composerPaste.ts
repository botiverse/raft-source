import type { ComposerField } from "./composerField";

type PastedTextSource = Pick<DataTransfer, "types" | "getData"> | null | undefined;

/** The plain text a paste carries, with line breaks as a textarea keeps them,
 *  or "" when it carries none. */
export function pastedPlainText(source: PastedTextSource): string {
  if (!source || !Array.from(source.types ?? []).includes("text/plain")) return "";
  return source.getData("text/plain").replace(/\r\n?/g, "\n");
}

/** As much of text as fits in the field's maxlength in place of its selection,
 *  never ending inside a surrogate pair. */
function fitToMaxLength(input: ComposerField, text: string): string {
  const max = input.maxLength;
  if (max < 0) return text;
  const { start, end } = input.getSelection();
  const kept = input.getValue().length - (end - start);
  const room = Math.max(0, max - kept);
  if (text.length <= room) return text;
  let fitted = text.slice(0, room);
  const last = fitted.charCodeAt(fitted.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) fitted = fitted.slice(0, -1);
  return fitted;
}

/**
 * Inserts the plain text of a paste into the field from the paste event's own
 * data, as typing it would in an undo step of its own (undo works, the field
 * announces it), so the browser does not read the clipboard a second time to
 * insert (task #777). Returns whether it handled the paste; the caller then
 * cancels the default.
 */
export function insertPastedText(input: ComposerField, source: PastedTextSource): boolean {
  if (!input.isEditable()) return false;
  const pasted = pastedPlainText(source);
  if (!pasted) return false;
  const text = fitToMaxLength(input, pasted);
  if (!text) return true;
  const { start, end } = input.getSelection();
  input.replaceRange({ from: start, to: end, text, mode: "paste" });
  return true;
}
