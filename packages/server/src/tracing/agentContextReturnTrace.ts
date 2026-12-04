import type { Tracer } from "@botiverse/raft-shared";
import { recordTraceEvent } from "./semanticTrace";
import { launchIdHashAttrs, traceAgentIdHash, traceIdentityHash } from "./traceIdentity";

// Glimpse, input-side duplication (layer 1, "what the server offered"): one
// standalone event each time the server returns message bodies to an agent —
// a history read, the context a hold brings back, a delivery. Seqs only, never
// content or message ids. Overlapping [seq_min, seq_max] ranges for the same
// model context and conversation are a span the server offered again. It is an upper
// bound: CLI and SDK fold what the model already saw (glimpse) after this, so
// the reduction glimpse makes on reads shows only in the client render counts
// (layer 2). Message seqs are global, not per conversation, so a seq gap
// count would be meaningless; every return here is a contiguous window of its
// conversation (a delivery is one message).
//
// Launch and context come only from the daemon (`X-Agent-Launch-Id`,
// `X-Agent-Context-Id` on its agent API requests): it is the authority on
// both, and a context changes on compaction within one launch. A delivery
// carries neither: the server's cached expected launch is per instance and can
// be stale, so a delivery is placed in a launch from the daemon's own events.

export const AGENT_CONTEXT_RETURNED_EVENT = "server.agent_context.returned";

export type AgentContextReturnSource = "history" | "hold" | "attach" | "delivery";

const DAEMON_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

function daemonIdFromHeader(value: unknown): string | null {
  return typeof value === "string" && DAEMON_ID_PATTERN.test(value) ? value : null;
}

/** The launch and model context a daemon sends with an agent API request, each when well formed. */
export function agentRequestContextFromHeaders(headers: Record<string, unknown>): { launchId: string | null; contextId: string | null } {
  return {
    launchId: daemonIdFromHeader(headers["x-agent-launch-id"]),
    contextId: daemonIdFromHeader(headers["x-agent-context-id"]),
  };
}

export function recordAgentContextReturned(input: {
  source: AgentContextReturnSource;
  agentId: string;
  channelId: string;
  launchId?: string | null;
  contextId?: string | null;
  seqs: readonly unknown[];
  /**
   * What a hold or attach did with the rows it showed (#wg-ax:#41, flag
   * `held_cut_preview_unseen_v0`). Counts and booleans only.
   */
  heldOutcome?: {
    /** Whether the flag was on for this hold. */
    cutPreviewUnseen: boolean;
    /** Rows shown only as a cut preview (or with attachments), whether or not the flag is on. */
    rowsCut: number;
    /** Whether the read position moved to the latest seq. */
    readAdvanced: boolean;
    /** With the flag on, rows the rerun attested (`seenExactSeqs`) kept the read position where it is. */
    readAdvanceSkipped: boolean;
    /** Rows shown whole that were not covered by a move to the latest seq. Equals rowsAdvancedPartial + rowsWholeAfterFirstProblem. */
    rowsWholeLeftUnread: number;
    /** Of rowsWholeLeftUnread: whole rows before the first problem row, read by a partial advance (#wg-ax:#41 6a2ec987). */
    rowsAdvancedPartial: number;
    /** Of rowsWholeLeftUnread: whole rows after the first problem row (cut, attested or omitted), which stay unread. */
    rowsWholeAfterFirstProblem: number;
    /** Rows the rerun attested as seen (`seenExactSeqs`, between the boundary and the latest seq) that stay unread because they kept the read position where it is; 0 unless `readAdvanceSkipped`. */
    attestedRowsHeldBack: number;
    /**
     * The boundary the hold counted from, and where it came from
     * (`client_seen` | `client_seen_exact` | `thread_parent` | `none`), so a
     * hold whose count disagrees with `raft message read --unread` can be
     * read from the event (#wg-ax:#41 5a4e5ea0).
     */
    boundarySeq?: number;
    boundarySource?: string;
    /** How many seqs the request attested in `seenExactSeqs`. */
    seenExactCount?: number;
    /** The count the hold told the agent ("N new messages"); holds only. */
    holdCount?: number;
  };
}, fallbackTracer?: Tracer): void {
  const seqs = input.seqs
    .map((seq) => Number(seq))
    .filter((seq) => Number.isInteger(seq) && seq > 0);
  if (seqs.length === 0) return;
  const agentIdHash = traceAgentIdHash(input.agentId);
  const conversationIdHash = traceIdentityHash("conversation_id_hash", input.channelId);
  const contextIdHash = traceIdentityHash("context_id_hash", input.contextId);
  recordTraceEvent(AGENT_CONTEXT_RETURNED_EVENT, {
    source: input.source,
    seq_min: Math.min(...seqs),
    seq_max: Math.max(...seqs),
    seq_count: seqs.length,
    launch_id_present: Boolean(input.launchId),
    ...(input.launchId ? { launch_id: input.launchId } : {}),
    // The keyed hash joins this event with the wake breaker's events, which
    // carry only the hash (traceIdentity.ts).
    ...launchIdHashAttrs(input.launchId),
    context_id_present: Boolean(input.contextId),
    ...(input.contextId ? { context_id: input.contextId } : {}),
    ...(contextIdHash ? { context_id_hash: contextIdHash } : {}),
    ...(agentIdHash ? { agent_id_hash: agentIdHash } : {}),
    ...(conversationIdHash ? { conversation_id_hash: conversationIdHash } : {}),
    ...(input.heldOutcome ? {
      cut_preview_unseen: input.heldOutcome.cutPreviewUnseen,
      rows_cut: input.heldOutcome.rowsCut,
      read_advanced: input.heldOutcome.readAdvanced,
      read_advance_skipped: input.heldOutcome.readAdvanceSkipped,
      rows_whole_left_unread: input.heldOutcome.rowsWholeLeftUnread,
      rows_advanced_partial: input.heldOutcome.rowsAdvancedPartial,
      rows_whole_after_first_problem: input.heldOutcome.rowsWholeAfterFirstProblem,
      attested_rows_held_back: input.heldOutcome.attestedRowsHeldBack,
      ...(input.heldOutcome.boundarySeq !== undefined ? { boundary_seq: input.heldOutcome.boundarySeq } : {}),
      ...(input.heldOutcome.boundarySource !== undefined ? { boundary_source: input.heldOutcome.boundarySource } : {}),
      ...(input.heldOutcome.seenExactCount !== undefined ? { seen_exact_count: input.heldOutcome.seenExactCount } : {}),
      ...(input.heldOutcome.holdCount !== undefined ? { hold_count: input.heldOutcome.holdCount } : {}),
    } : {}),
  }, fallbackTracer);
}
