import { useCallback } from "react";
import { useIntl } from "react-intl";
import { ArrowRightToLine, ArrowUpRight, Compass, CopyPlus, CopyX, Link, Pin, PinOff, RefreshCw, Volume2, VolumeX, X } from "lucide-react";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from "@botiverse/raft-ui";

import { copyTextToClipboard } from "../../utils/selectMarkdown";
import type { BrowserTab } from "./browserTabsStore";
import { useIsRaftAppPage } from "./installedApps";
import { openObject } from "../../workspace/openObject";
import { openerTabOf } from "./pageOpener";
import { trackWebPreviewAction } from "../../analytics/webPreview";

/** What the tab's menu acts with: the strip's own actions, and what each item needs to know to be offered. */
export interface BrowserTabMenu {
  /** The shell has pinned tabs and the menu's intents (`list.pins`): without it only what any shell can do shows. */
  pins: boolean;
  /** Another tab fits in the strip. */
  room: boolean;
  /** One more tab can be pinned (canPinBrowserTab). */
  canPin: boolean;
  /** The ids of the conversation's own tabs, in order: what Close others and Close tabs to the right act on. */
  own: readonly string[];
  onReload: (tabId: string) => void;
  onDuplicate: (tabId: string) => void;
  onPin: (tabId: string, pinned: boolean) => void;
  onClose: (tabId: string, byKey: boolean) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseRight: (tabId: string) => void;
  /** Mute or unmute the tab (the speaker on it); null: the shell cannot (no speaker, no menu item). */
  onMute: ((tabId: string, muted: boolean) => void) | null;
}

/**
 * The tab's menu, one definition wherever a built-in browser tab has a menu (the tab strip beside a conversation,
 * BrowserTabStrip). Four groups: Copy link address, Open in browser (not on a page of a Raft App installed on this
 * Server, installedAppFor: that App opens in Raft, where it signs the person in); Reload, Duplicate; Pin tab / Unpin tab, Mute tab /
 * Unmute tab; then Close, Close other tabs, Close tabs to the right. An item that would do nothing is disabled: the page actions on an empty tab,
 * Duplicate at the cap, Pin tab where the cap refuses it, Close other tabs with no other own tab, Close tabs to the
 * right with none after it. The last two never close a pinned tab.
 * A page tab under workspace tabs has these page actions in its row's ⋯ instead (PageActionsMenu).
 */
export function BrowserTabMenuItems({ tab, menu }: { tab: BrowserTab; menu: BrowserTabMenu }) {
  const { formatMessage } = useIntl();
  const { id, url, askedUrl } = tab;
  const pageUrl = url ?? askedUrl ?? null;
  const pinned = tab.pinned === true;
  const pins = menu.pins;
  const hasAddress = pageUrl !== null;
  const appPage = useIsRaftAppPage(pageUrl);
  const others = menu.own.filter((each) => each !== id).length;
  const after = pinned ? menu.own.length : menu.own.length - 1 - menu.own.indexOf(id);
  // Each item records web_preview_action (surface `tab_menu`) as it runs.
  const reload = useCallback(() => {
    trackWebPreviewAction("reload", "tab_menu");
    menu.onReload(id);
  }, [id, menu]);
  const duplicate = useCallback(() => {
    trackWebPreviewAction("duplicate", "tab_menu");
    menu.onDuplicate(id);
  }, [id, menu]);
  const pin = useCallback(() => {
    trackWebPreviewAction(pinned ? "unpin" : "pin", "tab_menu");
    menu.onPin(id, !pinned);
  }, [id, menu, pinned]);
  const openInBrowser = useCallback(() => {
    if (!pageUrl) return;
    trackWebPreviewAction("open_in_browser", "tab_menu");
    openObject({ kind: "page", url: pageUrl }, { from: "page", openerTab: openerTabOf(id), pageAction: "openInBrowser" });
  }, [id, pageUrl]);
  const copyLink = useCallback(() => {
    if (!pageUrl) return;
    trackWebPreviewAction("copy_link", "tab_menu");
    void copyTextToClipboard(pageUrl).catch(() => {});
  }, [pageUrl]);
  const close = useCallback(() => {
    trackWebPreviewAction("close", "tab_menu");
    menu.onClose(id, false);
  }, [id, menu]);
  const closeOthers = useCallback(() => {
    trackWebPreviewAction("close_others", "tab_menu");
    menu.onCloseOthers(id);
  }, [id, menu]);
  const closeRight = useCallback(() => {
    trackWebPreviewAction("close_right", "tab_menu");
    menu.onCloseRight(id);
  }, [id, menu]);
  const muted = tab.muted === true;
  const mute = useCallback(() => {
    if (!menu.onMute) return;
    trackWebPreviewAction(muted ? "unmute" : "mute", "tab_menu");
    menu.onMute(id, !muted);
  }, [id, menu, muted]);
  const canMute = menu.onMute !== null && hasAddress;
  return (
    <>
      <ContextMenuItem onClick={copyLink} disabled={!hasAddress} data-testid="web-preview-tab-menu-copy">
        <Link aria-hidden />
        <span>{formatMessage({ id: "webPreview.tabMenu.copyLink" })}</span>
      </ContextMenuItem>
      {appPage ? null : (
        <ContextMenuItem onClick={openInBrowser} disabled={!hasAddress} data-testid="web-preview-tab-menu-open">
          {/* It leaves Raft: the one ↗ (ArrowUpRight, never the box with an arrow) where a shortcut goes, after the
              label, in the label's color (raft-design navigation.md, "Links that leave Raft"); the leading icon is the browser it goes to. */}
          <Compass aria-hidden />
          <span>{formatMessage({ id: "webPreview.openInBrowser" })}</span>
          <ContextMenuShortcut aria-hidden="true" className="text-inherit" data-testid="web-preview-tab-menu-open-mark">
            <ArrowUpRight className="size-3.5" />
          </ContextMenuShortcut>
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onClick={reload} disabled={!hasAddress} data-testid="web-preview-tab-menu-reload">
        <RefreshCw aria-hidden />
        <span>{formatMessage({ id: "webPreview.tabMenu.reload" })}</span>
      </ContextMenuItem>
      {pins ? (
        <ContextMenuItem onClick={duplicate} disabled={url === null || !menu.room} data-testid="web-preview-tab-menu-duplicate">
          <CopyPlus aria-hidden />
          <span>{formatMessage({ id: "webPreview.tabMenu.duplicate" })}</span>
        </ContextMenuItem>
      ) : null}
      {pins || canMute ? <ContextMenuSeparator /> : null}
      {pins ? (
        <ContextMenuItem onClick={pin} disabled={!pinned && !menu.canPin} data-testid="web-preview-tab-menu-pin">
          {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
          <span>{formatMessage({ id: pinned ? "webPreview.tabMenu.unpin" : "webPreview.tabMenu.pin" })}</span>
        </ContextMenuItem>
      ) : null}
      {canMute ? (
        <ContextMenuItem onClick={mute} data-testid="web-preview-tab-menu-mute">
          {muted ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
          <span>{formatMessage({ id: muted ? "webPreview.tabMenu.unmute" : "webPreview.tabMenu.mute" })}</span>
        </ContextMenuItem>
      ) : null}
      <ContextMenuSeparator />
      <ContextMenuItem onClick={close} data-testid="web-preview-tab-menu-close">
        <X aria-hidden />
        <span>{formatMessage({ id: "webPreview.close" })}</span>
      </ContextMenuItem>
      {pins ? (
        <>
          <ContextMenuItem onClick={closeOthers} disabled={others === 0} data-testid="web-preview-tab-menu-close-others">
            <CopyX aria-hidden />
            <span>{formatMessage({ id: "webPreview.tabMenu.closeOthers" })}</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={closeRight} disabled={after === 0} data-testid="web-preview-tab-menu-close-right">
            <ArrowRightToLine aria-hidden />
            <span>{formatMessage({ id: "webPreview.tabMenu.closeRight" })}</span>
          </ContextMenuItem>
        </>
      ) : null}
    </>
  );
}
