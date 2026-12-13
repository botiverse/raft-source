import { matchedCombo, matchesShortcut } from "../shortcuts/dispatcher";
import { SHORTCUT_COMMANDS, scopesOverlap } from "../shortcuts/registry";
import type { ComposerField } from "./composerField";
import type { ComposerInlineToolId } from "./composerMarkdown";
import { toggleComposerFormat } from "./composerFormatToggle";
import { isImeComposing } from "./composerSendKey";
import type { ComposerKeyboardEvent } from "./composerSendKey";

/**
 * The format bar's inline tools on the keyboard (cindyz): ⌘B / Ctrl+B bold,
 * ⌘I italic, ⌘⇧X strikethrough, ⌘E code, ⌘⇧U link (Slack's; ⌘K stays the
 * app's search, Kirby). Each does exactly what its bar button does: it
 * toggles the format (composerFormatToggle.ts) through the composer's
 * `ComposerField`, so the textarea and the live Markdown editor make the same
 * text for the same keys (Tenny's condition 5).
 * Registry commands (shortcuts/registry.ts), so the panel lists them and a
 * person may change them.
 */
export const COMPOSER_FORMAT_SHORTCUTS: Readonly<Record<ComposerInlineToolId, string>> = {
  bold: "format-bold",
  italic: "format-italic",
  strikethrough: "format-strikethrough",
  code: "format-code",
  link: "format-link",
};

const ENTRIES = Object.entries(COMPOSER_FORMAT_SHORTCUTS) as ReadonlyArray<[ComposerInlineToolId, string]>;
const FORMAT_IDS = new Set(Object.values(COMPOSER_FORMAT_SHORTCUTS));
/** The other commands that can take a key while the focus is in the composer's field. */
const OTHER_COMMANDS = SHORTCUT_COMMANDS.filter((command) => !FORMAT_IDS.has(command.id) && command.textField !== "never" && scopesOverlap("composer", command.scope));

/**
 * Another command has these keys too: a person's own change (sidebar on ⌘B) the defaults never make (the
 * registry's conflict check). The person chose those keys for it, so the format shortcut gives them up: this
 * handler runs before the registry's dispatcher, which would otherwise find the key taken.
 */
function takenByAnotherCommand(event: ComposerKeyboardEvent): boolean {
  return OTHER_COMMANDS.some((command) => matchedCombo(command, event) !== undefined);
}

/**
 * A keydown in the composer's field that is a format shortcut: takes the key
 * (preventDefault, so the browser's ⌘B / ⌘I and the editor's own binding stay
 * out) and toggles the tool's format as one undo step of its own. Never while
 * an input method composes, nor on keys the person gave another command; a
 * held key writes once. True when it took the key.
 */
export function handleComposerFormatShortcut(event: ComposerKeyboardEvent, field: ComposerField | null): boolean {
  // An IME's "Process" key sits on a letter's physical key: never a shortcut.
  if (!field || isImeComposing(event) || event.key === "Process" || !field.hasFocus()) return false;
  const match = ENTRIES.find(([, id]) => matchesShortcut(event, id));
  if (!match || takenByAnotherCommand(event)) return false;
  event.preventDefault();
  if (!event.repeat) toggleComposerFormat(field, match[0], "paste");
  return true;
}
