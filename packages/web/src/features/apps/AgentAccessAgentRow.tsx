import { Badge, Button, ListRow, ListRowBody, ListRowDescription, ListRowSubtitle, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import AvatarSlot from "../../components/ui/AvatarSlot";
import StatusDot from "../../components/ui/StatusDot";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { formatShortRelativeTime } from "../../utils/relativeTime";
import type { AgentAccessRow } from "./agentAccessRows";

/**
 * One agent in an installed App's "Who can use it" (#proj-apps:#102): its avatar, name and who
 * created it, why it is off when a person turned it off (who and when to an owner or admin, "an
 * admin" to its creator, no name when nobody can be named), and a switch that acts at once. An
 * agent's own sign-in request waiting for a person shows instead of the switch: Pending, when it
 * asked, and Approve / Deny, the agent Apps tab's words. Turned off by an owner or admin, its
 * creator reads it disabled, and its request (under why it is off) without buttons.
 */
export function AgentAccessAgentRow({
  row,
  busy,
  onSwitch,
  onApprove,
  onDeny,
}: {
  row: AgentAccessRow;
  busy: boolean;
  onSwitch: (row: AgentAccessRow, enabled: boolean) => void;
  onApprove: (row: AgentAccessRow) => void;
  onDeny: (row: AgentAccessRow) => void;
}) {
  const { formatMessage, locale } = useIntl();
  const { formatCompactDate } = useTimeFormatter();
  const handleSwitch = useCallback((checked: boolean) => onSwitch(row, checked), [onSwitch, row]);
  const handleApprove = useCallback(() => onApprove(row), [onApprove, row]);
  const handleDeny = useCallback(() => onDeny(row), [onDeny, row]);

  const creator = row.creator?.kind === "you"
    ? formatMessage({ id: "apps.detail.access.createdByYou" })
    : row.creator ? formatMessage({ id: "apps.detail.access.createdBy" }, { name: row.creator.name }) : null;
  const reason = (() => {
    if (!row.turnedOff) return null;
    const date = formatCompactDate(row.turnedOff.at);
    const by = row.turnedOff.by;
    if (by.kind === "person") return formatMessage({ id: "apps.detail.access.turnedOffBy" }, { name: by.name, date });
    if (by.kind === "admin") return formatMessage({ id: "apps.detail.access.turnedOffByAdmin" }, { date });
    return formatMessage({ id: "apps.detail.access.turnedOff" }, { date });
  })();
  const asked = row.pending
    ? formatMessage({ id: "apps.detail.access.askedToSignIn" }, { time: formatShortRelativeTime(row.pending.createdAt, locale) ?? "" })
    : null;

  return (
    <ListRow
      variant="plain"
      interactive={false}
      aria-disabled={row.locked && !row.pending ? true : undefined}
      data-testid={`agent-access-row-${row.agentId}`}
      data-on={row.on ? "" : undefined}
      data-pending={row.pending ? "" : undefined}
    >
      <AvatarSlot context="list-row" type="agent" agentAvatarUrl={row.avatarUrl} />
      <ListRowBody>
        <span className="flex min-w-0 items-center gap-2">
          <ListRowTitle className="flex-initial">{row.name}</ListRowTitle>
          {row.pending ? (
            <Badge appearance="soft" variant="warning" className="shrink-0">
              <StatusDot tone="bg-task-status-todo" />
              {formatMessage({ id: "agent.apps.pending" })}
            </Badge>
          ) : null}
        </span>
        {creator ? <ListRowSubtitle>{creator}</ListRowSubtitle> : null}
        {reason ? <ListRowDescription wrap data-testid="agent-access-reason">{reason}</ListRowDescription> : null}
        {asked ? <ListRowDescription wrap data-testid="agent-access-asked">{asked}</ListRowDescription> : null}
        {row.pending && !row.locked ? (
          <span className="mt-2 flex flex-wrap gap-2">
            <Button size="md" disabled={busy} onClick={handleApprove} data-testid="agent-access-approve">
              {formatMessage({ id: "agent.apps.approve" })}
            </Button>
            <Button size="md" variant="outline" disabled={busy} onClick={handleDeny} data-testid="agent-access-deny">
              {formatMessage({ id: "agent.apps.deny" })}
            </Button>
          </span>
        ) : null}
      </ListRowBody>
      {row.pending ? null : (
        <Switch
          checked={row.on}
          disabled={busy || row.locked}
          onCheckedChange={handleSwitch}
          aria-label={formatMessage({ id: "apps.detail.access.switchLabel" }, { agent: row.name })}
          data-testid={`agent-access-switch-${row.agentId}`}
        />
      )}
    </ListRow>
  );
}
