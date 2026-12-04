import type { AgentAccessList, AgentAccessRow } from "./agentAccessRows";

/** How many names a summary line names before it says "and N more" (#wg-apps-ux:#20). */
export const SUMMARY_NAMES = 3;
/** How many faces the Selected agents summary stacks. */
export const SUMMARY_FACES = 3;
/** How many agents asking to sign in stay on the detail; the rest wait in the dialog. */
export const INLINE_PENDING = 3;

/**
 * Some agents by name: up to `SUMMARY_NAMES` of them, or, when there are more, the first
 * `SUMMARY_NAMES - 1` and how many more (never "and 1 more"); `count` is how many in all.
 */
export type SummaryNames = { names: string[]; more: number; count: number };

export type AgentAccessSummary =
  /** An owner or admin, the App on for every agent (All agents, or an App built here with the server vouch on). */
  | { kind: "all"; total: number; off: SummaryNames | null }
  /** An owner or admin, only the agents turned on (Selected agents, or an App built here without the vouch). */
  | { kind: "selected"; faces: AgentAccessRow[]; on: SummaryNames | null }
  /**
   * Anyone else: the agents they may switch. All agents: who of theirs is turned off;
   * Selected agents: who of theirs is on, with their faces.
   */
  | { kind: "yours"; mode: "all" | "selected"; onCount: number; total: number; faces: AgentAccessRow[]; names: SummaryNames | null };

export function summaryNames(rows: readonly AgentAccessRow[]): SummaryNames | null {
  if (rows.length === 0) return null;
  if (rows.length <= SUMMARY_NAMES) return { names: rows.map((row) => row.name), more: 0, count: rows.length };
  const shown = rows.slice(0, SUMMARY_NAMES - 1);
  return { names: shown.map((row) => row.name), more: rows.length - shown.length, count: rows.length };
}

/**
 * The line the installed App's detail keeps of "Who can use it" in place of its agent list
 * (#wg-apps-ux:#20): its length never depends on how many agents there are; the list itself is in
 * the "Choose agents" dialog. Built from the same list the dialog draws (switches flipped
 * included), so a switch flipped there updates it behind the dialog. `mode` is what the App
 * reaches: an installation's range, or for an App built here its server vouch (on: all).
 * Null when there is nothing to sum up: no agents listed for this viewer.
 */
export function buildAgentAccessSummary(list: AgentAccessList, mode: "all" | "selected", isAdmin: boolean): AgentAccessSummary | null {
  const { rows } = list;
  if (rows.length === 0) return null;
  const on = rows.filter((row) => row.on);
  const off = rows.filter((row) => !row.on);
  if (!isAdmin) {
    return {
      kind: "yours",
      mode,
      onCount: on.length,
      total: rows.length,
      faces: mode === "selected" ? on.slice(0, SUMMARY_FACES) : [],
      names: summaryNames(mode === "all" ? off : on),
    };
  }
  if (mode === "all") return { kind: "all", total: rows.length, off: summaryNames(off) };
  return { kind: "selected", faces: on.slice(0, SUMMARY_FACES), on: summaryNames(on) };
}

/**
 * The agents asking to sign in that stay on the detail, as they need the viewer's decision (one the
 * viewer can't answer, `locked`, is only in the dialog), and how many more the dialog holds.
 */
export function inlinePendingRows(rows: readonly AgentAccessRow[]): { rows: AgentAccessRow[]; more: number } {
  const pending = rows.filter((row) => row.pending && !row.locked);
  return { rows: pending.slice(0, INLINE_PENDING), more: Math.max(0, pending.length - INLINE_PENDING) };
}
