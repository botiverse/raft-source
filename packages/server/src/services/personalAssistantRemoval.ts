/**
 * The personal assistant was removed (#proj-assistant:#41). Every assistant
 * still there (an agent with `assistant_owner_user_id` set, not archived) is
 * archived as its owner's "delete my assistant" did (the workspace kept), one
 * transaction each: its credentials are revoked and, hosted, its provider
 * DELETE is queued (the provisioning worker, which every replica polls, sends
 * it). Run by scripts/archive-personal-assistants.ts. Its credentials are
 * refused whole meanwhile (middleware/auth.ts, assistant_removed).
 *
 * Re-runnable: an assistant already archived is no longer listed.
 */
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { REMOVED_ASSISTANT_OWNER_ACTION_CARD_TYPE } from "../lib/assistantRemoved";
import { actionCards, agents } from "../db/schema";
import { archiveAgentInTransaction } from "./agentArchiveTransaction";
import { newAuditOperationId } from "./integrationAuditService";

export interface PersonalAssistantRemovalReport {
  /** Assistants not archived yet. */
  toArchive: number;
  /** Archived by this run (0 without `apply`). */
  archived: number;
  /** Archived by this run with a provider DELETE queued. */
  hostedDeletions: number;
  /** Already archived by someone else between the list and the archive. */
  alreadyGone: number;
  /** Refused (for example an agent being migrated): `{ agentId, code }` each, never a name. */
  failed: Array<{ agentId: string; code: string }>;
  /** The ids archived by this run (or that would be, without `apply`). */
  agentIds: string[];
  /**
   * The assistants' owner-action cards still open in owners' DMs: `open`
   * found, `ended` withdrawn by this run (0 without `apply`), so each shows it
   * has ended instead of a live button.
   */
  ownerActionCards: { open: number; ended: number };
}

/**
 * Withdraws every `assistant:owner_action` card still open (`prepared`, not
 * frozen, no decision running). Its card
 * message is updated in place; a client sees it at its next load.
 */
async function endOpenOwnerActionCards(input: { apply: boolean; serverId?: string }): Promise<{ open: number; ended: number }> {
  const rows = await getDb()
    .select({ messageId: actionCards.messageId })
    .from(actionCards)
    .where(and(eq(actionCards.actionType, REMOVED_ASSISTANT_OWNER_ACTION_CARD_TYPE), eq(actionCards.state, "prepared"), ...(input.serverId ? [eq(actionCards.serverId, input.serverId)] : [])))
    .orderBy(actionCards.id);
  const open = rows.map((row) => row.messageId);
  let ended = 0;
  if (input.apply && open.length > 0) {
    const { endPreparedActionCardInTransaction } = await import("./actionCardsService");
    for (const messageId of open) {
      const card = await getDb().transaction((tx) => endPreparedActionCardInTransaction(tx, messageId, "withdrawn", REMOVED_ASSISTANT_OWNER_ACTION_CARD_TYPE));
      if (card) ended += 1;
    }
  }
  return { open: open.length, ended };
}

export async function removePersonalAssistants(input: { apply: boolean; serverId?: string; onArchived?: (agentId: string) => Promise<void> }): Promise<PersonalAssistantRemovalReport> {
  const rows = await getDb()
    .select({ id: agents.id })
    .from(agents)
    .where(and(isNotNull(agents.assistantOwnerUserId), isNull(agents.deletedAt), ...(input.serverId ? [eq(agents.serverId, input.serverId)] : [])))
    .orderBy(agents.createdAt);
  const report: PersonalAssistantRemovalReport = { toArchive: 0, archived: 0, hostedDeletions: 0, alreadyGone: 0, failed: [], agentIds: [], ownerActionCards: { open: 0, ended: 0 } };
  for (const row of rows) {
    report.toArchive += 1;
    report.agentIds.push(row.id);
    if (!input.apply) continue;
    try {
      const outcome = await getDb().transaction(async (tx) => {
        const [locked] = await tx.select({ ownerUserId: agents.assistantOwnerUserId })
          .from(agents)
          .where(and(eq(agents.id, row.id), isNull(agents.deletedAt), isNotNull(agents.assistantOwnerUserId)))
          .for("update");
        if (!locked?.ownerUserId) return null;
        // As its owner's own "delete my assistant": the archive is theirs.
        return archiveAgentInTransaction(tx, { agentId: row.id, userId: locked.ownerUserId, choice: "keep", audit: { actorRole: null, operationId: newAuditOperationId() } });
      });
      if (!outcome) { report.alreadyGone += 1; continue; }
      report.archived += 1;
      if (outcome.hostedDeletion) report.hostedDeletions += 1;
      await input.onArchived?.(row.id);
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "error";
      report.failed.push({ agentId: row.id, code });
    }
  }
  report.ownerActionCards = await endOpenOwnerActionCards(input);
  return report;
}
