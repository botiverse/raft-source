// Which rows a hold handed to the agent (#wg-ax:#41, flag
// `held_cut_preview_unseen_v0`). A hold shows each unseen message as a
// preview cut at THREAD_WINDOW_PREVIEW_CHARS; a cut preview is a pointer to
// read the message, not the message, so it must not move the agent's read
// position or acknowledge the delivery. The hold itself is still recorded
// (gate_triggered, server.agent_context.returned), so the same write's rerun
// is not held again on the same rows.

import { agentHoldMessageShownWhole, HELD_CUT_PREVIEW_UNSEEN_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { evaluateFeatureFlag } from "./featureFlagService";

/** Whether cut previews stop counting as read on this server (an evaluation failure reads as off: today's behaviour). */
export async function heldCutPreviewUnseenEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: HELD_CUT_PREVIEW_UNSEEN_FEATURE_FLAG_KEY, serverId })).enabled === true;
  } catch (err) {
    console.error("[HeldContext] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

/**
 * The seqs of the held rows that were handed to the agent: every row with a
 * seq when the flag is off, only the rows whose preview is their whole text
 * when it is on.
 */
export function heldSeqsHandedOver(heldMessages: readonly unknown[], cutPreviewUnseen: boolean): number[] {
  // The same whole-row test the daemon and the CLI's window use (not cut, no
  // attachments), so the Server and the Computer cannot disagree.
  return heldMessages
    .filter((message) => !cutPreviewUnseen || agentHoldMessageShownWhole(message))
    .map((message) => Number((message as { seq?: unknown }).seq))
    .filter((seq) => Number.isInteger(seq) && seq > 0);
}

export type HeldReadAdvance = {
  /**
   * `full`: every counted row was handed over whole, the position moves to
   * latestSeq. `partial`: it moves to the last whole row before the first
   * problem row. `none`: the first problem row comes first, nothing moves.
   */
  kind: "full" | "partial" | "none";
  /** Where the read position moves; null for `none`. */
  throughSeq: number | null;
  /** Whole rows counted read only because of a partial advance. */
  rowsAdvancedPartial: number;
  /** Whole rows at or after the first problem row, which stay unread. */
  rowsWholeAfterFirstProblem: number;
};

/**
 * How far a hold may move the agent's read position (#wg-ax:#41 6a2ec987).
 *
 * A problem row is one the hold did not hand over whole: a cut preview, a row
 * the agent attests in seenExactSeqs (an earlier hold may have shown it only
 * cut), or a row the context cap left out (the window keeps the newest rows,
 * so omitted rows are the oldest). The position stays strictly before the
 * first problem row, so it and every row after it stay unread (the floor set
 * in 4d3b6e2c); whole rows before it are read. With the flag off nothing
 * changes: the position moves only when every counted row was shown.
 */
export function heldReadAdvance(input: {
  heldMessages: readonly unknown[];
  cutPreviewUnseen: boolean;
  /** Rows the hold counts (shown or not), excluding the attested ones. */
  countedRows: number;
  latestSeq: number;
  /** The agent's attested rows; only those after the boundary matter. */
  seenExactSeqs?: readonly number[];
  boundarySeq: number;
}): HeldReadAdvance {
  const shown = input.heldMessages
    .map((message) => ({ seq: Number((message as { seq?: unknown }).seq), whole: !input.cutPreviewUnseen || agentHoldMessageShownWhole(message) }))
    .filter((row) => Number.isInteger(row.seq) && row.seq > 0)
    .sort((a, b) => a.seq - b.seq);
  const attested = input.cutPreviewUnseen
    ? (input.seenExactSeqs ?? []).filter((seq) => seq > input.boundarySeq && seq <= input.latestSeq)
    : [];
  const omitted = input.countedRows > shown.length;
  const cutSeqs = shown.filter((row) => !row.whole).map((row) => row.seq);
  if (!omitted && cutSeqs.length === 0 && attested.length === 0) {
    return { kind: "full", throughSeq: input.latestSeq, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 0 };
  }
  const wholeRows = shown.filter((row) => row.whole);
  // Omitted rows are older than every shown row, so they come first.
  const firstProblemSeq = !input.cutPreviewUnseen || omitted
    ? Number.NEGATIVE_INFINITY
    : Math.min(...cutSeqs, ...attested);
  const before = wholeRows.filter((row) => row.seq < firstProblemSeq);
  const throughSeq = before.length > 0 ? before[before.length - 1].seq : null;
  return {
    kind: throughSeq === null ? "none" : "partial",
    throughSeq,
    rowsAdvancedPartial: before.length,
    rowsWholeAfterFirstProblem: wholeRows.length - before.length,
  };
}
