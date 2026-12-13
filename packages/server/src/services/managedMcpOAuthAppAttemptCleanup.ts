import { eq } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { managedMcpOAuthAttempts } from "../db/schema";
import { recordTraceEvent } from "../tracing/semanticTrace";
import {
  managedMcpOAuthAppAttemptCleanupSpec,
  type ManagedMcpOAuthAppAttemptCleanupPayload,
} from "./managedMcpOAuthAppAttemptCleanupTask";
import {
  DurableTaskDeferral,
  DurableTaskRegistry,
  type DurableTaskDefinition,
} from "./durableTasks";
import {
  failManagedMcpOAuthAppAttempt,
  MANAGED_MCP_APP_COMPLETING_GRACE_MS,
} from "./managedMcpOAuthService";

// #proj-desktop:#63: ends a desktop app MCP sign-in nobody finished. One RFC 073 durable task per
// attempt whose callback held the provider's code (managedMcpOAuthAppAttemptCleanupTask.ts), due
// when the completion window ends. The window itself is enforced by the completion's own claim
// (it refuses an expired attempt), so a late task never lets an expired code be used; this only
// removes the held code from the database and tells the Connection the sign-in did not finish.
// A new sign-in and a disconnect clear the held code at once, without waiting for this.

/**
 * When the attempt may be ended: `awaiting_app` at the window's end, `completing` one lease later
 * (the completion that claimed it gets its full lease; past that it died mid-way). Null: nothing
 * left to do (finished, failed, replaced, or gone with its Connection).
 */
export function managedMcpOAuthAppAttemptDueAt(row: Pick<typeof managedMcpOAuthAttempts.$inferSelect, "status" | "completionExpiresAt">): Date | null {
  if (!row.completionExpiresAt) return null;
  if (row.status === "awaiting_app") return row.completionExpiresAt;
  if (row.status === "completing") return new Date(row.completionExpiresAt.getTime() + MANAGED_MCP_APP_COMPLETING_GRACE_MS);
  return null;
}

export async function runManagedMcpOAuthAppAttemptCleanup(
  payload: ManagedMcpOAuthAppAttemptCleanupPayload,
  deps: { now?: () => Date } = {},
): Promise<void> {
  const now = deps.now ?? currentDate;
  const read = async () => {
    const [row] = await getDb()
      .select({ status: managedMcpOAuthAttempts.status, completionExpiresAt: managedMcpOAuthAttempts.completionExpiresAt })
      .from(managedMcpOAuthAttempts)
      .where(eq(managedMcpOAuthAttempts.id, payload.attemptId))
      .limit(1);
    return row ?? null;
  };
  const row = await read();
  const dueAt = row ? managedMcpOAuthAppAttemptDueAt(row) : null;
  if (!row || !dueAt) {
    recordTraceEvent("server.managed_mcp.oauth_app_attempt_cleanup", { outcome: row ? "already_ended" : "attempt_gone" });
    return;
  }
  const at = now();
  if (dueAt.getTime() > at.getTime()) {
    throw new DurableTaskDeferral(dueAt.getTime() - at.getTime(), "MANAGED_MCP_OAUTH_APP_ATTEMPT_CLEANUP_WAIT_WINDOW");
  }
  const outcome = await failManagedMcpOAuthAppAttempt(payload.attemptId, "due", at);
  if (outcome === "skipped") {
    // It moved on between the read and the write (finished, or an awaiting_app claimed right at the
    // end of its window): look again once a `completing` one would be due.
    const again = await read();
    const nextDueAt = again ? managedMcpOAuthAppAttemptDueAt(again) : null;
    if (nextDueAt) {
      throw new DurableTaskDeferral(Math.max(0, nextDueAt.getTime() - at.getTime()), "MANAGED_MCP_OAUTH_APP_ATTEMPT_CLEANUP_WAIT_COMPLETING");
    }
  }
  // Ids and the outcome only; never a code, verifier or token.
  recordTraceEvent("server.managed_mcp.oauth_app_attempt_cleanup", { outcome: outcome === "failed" ? `expired_${row.status}` : "already_ended" });
}

const managedMcpOAuthAppAttemptCleanupDefinition: DurableTaskDefinition<ManagedMcpOAuthAppAttemptCleanupPayload> = {
  ...managedMcpOAuthAppAttemptCleanupSpec,
  errorCode(error) {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^managed_mcp_[a-z_]+$/.test(code)
      ? code.toUpperCase()
      : "MANAGED_MCP_OAUTH_APP_ATTEMPT_CLEANUP_ERROR";
  },
  async handle(payload) {
    await runManagedMcpOAuthAppAttemptCleanup(payload);
  },
};

// Its own recovery lane on every replica, independent of the legacy DURABLE_TASKS_ENABLED switch
// (as agentMigrationChunkCleanupRegistry). A replica that does not know the kind never claims its
// tasks (claims filter by kind); the flag mcp_desktop_app_completion, which gates every producer,
// is turned on only after every replica registers it.
export const managedMcpOAuthAppAttemptCleanupRegistry = new DurableTaskRegistry().register(managedMcpOAuthAppAttemptCleanupDefinition);
