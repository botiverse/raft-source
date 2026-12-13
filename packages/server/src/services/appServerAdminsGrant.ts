import { APP_SERVER_ADMINS_GROUP } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import * as integrationAuditService from "./integrationAuditService";

/**
 * Where an installation's approved groups came to include `server_admins`:
 * an admin's install consent (`install`), an admin's Approve update
 * (`approve_update`), or the installation on the App's own Server taking
 * the declaration an owner or admin of that Server saved (`source_server`).
 */
export type ServerAdminsGrantVia = "install" | "approve_update" | "source_server";

/**
 * `installation.server_admins_granted` (#proj-apps:#137, Tenny 5b15d531),
 * written in the caller's transaction when an installation's approved groups
 * gain `server_admins` (the owners/admins list): not on a write that keeps
 * it, again after it was taken away and approved anew. Every TypeScript path
 * that writes approved groups calls this. Not covered: the marketplace
 * reviewer's SQL functions (permission review, publish review), which write
 * only the installation on the App's own Server, whose owner or admin saved
 * the declaration, and audit the review there (app.outbound_permission_approved).
 */
export async function recordServerAdminsGrantIfAdded(executor: DatabaseExecutor, input: {
  serverId: string;
  clientId: string;
  clientKey: string;
  installationId: string;
  grantRevision: number;
  priorGroups: readonly string[];
  nextGroups: readonly string[];
  actor: { type: "human"; id: string } | { type: "system" };
  via: ServerAdminsGrantVia;
}): Promise<boolean> {
  if (input.priorGroups.includes(APP_SERVER_ADMINS_GROUP) || !input.nextGroups.includes(APP_SERVER_ADMINS_GROUP)) return false;
  await integrationAuditService.recordIntegrationAuditEvent({
    serverId: input.serverId,
    clientId: input.clientId,
    eventType: "installation.server_admins_granted",
    outcome: "success",
    source: "api",
    actor: input.actor,
    subject: { type: "app", id: input.clientId },
    target: { type: "installation", id: input.installationId },
    metadata: {
      clientKey: input.clientKey,
      installationId: input.installationId,
      grantRevision: input.grantRevision,
      via: input.via,
    },
  }, executor);
  return true;
}
