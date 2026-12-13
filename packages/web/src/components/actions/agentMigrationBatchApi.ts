// The batch migration confirm page's requests (#wg-agent-migration:#31,
// contract §3–§4): the batch with its live checks, confirm, stop and withdraw,
// under /api/agent-migration-batches (server-scoped as every /api route: the
// client sends the server header). And what the page does on a refusal: the
// one place it compares the server's codes (readAgentMigrationBatchRefusal).

import api from "../../api/client";
import { getApiErrorResponse, refusalSentenceOf } from "../../utils/apiErrorResponse";

export type AgentMigrationBatchCheckName =
  | "permission" | "source_matches" | "no_active_migration" | "target_online"
  | "source_online" | "runtime" | "workspace_size" | "target_disk" | "workers_running";

export interface AgentMigrationBatchCheck {
  check: AgentMigrationBatchCheckName;
  /** `warn`: shown, never blocking (`workers_running`). */
  status: "pass" | "fail" | "unknown" | "warn";
  code?: string;
  /** The single move's sentence for a failure, or a warning's line, as the server wrote it. */
  message?: string;
}

export interface AgentMigrationBatchItemPrecheck {
  index: number;
  agentId: string;
  sourceMachineId: string;
  targetMachineId: string;
  ok: boolean;
  checks: AgentMigrationBatchCheck[];
}

export interface AgentMigrationBatchPrecheck {
  ok: boolean;
  checkedAt: string;
  items: AgentMigrationBatchItemPrecheck[];
}

export type AgentMigrationBatchState = "pending" | "running" | "completed" | "stopped_on_failure" | "expired" | "cancelled";
export type AgentMigrationBatchItemState = "pending" | "running" | "succeeded" | "failed" | "skipped";

export interface AgentMigrationBatchItem {
  index: number;
  agentId: string;
  sourceMachineId: string;
  targetMachineId: string;
  state: AgentMigrationBatchItemState;
  failureCode: string | null;
  failureMessage: string | null;
}

/**
 * GET /api/agent-migration-batches/:id (the fields the page reads). `precheck`:
 * live, only while pending and unexpired by the server's clock (null on a
 * pending batch means it expired). Check names and states the server adds
 * later reach the page as other strings; the page shows them as sent.
 */
export interface AgentMigrationBatchView {
  /** `confirmedAt` null on a cancelled batch: it was withdrawn before anyone confirmed it (else stopped). */
  batch: { id: string; state: AgentMigrationBatchState; manifestSha256: string; expiresAt: string; confirmedAt: string | null };
  items: AgentMigrationBatchItem[];
  precheck: AgentMigrationBatchPrecheck | null;
}

const path = (batchId: string) => `/agent-migration-batches/${encodeURIComponent(batchId)}`;

export async function readAgentMigrationBatch(batchId: string): Promise<AgentMigrationBatchView> {
  return (await api.get<AgentMigrationBatchView>(path(batchId))).data;
}

/** 202 `{ state: "running" }`; the server marks the card executed itself (never mark-executed). */
export async function confirmAgentMigrationBatch(batchId: string, manifestSha256: string): Promise<void> {
  await api.post(`${path(batchId)}/confirm`, { manifestSha256 });
}

/** After the move running now, nothing more starts. */
export async function stopAgentMigrationBatch(batchId: string): Promise<void> {
  await api.post(`${path(batchId)}/stop`, {});
}

/** A server owner or admin takes the card back before anyone confirms it. */
export async function withdrawAgentMigrationBatch(batchId: string): Promise<void> {
  await api.post(`${path(batchId)}/withdraw`, {});
}

/** What the page does with a refused request; `message` is the server's sentence, else `fallback`. */
export type AgentMigrationBatchRefusal =
  /** Some move can't run now: show this precheck in place of the one shown, its failing moves marked. */
  | { kind: "precheck_failed"; message: string; precheck: AgentMigrationBatchPrecheck | null }
  /**
   * The card no longer matches what is true now (an agent left the Computer the
   * card names, or the list is not the one shown): the server's sentence, and
   * its checks when it sent them, shown in place of the ones shown.
   */
  | { kind: "manifest_stale"; message: string; precheck: AgentMigrationBatchPrecheck | null }
  /** Confirmed or withdrawn meanwhile: read it again. */
  | { kind: "not_pending"; message: string }
  /** Expired: no confirming any more. */
  | { kind: "expired"; message: string }
  /** The moves (indexes) this person may not make. */
  | { kind: "permission_denied"; message: string; items: number[] }
  | { kind: "other"; message: string };

function isPrecheck(value: unknown): value is AgentMigrationBatchPrecheck {
  return Boolean(value) && typeof value === "object" && Array.isArray((value as { items?: unknown }).items);
}

/**
 * The refusal's kind by its code (shared REFUSAL_CODES lists each one with
 * this function as the web's reader): BATCH_PRECHECK_FAILED,
 * BATCH_MANIFEST_STALE, BATCH_NOT_PENDING, BATCH_EXPIRED and
 * BATCH_PERMISSION_DENIED. Any other refusal (BATCH_CONFIRM_HUMAN_ONLY,
 * BATCH_WITHDRAW_FORBIDDEN, ...) shows the server's sentence as sent.
 */
export function readAgentMigrationBatchRefusal(err: unknown, fallback: string): AgentMigrationBatchRefusal {
  const message = refusalSentenceOf(err) ?? fallback;
  const response = getApiErrorResponse(err);
  const details = (err as { response?: { data?: { details?: { precheck?: unknown; items?: unknown } } } } | null)?.response?.data?.details;
  switch (response?.code) {
    case "BATCH_PRECHECK_FAILED":
      return { kind: "precheck_failed", message, precheck: isPrecheck(details?.precheck) ? details.precheck : null };
    case "BATCH_MANIFEST_STALE":
      return { kind: "manifest_stale", message, precheck: isPrecheck(details?.precheck) ? details.precheck : null };
    case "BATCH_NOT_PENDING":
      return { kind: "not_pending", message };
    case "BATCH_EXPIRED":
      return { kind: "expired", message };
    case "BATCH_PERMISSION_DENIED":
      return {
        kind: "permission_denied",
        message,
        items: Array.isArray(details?.items) ? details.items.filter((index): index is number => Number.isInteger(index)) : [],
      };
    default:
      return { kind: "other", message };
  }
}
