import { ListRow, ListRowBody, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";

/**
 * The server vouch on an App built here (#proj-apps:#102, design 3), in place of the range an
 * installed App has: on, every agent here can use it with no one's approval (as All agents); off,
 * each agent needs a person's approval (as Selected agents). The App editor's title
 * (settings.connectedApps.serverVouch.title), no line under it (the title says it); what turning it on means is in the
 * confirmation the caller opens before sending it (with the approver's second step). Owners and
 * admins switch it: it is in their Edit dialog only.
 * At the head of "Who can use it"'s dialog, behind the card's Edit (App detail v6, cindyz 2026-11-30):
 * `titleId` names it.
 */
export function AgentAccessVouchRow({
  vouched,
  busy,
  titleId,
  onChange,
}: {
  vouched: boolean;
  busy: boolean;
  titleId: string;
  onChange: (vouched: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((checked: boolean) => onChange(checked), [onChange]);
  return (
    <ListRow variant="plain" interactive={false} data-testid="connected-app-server-vouch">
      <ListRowBody>
        {/* The title is a sentence: it wraps in a narrow panel rather than being cut. */}
        <ListRowTitle id={titleId} className="whitespace-normal">{formatMessage({ id: "settings.connectedApps.serverVouch.title" })}</ListRowTitle>
      </ListRowBody>
      <Switch
        checked={vouched}
        disabled={busy}
        onCheckedChange={handleChange}
        aria-labelledby={titleId}
        data-testid="connected-app-server-vouch-switch"
      />
    </ListRow>
  );
}
