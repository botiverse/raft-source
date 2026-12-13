/**
 * One agent's archive (the former delete), inside the caller's write
 * transaction: what `DELETE /api/agents/:id` commits (routes/agents.ts
 * archiveAgentAsUser), and what the personal assistant's
 * removal runs for each assistant left (personalAssistantRemoval.ts,
 * #proj-assistant:#41). The caller has authorized it and runs the effects
 * after commit: the provisioning kick, the archive and deletion events, the
 * credential revocation broadcast.
 */
import { agents } from "../db/schema";
import type { DatabaseExecutor } from "../db/index";
import { eq } from "drizzle-orm";
import type { AgentArchiveWorkspaceChoice } from "@botiverse/raft-shared";
import * as agentMigrationService from "./agentMigrationService";
import * as agentService from "./agentService";
import { listAgentJointAudienceChannelIds } from "./actorUpdatedBroadcastService";
import { AgentArchiveError, recordAgentArchive, type AgentArchiveRow } from "./agentArchiveService";
import { APP_BOT_LIFECYCLE_MANAGED } from "./appBotIdentityService";
import { beginProvisionedAgentDeletion } from "./agentRuntimeProvisionService";
import type { ServerAuditContext } from "./integrationAuditService";

export interface ArchivedAgentInTransaction {
  /** A hosted agent: its provider DELETE is queued (kick the provisioning worker after commit). */
  hostedDeletion: boolean;
  archive: AgentArchiveRow;
  releasedTaskIds: string[];
  /**
   * Joint projection channel rooms on other servers that saw the agent, read
   * before its memberships went: send them `actor:invalidated` after commit
   * (emitAgentInvalidatedToJointRooms).
   */
  jointAudienceChannelIds: string[];
}

export async function archiveAgentInTransaction(tx: DatabaseExecutor, input: {
  agentId: string;
  /** Who archives it: the archive row's person and the provider deletion's revoker. */
  userId: string;
  choice: AgentArchiveWorkspaceChoice;
  audit: ServerAuditContext;
}): Promise<ArchivedAgentInTransaction> {
  const { agentId, userId, choice, audit } = input;
  if (await agentMigrationService.getActiveAgentMigration(agentId, tx)) {
    throw new AgentArchiveError("archive_migration_active", 409, "This agent is being migrated. Wait for the migration to finish or cancel it first.");
  }
  // An App-managed bot lives and goes with its App installation; archived
  // here, a later re-add of the bot would meet a deleted agent.
  const [managed] = await tx.select({ installId: agents.managedByAppInstallId, serverId: agents.serverId, assistantOwnerUserId: agents.assistantOwnerUserId })
    .from(agents).where(eq(agents.id, agentId)).limit(1);
  if (managed?.installId) {
    throw new AgentArchiveError(APP_BOT_LIFECYCLE_MANAGED.code, 409, APP_BOT_LIFECYCLE_MANAGED.message);
  }
  // Before deleteAgent clears daemon_id: the archive remembers the Computer.
  const archive = await recordAgentArchive(tx, { agentId, userId, choice, audit });
  // Before deleteAgent removes its channel memberships: the audience comes from them.
  const jointAudienceChannelIds = managed
    ? await listAgentJointAudienceChannelIds(tx, { id: agentId, serverId: managed.serverId, assistantOwnerUserId: managed.assistantOwnerUserId })
    : [];
  const { releasedTaskIds } = await agentService.deleteAgent(agentId, { executor: tx });
  return { hostedDeletion: await beginProvisionedAgentDeletion(tx, agentId, userId, audit), archive, releasedTaskIds, jointAudienceChannelIds };
}
