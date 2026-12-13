import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";

/**
 * Audit tables whose key to servers is ON DELETE RESTRICT (production only
 * ever soft-deletes a server; migration audit_fks_to_servers_restrict). Their
 * agent keys are RESTRICT too, and each row's agent is one of its server's.
 */
const AUDIT_TABLES_BY_SERVER = [
  "server_member_role_audit_events",
  "server_membership_agreement_audit",
  "server_lab_audit_events",
  "integration_audit_events",
  "agent_config_change_events",
  "agent_operator_events",
] as const;

/**
 * For a disposable database's cleanup only (Playwright scenarios, the docs
 * fixture), as the owner: delete the audit records of the servers about to
 * be hard-deleted, so the RESTRICT keys let the servers (and their agents)
 * go. Production never does this: the runtime role cannot delete audit rows.
 */
export async function deleteAuditRowsOfServersForDisposableDatabase(executor: DatabaseExecutor, serverIds: readonly string[]): Promise<void> {
  if (serverIds.length === 0) return;
  const ids = sql.join(serverIds.map((id) => sql`${id}::uuid`), sql`, `);
  for (const table of AUDIT_TABLES_BY_SERVER) {
    await executor.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE server_id IN (${ids})`);
  }
  await executor.execute(sql`DELETE FROM announcement_audit_events
    WHERE actor_agent_id IN (SELECT id FROM agents WHERE server_id IN (${ids}))`);
}
