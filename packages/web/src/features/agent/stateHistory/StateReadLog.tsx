import type { AgentStateReadLogEntry } from "@botiverse/raft-shared";
import { Button, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle, Spinner } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../../../components/ui/Banner";
import { useTimeFormatter } from "../../../hooks/useTimeFormatter";
import type { useStateReadLog } from "./useStateReadLog";

/**
 * The read log, newest first: who read whose states, when, and the window
 * the read covered: every read the caller may see, "reader → target"
 * (Settings › Administration: the whole server). The section that shows it loads it (useStateReadLog): a 403 hides it.
 */
export function StateReadLog({
  log,
  agentLabel,
}: {
  log: ReturnType<typeof useStateReadLog>;
  agentLabel: (agent: { id: string; name: string }) => string;
}) {
  const { formatMessage } = useIntl();
  const { state, reload, more } = log;
  if (state.kind === "forbidden") return null;
  return (
    <div data-testid="state-history-reads">
      <ListRowGroup className="[&>[data-slot=list-row]:nth-child(2)]:[--list-row-rule-start:16px]">
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowTitle>{formatMessage({ id: "agent.stateHistory.reads.title" })}</ListRowTitle>
            {state.kind === "ready" && state.reads.length === 0 && (
              <ListRowDescription wrap data-testid="state-history-reads-empty">
                {formatMessage({ id: "agent.stateHistory.reads.empty" })}
              </ListRowDescription>
            )}
            {state.kind === "loading" && <span className="pt-2"><Spinner size="sm" aria-label={formatMessage({ id: "common.loading" })} /></span>}
            {state.kind === "failed" && (
              <Banner
                intent="warning"
                density="sm"
                className="mt-2"
                actions={(
                  <Button variant="default" size="md" type="button" onClick={reload}>
                    {formatMessage({ id: "agent.stateHistory.retry" })}
                  </Button>
                )}
              >
                {formatMessage({ id: "agent.stateHistory.reads.loadFailed" })}
              </Banner>
            )}
          </ListRowBody>
        </ListRow>
        {state.kind === "ready" && state.reads.map((read) => (
          <StateReadRow key={read.id} read={read} agentLabel={agentLabel} />
        ))}
      </ListRowGroup>
      {state.kind === "ready" && state.moreFailed && (
        <Banner intent="warning" density="sm" className="mt-2">
          {formatMessage({ id: "agent.stateHistory.reads.moreFailed" })}
        </Banner>
      )}
      {state.kind === "ready" && state.next && (
        <Button variant="ghost" size="md" type="button" className="mt-2" onClick={more} disabled={state.loadingMore} data-testid="state-history-reads-more">
          {formatMessage({ id: state.loadingMore ? "common.loading" : "agent.stateHistory.reads.more" })}
        </Button>
      )}
    </div>
  );
}

function StateReadRow({ read, agentLabel }: {
  read: AgentStateReadLogEntry;
  agentLabel: (agent: { id: string; name: string }) => string;
}) {
  const { formatMessage } = useIntl();
  const { formatShortDateTime } = useTimeFormatter();
  return (
    <ListRow variant="plain" interactive={false}>
      <ListRowBody>
        <ListRowTitle>
          {formatMessage({ id: "agent.stateHistory.pair" }, { reader: agentLabel(read.reader), target: agentLabel(read.target) })}
        </ListRowTitle>
        <ListRowDescription wrap>
          {formatMessage({ id: "agent.stateHistory.reads.meta" }, {
            when: formatShortDateTime(read.readAt),
            from: formatShortDateTime(read.from),
            to: formatShortDateTime(read.to),
            count: read.eventCount,
          })}
        </ListRowDescription>
      </ListRowBody>
    </ListRow>
  );
}
