// Agent state history (#wg-rbac:#144): who sees the read log on the web.
// Pure: the server decides (routes/agentStateHistory.ts); this only keeps the
// web from asking what the server refuses. An agent reads other agents'
// states by its own server role (admin: all on its server; member: none), so
// there is nothing to grant and nothing on an agent's profile; Settings ›
// Administration lists every read to owners and admins.
import { isAdminOrOwner } from "@botiverse/raft-shared";
import type { AgentStateReadLogEntry, ServerRole } from "@botiverse/raft-shared";

/** Settings › Administration's server-wide read log: owners and admins only. */
export function canSeeServerStateReads(role: ServerRole | null | undefined): boolean {
  return isAdminOrOwner(role);
}

/** The read log with the next page after it, each read once. */
export function appendStateReads(
  current: readonly AgentStateReadLogEntry[],
  page: readonly AgentStateReadLogEntry[],
): AgentStateReadLogEntry[] {
  const seen = new Set(current.map((read) => read.id));
  return [...current, ...page.filter((read) => !seen.has(read.id))];
}

/** How a failed load reads: 403 (no longer allowed: the section goes away) or anything else (retry). */
export function stateHistoryLoadFailure(error: unknown): "forbidden" | "failed" {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 403 ? "forbidden" : "failed";
}
