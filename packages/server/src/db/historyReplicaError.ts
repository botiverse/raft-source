import { transientTransactionSqlState } from "./transientTransactionRetry";

export type HistoryRefusalReason = "inventory_unavailable" | "redis_unavailable" | "watermark_missing" |
  "no_quorum" | "replay_behind" | "capacity" | "unsupported_credential" | "replica_conflict" |
  "unexpected_writer" | "timeout" | "client_closed" | "local_probe" | "auth_unavailable" | "read_failed";

export class HistoryReadError extends Error {
  constructor(readonly reason: HistoryRefusalReason) { super(reason); }
}

export function historyRefusalReason(error: unknown): HistoryRefusalReason {
  if (error instanceof HistoryReadError) return error.reason;
  if (error instanceof Error && (error as Error & { code?: string }).code === "57014") return "timeout";
  return transientTransactionSqlState(error) === "40001" ? "replica_conflict" : "read_failed";
}
