import { Button } from "@botiverse/raft-ui";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import type { ManagedMcpAgentConnectionView, ManagedMcpAgentGrant, ManagedMcpServerView } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { useAuthStore } from "../../store/authStore";
import { mcpAgentAccountOwnerName, mcpAgentAccountWho } from "../settings/mcpApps/mcpAccountView";
import { MCP_APP_REASON_COPY, mcpAgentConnectionReason } from "../../features/apps/mcpAppStatusReason";
import { AgentAppRow } from "./AgentAppRow";

/** The states an MCP App row can be in for one Agent that has it. */
export type AgentMcpAppRowState = "default" | "pinned" | "no_connection" | "login_required" | "authorization_expired" | "disabled" | "off";

/** What an older server (no `agentConnection`) is read as: the long-standing "every Agent follows the default". */
const LEGACY_CONNECTION: ManagedMcpAgentConnectionView = { mode: "default", status: "ready", connectionName: null };

export function agentMcpConnection(server: ManagedMcpServerView): ManagedMcpAgentConnectionView {
  if (server.agentConnection) return server.agentConnection;
  return server.assignment && !server.assignment.enabled ? { ...LEGACY_CONNECTION, mode: "off" } : LEGACY_CONNECTION;
}

/**
 * How this Agent holds the App, with an ordinary App's grant states. An older server sends no
 * `grant`; it granted every App automatically and "off" was a revocation.
 */
export function agentMcpGrant(server: ManagedMcpServerView): ManagedMcpAgentGrant {
  const connection = agentMcpConnection(server);
  return connection.grant ?? (connection.mode === "off" ? "revoked" : "automatic");
}

/** The Agent has the App (an ordinary App's active grant): shown in the Apps list, not offered by Grant access. */
export function agentHasMcpApp(server: ManagedMcpServerView): boolean {
  const grant = agentMcpGrant(server);
  return grant === "automatic" || grant === "person";
}

export function agentMcpRowState(connection: ManagedMcpAgentConnectionView): AgentMcpAppRowState {
  if (connection.mode === "off") return "off";
  if (connection.status === "disabled") return "disabled";
  if (connection.connectionMissing) return "no_connection";
  if (connection.status !== "ready") return connection.status;
  return connection.mode;
}

// What the row says beside the account when it needs attention; a working one says nothing (v33 D2: no "Active"). A
// sign-in, a key or the App turned off say it in the Apps list's words (mcpAppStatusReason, #wg-apps-ux:#51): expired,
// never signed in and a missing key each their own.
function attentionMessageId(state: AgentMcpAppRowState, authMode: ManagedMcpServerView["authMode"]): MessageId | null {
  const reason = mcpAgentConnectionReason(state, authMode);
  if (reason) return MCP_APP_REASON_COPY[reason].status;
  if (state === "no_connection") return "agent.mcpApps.status.noConnection";
  if (state === "off") return "agent.mcpApps.status.off";
  return null;
}

/**
 * One MCP App this Agent has, on its Apps tab (v33 D2 agent-penny, accounts-14): the account it uses ("Team account",
 * "Bob's account", "Your account") with its label and who gave it under it, a badge only when it needs attention, then
 * Change account and Revoke. The actions are there only for someone who may grant this Agent Apps; the account's label
 * only reaches an admin or the personal account's owner (the server sends whose it is to everyone else). Without
 * accounts (the Server flag off, an older server) the account cell says what it said before: the server default or a
 * pinned Connection.
 */
export function AgentMcpAppRow({
  server,
  agentName,
  canChange,
  onChange,
  onRevoke,
}: {
  server: ManagedMcpServerView;
  /** Who the row is for, as "Bob gave it to Penny" names it. */
  agentName: string;
  canChange: boolean;
  onChange: (server: ManagedMcpServerView) => void;
  onRevoke: (server: ManagedMcpServerView) => void;
}) {
  const { formatMessage } = useIntl();
  const viewerUserId = useAuthStore((state) => state.user?.id ?? null);
  const connection = agentMcpConnection(server);
  const state = agentMcpRowState(connection);
  const name = connection.connectionName;
  // RFC 087 (Server flag `mcp_personal_accounts` on): the account in use. Absent (flag off) or null (refused, or not
  // this viewer's to know): the Connection line as before.
  const account = connection.account ?? null;
  const legacyLine = connection.connectionMissing
    ? formatMessage({ id: "agent.mcpApps.row.noConnection" })
    : connection.mode === "pinned"
      ? name ? formatMessage({ id: "agent.mcpApps.row.pinnedNamed" }, { name }) : formatMessage({ id: "agent.mcpApps.row.pinned" })
      : name ? formatMessage({ id: "agent.mcpApps.row.usesDefaultNamed" }, { name }) : formatMessage({ id: "agent.mcpApps.row.usesDefault" });
  const title = server.authMode === "none"
    ? formatMessage({ id: "agent.mcpApps.row.noConnectionNeeded" })
    : account !== null
      ? mcpAgentAccountWho(account, viewerUserId, formatMessage)
      : connection.account === null && connection.status !== "ready" && !connection.connectionMissing
        ? formatMessage({ id: "settings.mcpApp.memberAccounts.noAccount" })
        : legacyLine;
  // Under it: the account's label, and for a member's own who gave it ("bob@acme.com · Bob gave it to Penny").
  const label = account?.label?.trim() || null;
  const gave = account?.kind === "personal"
    ? formatMessage({ id: "agent.mcpApps.accounts.gaveIt" }, {
      owner: viewerUserId !== null && account.ownerUserId === viewerUserId
        ? formatMessage({ id: "agent.mcpApps.row.you" })
        : mcpAgentAccountOwnerName(account, formatMessage),
      agent: agentName,
    })
    : null;
  const accountLine = [label, gave].filter(Boolean).join(" · ") || null;
  const attentionId = attentionMessageId(state, server.authMode);
  const attentionLabel = attentionId ? formatMessage({ id: attentionId }) : null;
  const attention = useMemo(
    () => (attentionLabel ? { label: attentionLabel, variant: state === "disabled" || state === "off" ? "muted" as const : "warning" as const } : null),
    [attentionLabel, state],
  );
  const handleChange = useCallback(() => onChange(server), [onChange, server]);
  const handleRevoke = useCallback(() => onRevoke(server), [onRevoke, server]);

  return (
    <AgentAppRow
      testId={`agent-mcp-app-row-${server.id}`}
      state={state}
      name={server.name}
      logoUrl={server.logoUrl ?? null}
      logoSeed={server.id}
      homepageUrl={server.homepageUrl ?? null}
      account={title}
      accountLine={accountLine}
      attention={attention}
      actions={canChange ? (
        <>
          {server.authMode !== "none" ? (
            <Button
              variant="outline"
              size="md"
              onClick={handleChange}
              aria-label={formatMessage({ id: "agent.mcpApps.row.changeLabel" }, { name: server.name })}
              data-testid={`agent-mcp-app-change-${server.id}`}
            >
              {formatMessage({ id: "agent.mcpApps.row.change" })}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="md"
            onClick={handleRevoke}
            aria-label={formatMessage({ id: "agent.apps.revokeAccessFor" }, { app: server.name })}
            data-testid={`agent-mcp-app-revoke-${server.id}`}
          >
            {formatMessage({ id: "agent.detail.revoke" })}
          </Button>
        </>
      ) : null}
    />
  );
}
