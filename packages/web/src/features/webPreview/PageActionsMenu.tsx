import { useCallback } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight, Compass, EllipsisVertical, Link, RefreshCw, Volume2, VolumeX } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger, PanelAction } from "@botiverse/raft-ui";

import Tooltip from "../../components/ui/Tooltip";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { trackWebPreviewAction } from "../../analytics/webPreview";

/** What a page tab's ⋯ acts with; an action it can't take is null (its item is left out). */
export interface PageActions {
  /** The address shown now, what Copy link copies; null: an empty tab (the items are disabled). */
  url: string | null;
  /** Open in browser (Raft Desktop) / Open in new tab (the web): null where it isn't offered (an installed App's page opens in Raft). */
  onOpen: (() => void) | null;
  /** Its label: today's for the surface (useWebPreviewOpenLabel, or Open in browser). */
  openLabel: string;
  onReload: () => void;
  /** Mute or unmute the page; null where the shell can't (no speaker, the web). */
  mute: { muted: boolean; onToggle: () => void } | null;
}

/**
 * A page tab's ⋯, at the end of its row (#proj-workspace:#485, Kirby #479 c76c0ef9): the page's own actions, where
 * every other tab keeps its object's (raft-design tabs-and-panes.md, Two menus). Copy link, Open in browser; Reload;
 * Mute or Unmute, in the order and groups the conversation's tab menu has them (BrowserTabMenuItems). The tab's menu
 * keeps only the shell's tab and pane items. The ⋯ never gives way as the row narrows (pane.md). Each item records
 * web_preview_action on the `tab_menu` surface, where these actions were before.
 */
export function PageActionsMenu({ actions }: { actions: PageActions }) {
  const { formatMessage } = useIntl();
  const { url, onOpen, openLabel, onReload, mute } = actions;
  const label = formatMessage({ id: "webPreview.pageActions" });
  const disabled = url === null;
  const copyLink = useCallback(() => {
    if (!url) return;
    trackWebPreviewAction("copy_link", "tab_menu");
    void copyTextToClipboard(url).catch(() => {});
  }, [url]);
  const open = useCallback(() => {
    if (!url || !onOpen) return;
    trackWebPreviewAction("open_in_browser", "tab_menu");
    onOpen();
  }, [onOpen, url]);
  const reload = useCallback(() => {
    if (!url) return;
    trackWebPreviewAction("reload", "tab_menu");
    onReload();
  }, [onReload, url]);
  const toggleMute = useCallback(() => {
    if (!mute) return;
    trackWebPreviewAction(mute.muted ? "unmute" : "mute", "tab_menu");
    mute.onToggle();
  }, [mute]);
  return (
    <DropdownMenu>
      <Tooltip content={label}>
        <DropdownMenuTrigger
          render={(
            <PanelAction aria-label={label} data-testid="page-tab-actions-trigger">
              <EllipsisVertical />
            </PanelAction>
          )}
        />
      </Tooltip>
      <DropdownMenuContent side="bottom" align="end" sideOffset={4} aria-label={label} data-testid="page-tab-actions">
        <DropdownMenuItem onClick={copyLink} disabled={disabled} data-testid="page-tab-actions-copy">
          <Link aria-hidden />
          <span>{formatMessage({ id: "webPreview.tabMenu.copyLink" })}</span>
        </DropdownMenuItem>
        {onOpen ? (
          <DropdownMenuItem onClick={open} disabled={disabled} data-testid="page-tab-actions-open">
            {/* It leaves Raft: the ↗ after the label, in the label's color (raft-design navigation.md). */}
            <Compass aria-hidden />
            <span>{openLabel}</span>
            <DropdownMenuShortcut aria-hidden="true" className="text-inherit">
              <ArrowUpRight className="size-3.5" />
            </DropdownMenuShortcut>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={reload} disabled={disabled} data-testid="page-tab-actions-reload">
          <RefreshCw aria-hidden />
          <span>{formatMessage({ id: "webPreview.tabMenu.reload" })}</span>
        </DropdownMenuItem>
        {mute && !disabled ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={toggleMute} data-testid="page-tab-actions-mute">
              {mute.muted ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
              <span>{formatMessage({ id: mute.muted ? "webPreview.tabMenu.unmute" : "webPreview.tabMenu.mute" })}</span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
