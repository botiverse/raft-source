import type { AgentAccessRow } from "./agentAccessRows";

/** How many names the card's line names before it says "and N more" (#wg-apps-ux:#20). */
export const SUMMARY_NAMES = 3;
/** How many faces "Who can use it"'s card stacks (FaceStack: the caller slices): four, as App detail v6 draws them. */
export const CARD_FACES = 4;
/** How many agents asking to sign in stay on the detail for an owner or admin; the rest wait in the dialog. */
export const INLINE_PENDING = 3;

/**
 * Some agents by name: up to `SUMMARY_NAMES` of them, or, when there are more, the first
 * `SUMMARY_NAMES - 1` and how many more (never "and 1 more"); `count` is how many in all.
 */
export type SummaryNames = { names: string[]; more: number; count: number };

export function summaryNames(rows: readonly AgentAccessRow[]): SummaryNames | null {
  if (rows.length === 0) return null;
  if (rows.length <= SUMMARY_NAMES) return { names: rows.map((row) => row.name), more: 0, count: rows.length };
  const shown = rows.slice(0, SUMMARY_NAMES - 1);
  return { names: shown.map((row) => row.name), more: rows.length - shown.length, count: rows.length };
}

/**
 * Who "Who can use it"'s card names as turned off (App detail v6, an owner or admin, the App on for
 * every agent): from the same list the dialog draws (switches flipped included), so a switch
 * flipped there updates the card behind the dialog. Null when none is off.
 */
export function turnedOffNames(rows: readonly AgentAccessRow[]): SummaryNames | null {
  return summaryNames(rows.filter((row) => !row.on));
}

/**
 * The agents asking to sign in that stay on the detail, as they need the viewer's decision (one the
 * viewer can't answer, `locked`, is only in the dialog), and how many more the dialog holds; with
 * no dialog (`limit` Infinity: anyone but an owner or admin), all of them.
 */
export function inlinePendingRows(rows: readonly AgentAccessRow[], limit = INLINE_PENDING): { rows: AgentAccessRow[]; more: number } {
  const pending = rows.filter((row) => row.pending && !row.locked);
  return { rows: pending.slice(0, limit), more: Math.max(0, pending.length - limit) };
}
