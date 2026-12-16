// Which spec close a plain card draws as its header × (QuestionCardCloseControl,
// as a question card's) rather than in its actions row (#triage:#838, Tenny;
// raft-design #1669). The server's plain-card Close (withPlainCardClose) is a
// Button with `action.kind: "close"` and the label Msg `actionCard.verb.closeCard`:
// that pair, read from the button's own fields, never from the text shown or
// where it sits. Any other close (an invite card's Decline) stays in the row,
// and so does anything this build does not recognize: never dropped.

import type { ActionCardRenderedButton, ActionCardRenderedTree } from "./ActionCardSpecRenderer";

/** The label key of the plain-card Close (withPlainCardClose in packages/shared). */
export const HEADER_CLOSE_LABEL_KEY = "actionCard.verb.closeCard";

/** Whether `button` is the plain-card Close, drawn as the header ×. */
export function isHeaderCloseButton(button: ActionCardRenderedButton): boolean {
  return button.action.kind === "close" && button.label.key === HEADER_CLOSE_LABEL_KEY;
}

/** The id of the first such button in `tree` (in element order); null: none, the row keeps every close. */
export function headerCloseButtonId(tree: ActionCardRenderedTree): string | null {
  for (const [id, node] of Object.entries(tree.elements)) {
    if (node.type === "Button" && isHeaderCloseButton(node.props)) return id;
  }
  return null;
}

/** Whether `tree` has a close the actions row draws: one that is not the header ×. */
export function hasRowCloseButton(tree: ActionCardRenderedTree): boolean {
  return Object.values(tree.elements).some((node) => node.type === "Button" && node.props.action.kind === "close" && !isHeaderCloseButton(node.props));
}
