import type { TraceAttributes } from "@botiverse/raft-shared";
import { traceIdentityHash } from "./traceIdentity";

// One `model_seen.item` event per conversation on `server.agent.model_seen.ingest`:
// which messages the launch's model reported as seen there. Keyed like
// `server.agent_context.returned` (conversation_id_hash; the span carries
// launch_id_hash), so a held send's cut seqs can be matched against a later
// model-seen report of the same launch. Seqs are global, so only the range and
// count are recorded; never ids or content.
export function modelSeenItemTraceAttrs(
  item: { channelId: string; seqs: readonly number[] },
  outcome: "advanced" | "unchanged",
): TraceAttributes {
  const seqs = item.seqs.filter((seq) => Number.isSafeInteger(seq));
  const conversationIdHash = traceIdentityHash("conversation_id_hash", item.channelId);
  return {
    ...(conversationIdHash ? { conversation_id_hash: conversationIdHash } : {}),
    seq_count: seqs.length,
    ...(seqs.length > 0 ? { seq_min: Math.min(...seqs), seq_max: Math.max(...seqs) } : {}),
    outcome,
  };
}
