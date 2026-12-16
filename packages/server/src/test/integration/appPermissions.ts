import { eq } from "drizzle-orm";
import { getDb } from "../../db/index";
import { oauthClients } from "../../db/schema";
import { currentAppPermissionSet, type ExpectedAppPermissions } from "../../services/appPermissionExpectation";
import { ensureCurrentTextRevision } from "../../services/appPromptTextService";

/**
 * The app's current scopes, groups and prompt-text revision: what an admin
 * who just loaded the page was shown (an install must name the text it shows).
 */
export async function currentAppPermissions(clientId: string): Promise<ExpectedAppPermissions & { textRevisionId: string }> {
  const [client] = await getDb().select({
    allowedScopes: oauthClients.allowedScopes,
    outboundCurrentGroups: oauthClients.outboundCurrentGroups,
  }).from(oauthClients).where(eq(oauthClients.id, clientId)).limit(1);
  if (!client) throw new Error(`OAuth client ${clientId} not found`);
  const { revisionId } = await getDb().transaction((tx) => ensureCurrentTextRevision(tx, clientId));
  return { ...currentAppPermissionSet(client), textRevisionId: revisionId };
}

/** Body fields for install / approve-update requests that confirm the app's current set and text. */
export async function expectedAppPermissionsBody(clientId: string): Promise<{ expected_scopes: string[]; expected_groups: string[]; expected_text_revision_id: string }> {
  const current = await currentAppPermissions(clientId);
  return { expected_scopes: current.scopes, expected_groups: current.groups, expected_text_revision_id: current.textRevisionId };
}

/** JSON body for install / approve-update requests that confirm the app's current set and text. */
export async function expectedAppPermissionsJson(clientId: string): Promise<string> {
  return JSON.stringify(await expectedAppPermissionsBody(clientId));
}
