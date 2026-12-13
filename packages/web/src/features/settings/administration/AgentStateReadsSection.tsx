import { ListRow, ListRowBody, ListRowDescription, ListRowGroup } from "@botiverse/raft-ui";
import { History } from "lucide-react";
import { useIntl } from "react-intl";
import SectionHeader from "../../../components/ui/SectionHeader";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import { useServerStore } from "../../../store/serverStore";
import { StateReadLog } from "../../agent/stateHistory/StateReadLog";
import { canSeeServerStateReads } from "../../agent/stateHistory/stateHistoryAccess";
import { useAgentLabels } from "../../agent/stateHistory/useAgentLabels";
import { useStateReadLog } from "../../agent/stateHistory/useStateReadLog";

/**
 * Administration › Agent state reads (#wg-rbac:#144): read-only. An admin
 * agent reads any agent's states and times on this server by its own role
 * (`raft agent state-history`; a member agent reads none: no per-pair
 * grants, artin in #triage). Every read is listed here, reader → target.
 * Owners and admins only; a 403 (no longer one) hides the section.
 */
export function AgentStateReadsSection() {
  const { role } = useServerPermissions();
  const serverId = useServerStore((s) => s.current?.id);
  if (!canSeeServerStateReads(role) || !serverId) return null;
  return <AgentStateReadsCard serverId={serverId} />;
}

function AgentStateReadsCard({ serverId }: { serverId: string }) {
  const { formatMessage } = useIntl();
  const { label } = useAgentLabels();
  const log = useStateReadLog(serverId);
  if (log.state.kind === "forbidden") return null;
  return (
    <div className="mb-6" id="agent-state-reads" data-testid="agent-state-reads-section">
      <SectionHeader
        className="mb-3"
        icon={<History size={16} />}
        label={formatMessage({ id: "agent.stateHistory.adminSection" })}
      />
      <div className="stack-y-4">
        <ListRowGroup>
          <ListRow variant="plain" interactive={false}>
            <ListRowBody>
              <ListRowDescription wrap>{formatMessage({ id: "agent.stateHistory.adminDescription" })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        </ListRowGroup>
        <StateReadLog log={log} agentLabel={label} />
      </div>
    </div>
  );
}
