import { UNKNOWN_NAVIGATION_ENTRY } from "../hooks/useAppNavigate";

/**
 * How a ticket's (or New feedback's) Back reaches the feedback list: a step
 * back through history when the entry behind is the list itself, else the
 * list in place of this entry. Never "whatever page came before": opened from
 * a channel's "View ticket" link, Back stayed out of Feedback (#customer-support:#73).
 */
export function feedbackListBackAction(
  stack: readonly string[],
  listPath: string,
): "back" | "replace" {
  const previous = stack.at(-2);
  if (previous === undefined || previous === UNKNOWN_NAVIGATION_ENTRY) return "replace";
  const previousPath = previous.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
  return previousPath === listPath.replace(/\/+$/, "") ? "back" : "replace";
}
