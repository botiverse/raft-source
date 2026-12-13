import { knownAppNotificationGroups, type InstalledAppDetailResponse } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { oauthClientInstalls, oauthClients } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { cardButtonsView, getActionEndpointState } from "./appLinkPreviewService";
import { listLinkPreviewChoices } from "./appLinkPreviewConsentService";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";

/**
 * An installed App's detail as anyone in the Server reads it (#wg-apps-ux:#43,
 * shared/installedAppDetailContract.ts): whether its card buttons act here, its
 * link-preview origin with the reader's own answer, and what this Server
 * approved for the installation. Read only, from the same reads the admins'
 * answers come from (cardButtonsView, listLinkPreviewChoices, the
 * installation's approved scopes and groups), keeping none of their admin-only
 * fields. Null when the App has no active installation on `serverId` (the
 * same installation the admins' Approve update reads).
 */
export async function readInstalledAppDetail(input: { clientId: string; serverId: string; userId: string }): Promise<InstalledAppDetailResponse | null> {
  if (!UUID_RE.test(input.clientId)) return null;
  const [installation] = await getDb().select({
    approvedScopes: oauthClientInstalls.approvedScopes,
    approvedGroups: oauthClientInstalls.approvedGroups,
  }).from(oauthClientInstalls)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthClientInstalls.clientId))
    .where(and(
      eq(oauthClientInstalls.serverId, input.serverId),
      eq(oauthClientInstalls.clientId, input.clientId),
      eq(oauthClientInstalls.status, "active"),
      oauthClientIsUserManagedPredicate(),
    ))
    .limit(1);
  if (!installation) return null;

  // Null: no link-preview registration, so neither card buttons nor link previews.
  const preview = await getActionEndpointState(input.clientId, input.serverId);
  const buttons = preview ? cardButtonsView(preview) : null;
  let yourChoice: "allowed" | "declined" | "not_asked" = "not_asked";
  if (preview) {
    // The list Settings › App authorizations reads, so both say the same.
    const choices = await listLinkPreviewChoices({ serverId: input.serverId, userId: input.userId });
    if (choices.allowed.some((row) => row.app.id === input.clientId)) yourChoice = "allowed";
    else if (choices.declined.some((row) => row.app.id === input.clientId)) yourChoice = "declined";
  }
  return {
    card_buttons: buttons && { mode: buttons.mode, state: buttons.state, in_force: buttons.inForce },
    link_previews: preview && { origin: preview.origin, additional_origins: preview.additionalOrigins, your_choice: yourChoice },
    can_see: {
      approved_scopes: installation.approvedScopes,
      approved_groups: knownAppNotificationGroups(installation.approvedGroups),
    },
  };
}
