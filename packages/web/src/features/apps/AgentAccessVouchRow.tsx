import { ListRow, ListRowBody, ListRowDescription, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { useCallback } from "react";
import type { Ref } from "react";
import { useIntl } from "react-intl";

/**
 * The server vouch on an App built here (#proj-apps:#102, design 3), in place of the range an
 * installed App has: on, every agent here can use it with no one's approval (as All agents); off,
 * each agent needs a person's approval (as Selected agents). The App editor's title
 * (settings.connectedApps.serverVouch.title) and one sentence; what turning it on means is in the
 * confirmation the caller opens before sending it (with the approver's second step). Owners and
 * admins switch it (`editable`); anyone else reads it, and that an owner or admin chooses it.
 * The head of the "Who can use it" card (#wg-apps-ux:#20): `titleId` names it, and the summary row
 * attached under it is a group labelled by it.
 */
export function AgentAccessVouchRow({
  vouched,
  editable,
  busy,
  titleId,
  onChange,
  switchRef,
}: {
  vouched: boolean;
  editable: boolean;
  busy: boolean;
  titleId: string;
  onChange: (vouched: boolean) => void;
  /** The switch, for a caller that moves focus onto it (an MCP App's Sharing: Go to Overview). */
  switchRef?: Ref<HTMLButtonElement>;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((checked: boolean) => onChange(checked), [onChange]);
  return (
    <ListRow variant="plain" interactive={false} data-testid="connected-app-server-vouch">
      <ListRowBody>
        {/* The title is a sentence: it wraps in a narrow panel rather than being cut. */}
        <ListRowTitle id={titleId} className="whitespace-normal">{formatMessage({ id: "settings.connectedApps.serverVouch.title" })}</ListRowTitle>
        <ListRowDescription wrap>
          {formatMessage({ id: editable ? "apps.detail.access.vouch.description" : "apps.detail.access.vouch.readOnly" })}
        </ListRowDescription>
      </ListRowBody>
      <Switch
        ref={switchRef}
        checked={vouched}
        disabled={busy || !editable}
        onCheckedChange={handleChange}
        aria-labelledby={titleId}
        data-testid="connected-app-server-vouch-switch"
      />
    </ListRow>
  );
}
