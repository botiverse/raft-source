import { Button, ListRow, ListRowBody, ListRowDescription, ListRowTitle } from "@botiverse/raft-ui";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { ConnectYourServersDialog } from "./DeferredConnectYourServersDialog";
import type { MemberConnectDialogEntry } from "./memberConnect";

/**
 * Channel settings › Other servers: a private channel's way to Connect your
 * servers, while no other server is connected (so there is no Connected
 * servers section to carry the ⋯). The same row as Slack's: title, status,
 * an outline button opening the same dialog. The caller draws it only where
 * the viewer can connect a server (useMemberConnectRows).
 */
export function OtherServersConnectRow(props: MemberConnectDialogEntry & { disabled?: boolean }) {
  const { disabled, ...entry } = props;
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const openDialog = useCallback(() => setOpen(true), []);
  const closeDialog = useCallback(() => setOpen(false), []);
  return (
    <ListRow variant="plain" interactive={false} data-testid="channel-settings-other-servers">
      <ListRowBody>
        <ListRowTitle id="channel-settings-other-servers-label">{formatMessage({ id: "channel.details.otherServersTitle" })}</ListRowTitle>
        <ListRowDescription wrap>{formatMessage({ id: "channel.details.otherServersNotConnected" })}</ListRowDescription>
      </ListRowBody>
      <Button
        type="button"
        size="md"
        variant="outline"
        className="shrink-0"
        disabled={disabled}
        onClick={openDialog}
        aria-describedby="channel-settings-other-servers-label"
        data-testid="channel-settings-other-servers-connect"
      >
        {formatMessage({ id: "channel.details.otherServersConnect" })}
      </Button>
      {open && <ConnectYourServersDialog {...entry} onClose={closeDialog} />}
    </ListRow>
  );
}
