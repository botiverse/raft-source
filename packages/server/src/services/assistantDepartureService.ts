/**
 * When a legacy personal assistant's owner leaves the server (removed, or
 * left), the assistant goes with them: archived in the same transaction as the
 * membership removal, its hosted runtime deleted and every credential revoked.
 * Without this, `agents.assistant_owner_user_id` (ON DELETE SET NULL) would
 * later be cleared with the owner's account and the unarchived assistant would
 * become an ordinary agent.
 *
 * Kept until P5 drops the column (#proj-assistant:#41 P5): until then every
 * assistant row not yet archived by scripts/archive-personal-assistants.ts must
 * still leave with its owner.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import { agents } from "../db/schema";
import { recordAgentArchive } from "./agentArchiveService";
import { deleteAgent } from "./agentService";
import { beginProvisionedAgentDeletion } from "./agentRuntimeProvisionService";
import type { ServerAuditContext } from "./integrationAuditService";

export interface DepartedOwnerAssistants {
  agentIds: string[];
  hostedDeletion: boolean;
  /** Canonical tasks whose claims the archived assistants held (deleteAgent), for the caller's post-commit `task:updated`. */
  releasedTaskIds: string[];
}

/** Inside the removal transaction (member row already locked): archive the user's assistants in this server. */
export async function archiveAssistantsOfDepartingOwner(
  tx: DatabaseExecutor,
  input: { serverId: string; ownerUserId: string; actorUserId: string; audit?: ServerAuditContext },
): Promise<DepartedOwnerAssistants> {
  const owned = await tx.select({ id: agents.id }).from(agents).where(and(
    eq(agents.serverId, input.serverId),
    eq(agents.assistantOwnerUserId, input.ownerUserId),
    isNull(agents.deletedAt),
  )).for("update");
  let hostedDeletion = false;
  const releasedTaskIds: string[] = [];
  for (const { id } of owned) {
    // A hosted assistant keeps no workspace on a Computer.
    await recordAgentArchive(tx, { agentId: id, userId: input.actorUserId, choice: "keep", audit: input.audit });
    releasedTaskIds.push(...(await deleteAgent(id, { executor: tx })).releasedTaskIds);
    // recordAgentArchive revoked every credential of the agent (and audited it).
    if (await beginProvisionedAgentDeletion(tx, id, input.actorUserId, input.audit)) hostedDeletion = true;
  }
  return { agentIds: owned.map((row) => row.id), hostedDeletion, releasedTaskIds };
}
