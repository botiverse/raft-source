import { useCallback, useContext, useEffect, useRef } from "react";
import type { KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowLeft, X } from "lucide-react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { Panel, PanelAction, PanelActions, PanelHeader, PanelHeaderContent } from "@botiverse/raft-ui";

import Tooltip from "../../components/ui/Tooltip";
import { PanelHeadChromeContext, RowExpandAction, RowRegionBody, useHeadWidth, useRowExpand, useRowInRow } from "../../components/layout/appPanelHead";
import { useOpenArtifactTitle } from "../../apps/artifacts";
import { usePaneFrame } from "../../components/layout/paneFocus";
import { BrowserTabStrip } from "./BrowserTabStrip";
import { BrowserTabNotices } from "./BrowserTabNotices";
import { BrowserTabPage } from "./BrowserTabPage";
import { BrowserToolRow } from "./BrowserToolRow";
import { useBrowserFindKeys } from "./useBrowserFindKeys";
import { fitBrowserHead, GRIP_ROOM } from "./browserHeadFit";
import { browserOf, browserTabLabel, useBrowserTabsStore } from "./browserTabsStore";
import { ArtifactSwitchChip } from "./SwitchChip";

const GRIP_ROOM_STYLE = { minWidth: GRIP_ROOM };

/**
 * The built-in browser beside the conversation (Raft Desktop, a shell with
 * tabs), in the side window's
 * place: a tab row (the switch chip while the conversation's Artifact is open
 * behind it, the tabs, New tab, then the row's Expand and Close), an address
 * row for the tab in front, the find row while a search of its page is open
 * (BrowserFindBar: Cmd/Ctrl+F in the page or in the panel), the tab's device
 * prompt and refusals (BrowserToolRow, BrowserTabNotices), and that tab's
 * page in the shell's native view (DesktopBrowserView). An empty tab shows a
 * line in the page's place.
 *
 * Close closes the browser with every tab of the conversation's own; the
 * pinned tabs stay the window's, out of sight until the browser opens again (the Artifact behind it shows
 * again, else the side window closes); Escape with the focus in the Raft
 * page does the same, as the one-page panel's. Escape pressed in the page
 * stays with the page (the view has its own keyboard focus).
 */
export function BrowserPanel({ bridge, conversationId, covering, artifactBehind }: {
  bridge: DesktopWebPreviewTabsBridge;
  conversationId: string;
  covering: boolean;
  /** The conversation's Artifact is open behind the browser: the switch chip leads the tab row. */
  artifactBehind: boolean;
}) {
  const { formatMessage } = useIntl();
  const browser = useBrowserTabsStore((s) => browserOf(s, conversationId));
  const closeBrowser = useBrowserTabsStore((s) => s.close);
  const close = useCallback(() => closeBrowser(conversationId), [closeBrowser, conversationId]);
  const frontId = browser ? (browser.tabs.find((tab) => tab.id === browser.activeId) ?? browser.tabs[0])?.id ?? null : null;
  const frontHasPage = browser ? (browser.tabs.find((tab) => tab.id === frontId)?.url ?? null) !== null : false;
  const findKeys = useBrowserFindKeys(bridge, conversationId, frontId, frontHasPage);
  const chrome = useContext(PanelHeadChromeContext);
  const rowTabs = chrome?.tabs ?? null;
  const inRow = useRowInRow("artifact");
  const rowExpand = useRowExpand("artifact");
  const [measureHead, headWidth] = useHeadWidth();
  const [measureFront, frontWidth] = useHeadWidth();
  const artifactTitle = useOpenArtifactTitle(artifactBehind ? conversationId : null);
  const panelRef = useRef<HTMLElement | null>(null);
  const hasBrowser = Boolean(browser);
  // Focus moves into the panel when the browser opens unless a child (such as BrowserAddressBar on a new tab)
  // already claimed focus during mount; Close and Esc give it back to what opened it (#proj-workspace:#445).
  useEffect(() => {
    if (!hasBrowser) return;
    const panel = panelRef.current;
    if (!panel || panel.contains(panel.ownerDocument.activeElement)) return;
    panel.focus();
  }, [hasBrowser]);
  // The panel is the browser pane's frame (paneFocus.ts): with the focus anywhere in it, the new-tab page and the
  // address row included, the shell's browser keys act on the tab in front (Cmd+R, Cmd+W: the tab, never the app).
  usePaneFrame(panelRef, "browser", conversationId, frontId);
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    // The find keys with the keyboard in the panel instead of the page (useBrowserFindKeys).
    if (findKeys(event)) return;
    if (event.key !== "Escape") return;
    event.preventDefault();
    close();
  }, [close, findKeys]);
  // The grip is rendered wherever the head has one: with its column's tabs in the title's place (#189 rule 4) it
  // draws nothing but stays the head's draggable node. Only a grip that shows takes room in the row.
  const grip = covering ? null : chrome?.grip ?? null;
  const gripRoom = grip !== null && !rowTabs;
  if (!browser) return null;
  const active = browser.tabs.find((tab) => tab.id === browser.activeId) ?? browser.tabs[0]!;
  const activeLabel = browserTabLabel(active);
  const closeLabel = formatMessage({ id: "webPreview.close" });
  const fit = fitBrowserHead({
    width: headWidth,
    chip: artifactBehind,
    tabs: browser.tabs.length,
    pinned: browser.tabs.filter((tab) => tab.pinned).length,
    frontPinned: active.pinned === true,
    frontWidth,
    controls: (covering ? 1 : 0) + (inRow && rowExpand.shown ? 1 : 0) + (covering ? 0 : 1),
    grip: gripRoom,
  });
  return (
    <Panel
      ref={panelRef}
      edge="inset"
      aria-label={activeLabel ? formatMessage({ id: "webPreview.panelLabel" }, { host: activeLabel }) : formatMessage({ id: "webPreview.browser" })}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="relative flex size-full min-h-0 flex-col outline-none keyboard:focus-visible:after:pointer-events-none keyboard:focus-visible:after:absolute keyboard:focus-visible:after:inset-0 keyboard:focus-visible:after:z-chrome keyboard:focus-visible:after:rounded-[inherit] keyboard:focus-visible:after:ring-2 keyboard:focus-visible:after:ring-inset keyboard:focus-visible:after:ring-foreground keyboard:focus-visible:after:content-['']"
      data-testid="web-preview"
      data-side-card-focus=""
    >
      <PanelHeader className="gap-1" data-testid="web-preview-header" {...(covering ? null : chrome?.props)} ref={measureHead}>
        {covering ? (
          <PanelAction aria-label={closeLabel} onClick={close} activateOnTouchEnd data-testid="web-preview-back">
            <ArrowLeft />
          </PanelAction>
        ) : null}
        {artifactBehind ? <ArtifactSwitchChip conversationId={conversationId} title={artifactTitle} titleRoom={fit.chipTitle} /> : null}
        <PanelHeaderContent className="flex-row items-center gap-1 self-stretch md:items-center md:gap-1">
          {rowTabs ?? (
            <BrowserTabStrip bridge={bridge} conversationId={conversationId} tabs={browser.tabs} activeId={active.id} tabsShown={fit.tabsShown} measureFront={measureFront} />
          )}
          {/* The strip owns its hit area (#proj-workspace:#296): the grip that moves the panel stands in the free room
              after New tab (the fit keeps GRIP_ROOM of it), centred there, never over a tab or its close button. It
              is the narrow grip a thread's head takes under 448px (48x24, a 32px bar): the tabs need the room. */}
          {gripRoom ? (
            <span
              className="relative flex-1 self-stretch [&_[data-side-grip]]:w-12 [&_[data-side-grip]]:before:w-8"
              style={GRIP_ROOM_STYLE}
              data-testid="web-preview-grip-room"
            >
              {grip}
            </span>
          ) : grip}
        </PanelHeaderContent>
        <PanelActions>
          {inRow ? <RowExpandAction region="artifact" testId="web-preview-expand" /> : null}
          {covering ? null : (
            <Tooltip content={closeLabel}>
              <PanelAction aria-label={closeLabel} onClick={close} data-testid="web-preview-close">
                <X />
              </PanelAction>
            </Tooltip>
          )}
        </PanelActions>
      </PanelHeader>
      <BrowserToolRow bridge={bridge} conversationId={conversationId} tab={active} />
      <BrowserTabNotices bridge={bridge} conversationId={conversationId} tab={active} />
      <RowRegionBody>
        <BrowserTabPage bridge={bridge} conversationId={conversationId} tab={active} />
      </RowRegionBody>
    </Panel>
  );
}
