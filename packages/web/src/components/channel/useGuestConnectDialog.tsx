import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import { ConnectYourServersDialog } from "./DeferredConnectYourServersDialog";
import { useChannelConversionInProgress } from "../../hooks/useChannelConversionState";
import { useGuestConnectEntry } from "./memberConnect";
import type { MemberConnectDialogEntry } from "./memberConnect";

/**
 * Add member for a Guest of this channel (cindyz): they can't add members, so
 * the same button opens Connect your servers with the Guest's line and
 * "Create a server and connect" (useGuestConnectEntry). `open` is null where
 * it doesn't apply (pass `enabled` false for anyone who can add members);
 * the caller renders `dialog`. Not while a conversion to an external channel
 * is under way (connect-new-server refuses it), as in channel settings.
 */
export function useGuestConnectDialog(
  channel: Parameters<typeof useGuestConnectEntry>[0],
  enabled: boolean,
): { open: (() => void) | null; dialog: ReactNode } {
  const converting = useChannelConversionInProgress(channel?.id ?? "");
  const entry: MemberConnectDialogEntry | null = useGuestConnectEntry(enabled && !converting ? channel : null);
  const [shown, setShown] = useState(false);
  const open = useCallback(() => setShown(true), []);
  const close = useCallback(() => setShown(false), []);
  return {
    open: entry ? open : null,
    dialog: entry && shown ? <ConnectYourServersDialog {...entry} guestEntry onClose={close} /> : null,
  };
}
