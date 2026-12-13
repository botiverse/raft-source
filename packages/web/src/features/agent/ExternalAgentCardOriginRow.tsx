// The agent page's record of an external agent made from an agent's `agent:create_external` card
// (#raft-architecture:#63; proposal v3 §4): "Confirmed by A, proposed by @X, run by @X" (or "signed in by a
// person"). From the agent payload's `cardOrigin`; nothing for any other agent or from a server that does not send
// it. Its connection state stays where it is (External setup): this line never says "connected".
//
// Run by the proposer, it also says where the login handed to it stands (waiting until a time, claimed, cancelled,
// expired; waiting with no deadline says so without a time) and, while it waits, offers Cancel login to whoever the server says may (`canCancelLogin`: who confirmed
// the card, or an owner/admin; Tenny cd557273), whether or not they can see the card: it asks, then POST
// /api/agents/:id/external-agent-login/cancel (server #18647).
import { useCallback, useEffect, useState } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import ConfirmDialog from "../../components/ConfirmDialog";
import type { ExternalAgentLoginHandoffState } from "@botiverse/raft-shared";
import type { Agent } from "../../store/agentStore";
import { useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";
import api from "../../api/client";
import { cancelExternalAgentLogin, externalAgentLoginCancelErrorText } from "./externalAgentCard";
import { InfoRow } from "./InfoRow";

/**
 * `cardOrigin` is on GET /api/agents/:id only; the agents list the store keeps leaves it out (undefined), so the page's
 * record of a card-made agent would never show (staging walk-through, #raft-architecture:#64). For an external agent
 * whose record lacks the field, read it once from the detail route. Only external agents can come from a card.
 */
function useCardOrigin(agent: Pick<Agent, "id" | "cardOrigin" | "external" | "serverId">): Agent["cardOrigin"] {
  const known = agent.cardOrigin !== undefined;
  const [loaded, setLoaded] = useState<{ id: string; origin: Agent["cardOrigin"] } | null>(null);
  const currentServerId = useServerStore((state) => state.current?.id);
  const agentId = agent.id;
  // Another server's agent (a joint channel) has no detail route here; the profile panel skips it the same way.
  const remote = typeof agent.serverId === "string" && typeof currentServerId === "string" && agent.serverId !== currentServerId;
  const shouldLoad = !known && agent.external === true && !remote;
  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;
    void api.get(`/agents/${encodeURIComponent(agentId)}`)
      .then(({ data }) => {
        if (!cancelled) setLoaded({ id: agentId, origin: (data as Pick<Agent, "cardOrigin">).cardOrigin ?? null });
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [agentId, shouldLoad]);
  if (known) return agent.cardOrigin;
  return loaded?.id === agentId ? loaded.origin : null;
}

export function ExternalAgentCardOriginRow({ agent }: { agent: Pick<Agent, "id" | "name" | "cardOrigin" | "external" | "serverId"> }) {
  const { formatMessage, formatDate } = useIntl();
  const origin = useCardOrigin(agent) ?? null;
  const proposer = useAgentStore((state) => (origin?.proposedByAgentId ? state.agents.find((a) => a.id === origin.proposedByAgentId) ?? null : null));
  const runner = useAgentStore((state) => (origin?.runByAgentId ? state.agents.find((a) => a.id === origin.runByAgentId) ?? null : null));
  const confirmer = useServerStore((state) => (origin?.confirmedByUserId ? state.members.find((m) => m.userId === origin.confirmedByUserId) ?? null : null));
  // Cancelled from this page: said at once, before the next read of the agent says so too.
  const [cancelledHere, setCancelledHere] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agentId = agent.id;
  const ask = useCallback(() => {
    setError(null);
    setAsking(true);
  }, []);
  const closeAsk = useCallback(() => setAsking(false), []);
  const confirmCancel = useCallback(async () => {
    try {
      await cancelExternalAgentLogin({ agentId });
      setCancelledHere(true);
    } catch (err) {
      setError(formatMessage({ id: externalAgentLoginCancelErrorText(err) }));
    }
  }, [agentId, formatMessage]);
  if (!origin) return null;
  const someone = formatMessage({ id: "agent.externalCard.origin.someone" });
  const agentName = (found: { name: string } | null, id: string | null) => (found ? `@${found.name}` : id ? formatMessage({ id: "agent.externalCard.origin.removedAgent" }) : someone);
  const values = {
    confirmer: confirmer ? confirmer.displayName || confirmer.name : someone,
    proposer: agentName(proposer, origin.proposedByAgentId),
    runner: agentName(runner, origin.runByAgentId),
  };
  const loginState: ExternalAgentLoginHandoffState | null = cancelledHere ? "cancelled" : origin.runByAgentId ? origin.loginState ?? null : null;
  const deadline = origin.loginClaimExpiresAt && !Number.isNaN(Date.parse(origin.loginClaimExpiresAt))
    ? formatDate(new Date(origin.loginClaimExpiresAt), { dateStyle: "medium", timeStyle: "short" })
    : null;
  const loginLine = loginState === "waiting"
    ? deadline
      ? formatMessage({ id: "agent.externalCard.origin.loginWaiting" }, { agent: values.runner, deadline })
      : formatMessage({ id: "agent.externalCard.origin.loginWaitingNoDeadline" }, { agent: values.runner })
    : loginState === "claimed" ? formatMessage({ id: "agent.externalCard.origin.loginClaimed" }, { agent: values.runner })
      : loginState === "cancelled" ? formatMessage({ id: "agent.externalCard.origin.loginCancelled" })
        : loginState === "expired" ? formatMessage({ id: "agent.externalCard.origin.loginExpired" }, { agent: values.runner })
          : null;
  const canCancel = loginState === "waiting" && origin.canCancelLogin === true;
  return (
    <InfoRow label={formatMessage({ id: "agent.externalCard.origin.label" })} testId="agent-card-origin">
      <span className="min-w-0 stack-y-1">
        <span className="block">
          {formatMessage({ id: origin.runByAgentId ? "agent.externalCard.origin.runByAgent" : "agent.externalCard.origin.runByPerson" }, values)}
        </span>
        {loginLine ? (
          <span className="block" data-testid="agent-card-origin-login" data-state={loginState ?? undefined}>
            {loginLine}
          </span>
        ) : null}
        {canCancel ? (
          <Button size="sm" variant="outline" type="button" onClick={ask} data-testid="agent-card-origin-cancel-login">
            {formatMessage({ id: "agent.externalCard.cancelLogin" })}
          </Button>
        ) : null}
        {error ? <span className="block text-callout text-danger-strong" role="alert" data-testid="agent-card-origin-cancel-error">{error}</span> : null}
      </span>
      {asking ? (
        <ConfirmDialog
          title={formatMessage({ id: "agent.externalCard.cancelLogin.title" })}
          message={formatMessage({ id: "agent.externalCard.cancelLogin.message" }, { agent: values.runner, name: `@${agent.name}` })}
          confirmLabel={formatMessage({ id: "agent.externalCard.cancelLogin" })}
          cancelLabel={formatMessage({ id: "agent.externalCard.cancelLogin.keep" })}
          confirmVariant="danger"
          confirmTestId="agent-card-origin-cancel-login-confirm"
          onConfirm={confirmCancel}
          onClose={closeAsk}
        />
      ) : null}
    </InfoRow>
  );
}
