import { useCallback, useContext, useEffect, useRef } from "react";
import type { KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowLeft, X } from "lucide-react";
import { asChannelId } from "@botiverse/raft-shared";
import { Panel, PanelAction, PanelActions, PanelHeader, PanelHeaderContent } from "@botiverse/raft-ui";

import Tooltip from "../../components/ui/Tooltip";
import { PanelHeadChromeContext, RowExpandAction, RowRegionBody, useHeadWidth, useRowInRow } from "../../components/layout/appPanelHead";
import type { FrameHostLayerTier } from "../../components/layout/frameHost";
import { usePhoneHistoryEntry } from "../../apps/artifacts";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { canShowWebPreview, useWebPreviewStore } from "./webPreviewStore";
import type { WebPreviewPage } from "./webPreviewStore";
import { openObject } from "../../workspace/openObject";
import "./pageOpener";
import { desktopWebPreviewView, useDesktopWebPreviewState } from "./useWebPreview";
import { DesktopWebPreviewHead } from "./DesktopWebPreviewHead";
import { useAddressParts } from "./useAddressParts";
import { WebPreviewHeadActions, WebPreviewHeadAddress } from "./WebPreviewHead";
import { WebPreviewPageBody } from "./WebPreviewPageBody";

/**
 * The page beside the conversation, in the side area's
 * Artifact place, laid out, resized and covering on a phone as the Artifact
 * viewer is. The head is the panel head every column has: the address (host
 * bold, the rest muted), then its own actions: Open in new tab, the width
 * toggle and Refresh, stepping out as the head narrows; then the row's Expand
 * and Close (raft-design panel.md, Rules: own actions, then window controls).
 * Then the page, sandboxed, and one quiet line at the foot, the way out of a
 * site that refuses to be framed. An http:// page is never framed (mixed
 * content): an empty state says so and opens it in a new tab (the native view
 * below shows it, its address bar marked Not secure). The address, the
 * actions, the foot's line and the empty state are WebPreviewHead's, shared
 * with a web page tab under workspace tabs.
 *
 * In Raft Desktop with its web preview view, the page is a real
 * browser view the shell lays over a placeholder (DesktopWebPreviewView):
 * the head is a tab row and an address bar (DesktopWebPreviewHead, after
 * Remy's side-window prototype): the view's current address, Back, Forward,
 * Reload and Open in browser (the system browser); no width toggle and no
 * foot line (nothing refuses a real view). Esc pressed in the page stays with
 * the page (the view has its own keyboard focus; nothing forwards it here).
 * Off, or in a browser: the frame.
 */
export function WebPreviewPanel({ page, covering, frameLayer = "base" }: {
  page: WebPreviewPage;
  covering: boolean;
  /** The frame host layer's tier for the page's frame: "cover" while the card covers or floats over the conversation. */
  frameLayer?: FrameHostLayerTier;
}) {
  const { formatMessage } = useIntl();
  const width = useWebPreviewStore((s) => s.width);
  const reloads = useWebPreviewStore((s) => s.reloads);
  const setWidth = useWebPreviewStore((s) => s.setWidth);
  const reload = useWebPreviewStore((s) => s.reload);
  const close = useWebPreviewStore((s) => s.close);
  const chrome = useContext(PanelHeadChromeContext);
  const rowTabs = chrome?.tabs ?? null;
  const inRow = useRowInRow("artifact");
  const [measureHead, headWidth] = useHeadWidth();
  // The desktop app's native view, else null: the frame.
  const native = desktopWebPreviewView();
  const nativeState = useDesktopWebPreviewState(native);
  const currentUrl = (native && nativeState?.url) || page.url;
  const { host, rest } = useAddressParts(currentUrl);
  // The frame never shows http (mixed content); the native view does, marked Not secure.
  const framed = canShowWebPreview(page.url, native !== null);
  const panelRef = useRef<HTMLElement | null>(null);
  // Focus moves into the panel when a page opens in it; Close and Esc give it
  // back to the button that opened it (webPreviewStore's return focus).
  useEffect(() => {
    panelRef.current?.focus();
  }, [page.url]);
  // On a phone the page covers the conversation as a page of its own: the
  // system Back closes it, as it does the Artifact viewer.
  const phone = useMediaQuery("(max-width: 767px)");
  usePhoneHistoryEntry(covering && phone, close);
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close();
  }, [close]);
  // In the desktop app window.open goes to the system browser (main's window-open handler).
  // The frame's one page has no tab of its own (openerTab null); it is beside its conversation.
  const openTab = useCallback(() => {
    openObject({ kind: "page", url: currentUrl }, { from: "page", openerTab: null, conversationId: asChannelId(page.conversationId), pageAction: "openInBrowser" });
  }, [currentUrl, page.conversationId]);
  // Refresh reloads the native view's page; the frame mounts again (webPreviewStore.reloads).
  const refresh = useCallback(() => (native ? native.reload() : reload()), [native, reload]);

  const closeLabel = formatMessage({ id: "webPreview.close" });
  return (
    <Panel
      ref={panelRef}
      edge="inset"
      aria-label={formatMessage({ id: "webPreview.panelLabel" }, { host })}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex size-full min-h-0 flex-col outline-none keyboard:focus-visible:outline-2 keyboard:focus-visible:outline-solid keyboard:focus-visible:-outline-offset-2 keyboard:focus-visible:outline-foreground"
      data-testid="web-preview"
      data-side-card-focus=""
    >
      {native && framed ? (
        // Raft Desktop's native view: a tab row and an address bar (DesktopWebPreviewHead).
        <DesktopWebPreviewHead
          bridge={native}
          state={nativeState}
          url={currentUrl}
          host={host}
          rest={rest}
          covering={covering}
          inRow={inRow}
          onRefresh={refresh}
          onOpenInBrowser={openTab}
          onClose={close}
        />
      ) : (
        <PanelHeader data-testid="web-preview-header" {...(covering ? null : chrome?.props)} ref={measureHead}>
          {covering ? (
            // Covering (a phone, a narrow panel) Back closes it, as the Artifact viewer's does.
            <PanelAction aria-label={closeLabel} onClick={close} activateOnTouchEnd data-testid="web-preview-back">
              <ArrowLeft />
            </PanelAction>
          ) : null}
          <PanelHeaderContent>
            {rowTabs ?? <WebPreviewHeadAddress url={currentUrl} host={host} rest={rest} />}
            {covering ? null : chrome?.grip}
          </PanelHeaderContent>
          <PanelActions>
            {/* The page's own actions, stepping out as the head narrows; Expand and Close always stay. */}
            <WebPreviewHeadActions
              headWidth={headWidth}
              framed={framed}
              covering={covering}
              native={native !== null}
              width={width}
              onOpen={openTab}
              onRefresh={refresh}
              onWidth={setWidth}
            />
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
      )}
      <RowRegionBody>
        <WebPreviewPageBody
          url={page.url}
          title={host}
          framed={framed}
          width={covering || native ? "desktop" : width}
          reloads={reloads}
          native={native}
          layer={frameLayer}
          onOpen={openTab}
        />
      </RowRegionBody>
    </Panel>
  );
}
