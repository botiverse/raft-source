import { InlineCode } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../store/agentStore";
import { useMachineStore } from "../../store/machineStore";
import { useServerStore } from "../../store/serverStore";
import { getServerUrl } from "../../utils/server";
import { getComputerCommands } from "../../utils/computerSetupCommand";
import { computerRevokedCause, computerRevokedTitle } from "../computer/computerRevocationCopy";

/**
 * Under the agent page's "Computer access revoked" chip (#603): when and why
 * its Computer was revoked, and both ways back: reattach that machine (its
 * setup command with --machine, approved by an owner or admin) or move the
 * agent. Reads the machine list's `revocation`; nothing without it (an older
 * server, or a viewer who may not list Computers), and the chip says the rest.
 */
export function AgentComputerRevokedNote({ agentId, deploymentEnv = import.meta.env?.VITE_DEPLOYMENT_ENV }: { agentId: string; deploymentEnv?: string }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const machineId = useAgentStore((state) => state.agents.find((agent) => agent.id === agentId)?.machineId ?? null);
  const machine = useMachineStore((state) => (machineId ? state.machines.find((candidate) => candidate.id === machineId) ?? null : null));
  const serverSlug = useServerStore((state) => state.current?.slug);
  const revocation = machine && !machine.isComputer ? machine.revocation ?? null : null;
  if (!machine || !revocation) return null;
  const windowsMachine = machine.os?.toLowerCase().startsWith("win") ?? false;
  const setup = getComputerCommands(serverSlug, deploymentEnv, getServerUrl(), {
    machineId: machine.id,
    platform: windowsMachine ? "windows" : "mac-linux",
  })?.setup ?? null;
  return (
    <div className="stack-y-1 text-callout text-foreground" data-testid="agent-computer-revoked-note">
      <p className="font-semibold">{computerRevokedTitle(intl, revocation)}</p>
      <p>{computerRevokedCause(formatMessage, revocation)}</p>
      {setup && (
        <p data-testid="agent-computer-revoked-reattach">
          {formatMessage({ id: "agent.revoked.reattach" }, { name: machine.name, command: <InlineCode key="command">{setup}</InlineCode> })}
        </p>
      )}
      <p>{formatMessage({ id: "agent.revoked.move" })}</p>
    </div>
  );
}
