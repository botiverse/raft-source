import { type DatabaseExecutor } from "../db/index";
import {
  DurableTaskPermanentError,
  durableTaskKind,
  enqueueDurableTask,
  type DurableTaskSpec,
} from "./durableTasks";

// #proj-desktop:#63: a desktop app MCP sign-in whose callback held the provider's code for the app
// gets one RFC 073 durable task, written in the transaction that holds the code. Once the
// completion window has passed it ends the attempt if nobody finished it (the held code deleted,
// the Connection marked `error`). The producer half lives here, apart from the handler
// (managedMcpOAuthAppAttemptCleanup.ts), as agentMigrationChunkCleanupTask.ts does, so the
// callback can write the task without an import cycle.

export interface ManagedMcpOAuthAppAttemptCleanupPayload {
  attemptId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const managedMcpOAuthAppAttemptCleanupSpec: DurableTaskSpec<ManagedMcpOAuthAppAttemptCleanupPayload> = {
  kind: durableTaskKind("managed_mcp.oauth_app_attempt_cleanup"),
  payloadVersion: 1,
  // One conditional write and, under the Connection's lease, one status write.
  leaseMs: 2 * 60_000,
  // Real failures only (a busy Connection lease, the database); waiting for the window defers.
  maxAttempts: 10,
  decode(payload, version) {
    if (
      version !== 1
      || typeof payload !== "object"
      || payload === null
      || !("attemptId" in payload)
      || typeof payload.attemptId !== "string"
      || !UUID.test(payload.attemptId)
    ) {
      throw new DurableTaskPermanentError("MANAGED_MCP_OAUTH_APP_ATTEMPT_CLEANUP_PAYLOAD_INVALID");
    }
    return { attemptId: payload.attemptId };
  },
};

/** Written with the held code, due when the completion window ends. */
export async function enqueueManagedMcpOAuthAppAttemptCleanup(
  executor: DatabaseExecutor,
  attemptId: string,
  now: Date,
  completionExpiresAt: Date,
): Promise<void> {
  await enqueueDurableTask(executor, {
    definition: managedMcpOAuthAppAttemptCleanupSpec,
    payload: { attemptId },
    now,
    dueAt: completionExpiresAt,
  });
}
