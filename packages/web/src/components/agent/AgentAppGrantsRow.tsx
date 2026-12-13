import { Button } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import { AgentAppRow } from "./AgentAppRow";
import type { AgentAppGrantGroup } from "./agentAppGrants";

/** What a Revoke asks to take: every grant of the App. */
export interface RevokeAppGrantsTarget {
  clientId: string;
  name: string;
  grantIds: string[];
}

/**
 * One ordinary App on the Agent's Apps tab, however many grants it holds (v33 D2 agent-penny, accounts-14/15): a Raft
 * App signs in as the agent itself, never with anyone's account, and that is all the row says. No permission details
 * (raw scope names, a grant per line): what it may do is the App's details' business, and Revoke takes every grant of
 * the App after a confirmation (RevokeAppGrantsDialog). Revoke only for someone who may manage this Agent's access.
 */
export function AgentAppGrantsRow({ app, canManageAgentAccess, onRevoke }: {
  app: AgentAppGrantGroup;
  canManageAgentAccess: boolean;
  onRevoke: (target: RevokeAppGrantsTarget) => void;
}) {
  const { formatMessage } = useIntl();
  const revokeAll = useCallback(
    () => onRevoke({ clientId: app.clientId, name: app.name, grantIds: app.grants.map((grant) => grant.id) }),
    [app, onRevoke],
  );
  return (
    <AgentAppRow
      testId={`agent-app-row-${app.clientId}`}
      name={app.name}
      logoUrl={app.logoUrl}
      logoSeed={app.clientId}
      homepageUrl={app.homepageUrl}
      account={formatMessage({ id: "agent.apps.row.signsInAsItself" })}
      accountLine={formatMessage({ id: "agent.apps.row.neverAnyonesAccount" })}
      actions={canManageAgentAccess ? (
        <Button
          variant="ghost"
          size="md"
          onClick={revokeAll}
          aria-label={formatMessage({ id: "agent.apps.revokeAccessFor" }, { app: app.name })}
          data-testid={`agent-app-revoke-${app.clientId}`}
        >
          {formatMessage({ id: "agent.detail.revoke" })}
        </Button>
      ) : null}
    />
  );
}
