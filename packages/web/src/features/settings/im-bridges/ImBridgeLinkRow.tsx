import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { Ellipsis } from "lucide-react";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ListRow,
  ListRowBody,
  ListRowBottom,
  ListRowDescription,
  ListRowSubtitle,
  ListRowTitle,
  ListRowTop,
} from "@botiverse/raft-ui";
import type { ImBridgeLink } from "@botiverse/raft-shared";
import { IM_BRIDGE_LINK_ACTION_LABEL_ID, imBridgeLinkDisplay } from "./imBridgeLinkDisplay";
import type { ImBridgeLinkAction } from "./imBridgeLinkDisplay";
import type { ImBridgeLinkRef } from "./imBridgesApi";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";
import { imBridgeReasonLine, imBridgeReasonValues, imBridgeRemoteLabel } from "./imBridgeCopy";

/** What a row's buttons and menu ask the page to do with that link. */
export type ImBridgeLinkRowIntent = ImBridgeLinkAction | "pause" | "openChannel";

export function ImBridgeLinkRow({
  link,
  channelLabel,
  pausable,
  canManage,
  busy,
  canChange,
  onIntent,
}: {
  link: ImBridgeLink;
  /** "#design"; null when this browser doesn't know the channel. */
  channelLabel: string | null;
  /** The provider pauses one link (`capabilities.pausable`): Pause and Resume show only then. */
  pausable: boolean;
  /** An owner or admin (the provider's `canManage`): buttons and the menu; a member reads the row only. */
  canManage: boolean;
  busy: boolean;
  /** "Change" opens the channel's IM bridge dialog where the page has it. */
  canChange: boolean;
  onIntent: (intent: ImBridgeLinkRowIntent, link: ImBridgeLink & ImBridgeLinkRef) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const display = imBridgeLinkDisplay(link, { pausable });
  const values = imBridgeReasonValues(intl, link.provider, link.remoteConversation.name);
  const action = display.action === "change" && !canChange ? null : display.action;
  const reason = display.reasonId ? formatMessage({ id: display.reasonId }, values) : null;
  const memberSuffix = !canManage && display.needsManager ? formatMessage({ id: "settings.imBridges.reason.managerCanFix" }) : null;
  const act = useCallback(() => { if (action) onIntent(action, link); }, [action, link, onIntent]);

  return (
    <ListRow variant="plain" interactive={false} className="items-start" data-testid={`im-bridge-link-${link.raftChannelId}`} data-status={link.status}>
      <ListRowBody>
        <ListRowTop>
          <ListRowTitle>{channelLabel ?? formatMessage({ id: "settings.imBridges.link.unknownChannel" })}</ListRowTitle>
        </ListRowTop>
        <ListRowSubtitle className="flex items-center gap-1.5">
          <ImBridgeProviderIcon provider={link.provider} size="xs" />
          <span className="min-w-0 truncate">{imBridgeRemoteLabel(intl, link.provider, link.remoteConversation.name)}</span>
        </ListRowSubtitle>
        {display.badge && (
          <ListRowBottom className="flex-wrap items-center gap-x-2 gap-y-1">
            <Badge appearance="soft" variant={display.badge.variant} className="shrink-0" data-testid="im-bridge-link-badge">
              {formatMessage({ id: display.badge.labelId })}
            </Badge>
            {canManage && action && (
              <Button size="compact" variant="outline" className="shrink-0" disabled={busy} onClick={act} data-testid={`im-bridge-link-action-${action}`}>
                {formatMessage({ id: IM_BRIDGE_LINK_ACTION_LABEL_ID[action] }, values)}
              </Button>
            )}
            {(reason || memberSuffix) && (
              // Its own line under the badge and the button, never a narrow column beside the button (Kirby).
              <ListRowDescription wrap className="min-w-0 basis-full" data-testid="im-bridge-link-reason">
                {imBridgeReasonLine(intl, reason, memberSuffix)}
              </ListRowDescription>
            )}
          </ListRowBottom>
        )}
      </ListRowBody>
      {canManage && (
        <ImBridgeLinkMenu link={link} pausable={pausable} busy={busy} canChange={canChange} onIntent={onIntent} />
      )}
    </ListRow>
  );
}

/**
 * With a mouse the ⋯ shows only while the row is hovered, holds focus or its menu is open (a button on every row
 * reads as a wall); on a touch screen it always shows (raft-design patterns/responsive.md, Touch screens). Hidden, it
 * stays in the Tab order, and focusing it shows it.
 */
const MENU_REVEAL = "shrink-0 transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/list-row:opacity-100 pointer-fine:group-focus-within/list-row:opacity-100 pointer-fine:data-[popup-open]:opacity-100";

function ImBridgeLinkMenu({
  link,
  pausable,
  busy,
  canChange,
  onIntent,
}: {
  link: ImBridgeLink;
  pausable: boolean;
  busy: boolean;
  canChange: boolean;
  onIntent: (intent: ImBridgeLinkRowIntent, link: ImBridgeLink) => void;
}) {
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const moreLabel = formatMessage({ id: "settings.imBridges.link.more" });
  const openChannel = useCallback(() => onIntent("openChannel", link), [link, onIntent]);
  const pauseOrResume = useCallback(() => onIntent(link.status === "paused" ? "resume" : "pause", link), [link, onIntent]);
  const change = useCallback(() => onIntent("change", link), [link, onIntent]);
  const disconnect = useCallback(() => onIntent("disconnect", link), [link, onIntent]);
  // Pause and Resume only where one link pauses (Feishu, §8-4); a pending link has nothing to pause yet.
  const showPause = pausable && (link.status === "syncing" || link.status === "paused");
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={(
          <Button variant="ghost" size="icon-md" className={MENU_REVEAL} aria-label={moreLabel} disabled={busy} data-testid="im-bridge-link-menu">
            <Ellipsis />
          </Button>
        )}
      />
      <DropdownMenuContent side="bottom" align="end" aria-label={moreLabel}>
        <DropdownMenuItem onClick={openChannel}>{formatMessage({ id: "settings.imBridges.menu.openChannel" })}</DropdownMenuItem>
        {showPause && (
          <DropdownMenuItem onClick={pauseOrResume} data-testid="im-bridge-link-menu-pause">
            {formatMessage({ id: link.status === "paused" ? "settings.imBridges.menu.resume" : "settings.imBridges.menu.pause" })}
          </DropdownMenuItem>
        )}
        {canChange && <DropdownMenuItem onClick={change}>{formatMessage({ id: "settings.imBridges.menu.change" })}</DropdownMenuItem>}
        <DropdownMenuItem onClick={disconnect} data-testid="im-bridge-link-menu-disconnect">
          {formatMessage({ id: "settings.imBridges.menu.disconnect" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
