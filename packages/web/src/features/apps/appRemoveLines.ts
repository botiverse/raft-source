import type { AppAgentAccess } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import type { CardButtonsRead } from "./connected-apps/ownServerCardButtons";

/**
 * One bullet of Remove an App? (App detail v6, the design's remove confirmation):
 * a message id and its values, keyed for the list.
 */
export type AppRemoveLine = {
  key: string;
  id: MessageId;
  values?: Record<string, string>;
};

/**
 * Whether the App's card buttons answer a press here now (an official App's,
 * or one this Server allowed or switched on): only then does removing it make
 * its cards in chat stop responding. Null (no link preview registration, or
 * not read yet), and buttons not allowed, off, paused or waiting on Approve
 * update, already don't respond.
 */
export function cardButtonsRespond(read: CardButtonsRead): boolean {
  if (!read) return false;
  if (read.kind === "official") return true;
  return read.view.state === "allowed" || read.view.state === "on";
}

/**
 * What removing a Raft App from this Server does, as the server's uninstall
 * (`DELETE /integrations/marketplace/:id/install`, oauthService
 * `uninstallOAuthClientInstallInTransaction`) does it, each line only where it
 * applies:
 * - every Agent loses it (grants and tokens revoked, open requests denied);
 *   its cards stop responding while its card buttons answer here now;
 * - its account in Raft (`@handle`, while it is added) is archived and the
 *   tasks it claimed are released (`uninstallManagedAppBot`);
 * - its When to use leaves every Agent's system prompt (the prompt catalog
 *   lists installed Apps with one);
 * - Login with Raft sign-ins to it on this Server end (every Raft App signs
 *   people in with Raft: grants, server-scoped tokens and consents revoked);
 * - Which Agents can use it isn't kept (its blocks are deleted), when it was
 *   narrowed;
 * - an official App isn't installed again automatically (the explicit
 *   uninstall is recorded);
 * - what it keeps itself stays with its developer (Raft deletes nothing on
 *   the App's side).
 */
export function appRemoveLines({
  cardsRespond,
  botHandle,
  whenToUse,
  agentAccess,
  official,
  privacySection,
}: {
  cardsRespond: boolean;
  /** Its account's handle while it is added here (`bot.grant === "granted"`); null otherwise. */
  botHandle: string | null;
  whenToUse: string | null | undefined;
  agentAccess: AppAgentAccess | null | undefined;
  official: boolean;
  /** The detail's Privacy section's name, as the last line points to it. */
  privacySection: string;
}): AppRemoveLine[] {
  return [
    { key: "agents", id: cardsRespond ? "apps.detail.remove.line.agentsAndCards" : "apps.detail.remove.line.agents" },
    ...(botHandle ? [{ key: "bot", id: "apps.detail.remove.line.bot" as const, values: { handle: botHandle } }] : []),
    ...(whenToUse?.trim() ? [{ key: "prompt", id: "apps.detail.remove.line.promptText" as const }] : []),
    { key: "login", id: "apps.detail.remove.line.signIns" },
    ...(agentAccess && !agentAccess.allAgents ? [{ key: "access", id: "settings.connectedApps.uninstallAgentAccessNotKept" as const }] : []),
    ...(official ? [{ key: "official", id: "apps.detail.remove.line.officialOptOut" as const }] : []),
    { key: "keeps", id: "apps.detail.remove.line.keeps", values: { section: privacySection } },
  ];
}

/**
 * What removing an MCP App added from Raft's list does (`DELETE /mcp/apps/:id`,
 * managedMcpAppService `deleteMcpApp`): every Agent loses its tools; its
 * accounts (shared, and members' own) are deleted with it, said only when it
 * has some; nothing in the service itself is touched.
 */
export function mcpAppRemoveLines({ name, sharedAccounts, personalAccounts }: {
  name: string;
  sharedAccounts: number;
  personalAccounts: number;
}): AppRemoveLine[] {
  const accounts: MessageId | null = sharedAccounts > 0 && personalAccounts > 0
    ? "apps.detail.remove.line.mcpAccounts"
    : sharedAccounts > 0
      ? "apps.detail.remove.line.mcpSharedAccounts"
      : personalAccounts > 0 ? "apps.detail.remove.line.mcpPersonalAccounts" : null;
  return [
    { key: "agents", id: "apps.detail.remove.line.agents" },
    ...(accounts ? [{ key: "accounts", id: accounts }] : []),
    { key: "content", id: "apps.detail.remove.line.mcpContentKept", values: { app: name } },
  ];
}
