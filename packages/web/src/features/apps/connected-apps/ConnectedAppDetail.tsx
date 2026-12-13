import { Button, ConversationPanelTabs, Dialog, DialogBody, DialogClose, DialogHeader, Panel, PanelAction, PanelNotice, PanelNoticeActions, PanelNoticeContent, ScrollArea, Separator, Tabs, TabsPanel, helperText } from "@botiverse/raft-ui";
import type { HelperTextWhy } from "@botiverse/raft-ui";
import { useServerPageDocumentLabel } from "../../../utils/browserDocumentTitle";
import { Info, X } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useIntl } from "react-intl";
import Banner from "../../../components/ui/Banner";
import { NarrowDialogContent } from "../../../components/ui/NarrowDialog";
import AppPanelHeader from "../../../components/ui/PanelHeader";
import ColumnResizeHandle from "../../../components/ui/ColumnResizeHandle";
import { ConnectedAppLogo } from "../../../components/settings/ConnectedAppLogo";
import { RowExpandAction } from "../../../components/layout/RowExpandAction";
import { APPS_PAGE_APP } from "../../../components/layout/rowPlan";
import { regionPressed, RowRegionContext, useRowPlanStore } from "../../../components/layout/rowPlanStore";
import { SidePanelEscapeProvider, useSidePanelEscape } from "../../../components/task/sidePanelEscape";
import { useDomMeasureEffect } from "../../../hooks/effectPrimitives";
import { useFocusRestore } from "../../../hooks/useFocusRestore";
import { useColumnWidth } from "../../../store/columnWidthStore";
import { AppDetailHostContext } from "./appDetailHost";
import type { AppDetailHost } from "./appDetailHost";
import { AppNavigationBarButton } from "../AppNavigationBar";
import { useAppNavigationBar } from "../useAppNavigationBar";

type ConnectedAppDetailProps = {
  /** The App's id (the record's, a listing's): which App is open, whatever its name. */
  appKey: string;
  /** The App's name: the panel's title. */
  title: string;
  /** The App's logo for the panel's head (its initials from `title` without one), and the seed of its initials' colour. */
  logoUrl: string | null | undefined;
  logoSeed: string;
  /** The id of the App's name in its identity block: the panel's (or dialog's) name. */
  labelledBy: string;
  onClose: () => void;
  closeLabel: string;
  identity: ReactNode;
  /**
   * The panel shows the identity and its actions (default). An App built
   * here's tabs after Overview are forms (v33 E2): the panel's head already
   * names the App, so they go, and the panel is named by `title`. The dialog
   * keeps them: they are its head.
   */
  identityShown?: boolean;
  /**
   * The detail's own actions beside the identity (Discover's Add for an App
   * this Server hasn't added, R41): at the head's end in the dialog and in a
   * wide panel, under the name in a narrow one (as the design's).
   */
  actions?: ReactNode;
  /**
   * An installed Raft App: its actions end with Add to navigation bar (or
   * Remove from navigation bar), where the person may put it there
   * (AppNavigationBarButton; raft-design navigation.md, "The person's places").
   */
  navigationBarPlace?: boolean;
  /** Actions after the content (an App built here: Save on a tab that edits it). The dialog adds its Close; the panel has × in its head. */
  footerActions?: ReactNode;
  /**
   * An info notice over everything else (an App built here, for the people who
   * can change it: D22): the panel's strip under its head (raft-ui
   * PanelNotice), the dialog's Banner at the top of its body.
   */
  notice?: DetailNotice;
  /**
   * Tabs (an App built here: Overview, then its editor's parts): raft-ui Tabs
   * around the row (`list`, a TabsList, under the notice and outside the
   * scrolling content) and the content, which is the selected tab's
   * TabsPanel (`children` are what `value` shows).
   */
  tabs?: DetailTabs;
  children: ReactNode;
};

export type DetailTabs = { value: string; onValueChange: (value: string) => void; list: ReactNode };

/**
 * `body`: what follows the title (its helper text's reason `why`, raft-ui Writing › Helper text; by default who sees
 * it, `audience`); `text`: the title and body as the panel's notice shows them (one message joined by the catalog, or
 * a node of their own). `action`: one button, at the end of the panel's strip, on its first line (PanelNoticeActions),
 * or the dialog's Banner's action.
 */
export type DetailNotice = {
  title: string;
  body: string;
  text: ReactNode;
  testId?: string;
  action?: ReactNode;
  why?: HelperTextWhy;
  about?: string;
};

/**
 * An App's details (installed, or in the Marketplace): the Apps page's side
 * column with Expand, or, outside it, a centred dialog. The same content in
 * both: an identity head, the sections, then the footer's actions.
 */
export function ConnectedAppDetail({ navigationBarPlace = false, ...props }: ConnectedAppDetailProps) {
  const host = useContext(AppDetailHostContext);
  const bar = useAppNavigationBar(navigationBarPlace ? props.appKey : null, props.title);
  const barButton = bar ? <AppNavigationBarButton bar={bar} /> : null;
  const actions = barButton ? <>{props.actions}{barButton}</> : props.actions;
  return host ? <ConnectedAppDetailPanel {...props} actions={actions} host={host} /> : <ConnectedAppDetailDialog {...props} actions={actions} />;
}

/** The column beside the list (TasksRoute's task column's frame): its left seam is its own, with the drag handle on it. */
const COLUMN_CLASS = "relative flex min-h-0 shrink-0 flex-col border-l border-line-seam bg-layer-canvas";
/** Over the list (a phone, a region under 720px): the page's whole area, the list mounted under it. */
const COVER_CLASS = "absolute inset-0 z-cover flex min-h-0 flex-col bg-layer-canvas";

/**
 * The details as the Apps page shows them (raft-design Panel, navigation.md
 * "Opening an item"; App detail v6). Beside the list they are a column of
 * MainLayout's row, as the Tasks page's task is (rowPlan APPS_PAGE_APP): at
 * the detail column's remembered width (400 by default, shared with the
 * profile and the task), its left seam dragged down to 160px (its content
 * kept at 320 and clipped, fading at its edge), its head the App's icon and
 * name with the row's Expand and Close (the window controls, Expand right
 * before Close). Expanded, it fills the row and the list stays a 160px strip;
 * Expand again, or Escape, puts the row back (rowPlanStore's Escape, before
 * the panel's own). Where the page's region can't hold both (a phone, a
 * region under 720px) they cover the list with Back and no Expand.
 *
 * Not modal: a region named by the App (Panel renders a `section`). Opening
 * it (or another App in it) moves focus into it, unless something in it took
 * focus already (the Bot row, opened from the App's add link); closing it,
 * by ×, Back or Escape, gives focus back to what opened it, else (a link
 * opened it) to the App's card or the list. Escape is the side panels'
 * (useSidePanelEscape): only with focus inside, a search with text first,
 * then the panel closes.
 */
function ConnectedAppDetailPanel({
  appKey,
  title,
  logoUrl,
  logoSeed,
  labelledBy,
  onClose,
  closeLabel,
  identity,
  identityShown = true,
  actions,
  footerActions,
  notice,
  tabs,
  children,
  host,
}: ConnectedAppDetailProps & { host: AppDetailHost }) {
  const { formatMessage } = useIntl();
  const panelRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { placement, fallbackFocus } = host;
  const beside = placement.mode === "beside";
  const inRow = beside && placement.rowSlot !== undefined;
  const width = useColumnWidth("detail");
  const expanded = useRowPlanStore((s) => regionPressed(s.plan, APPS_PAGE_APP));
  const appKeyRef = useRef(appKey);
  useEffect(() => {
    appKeyRef.current = appKey;
  }, [appKey]);
  // The page's title names the open App: the browser tab, and the phone app's native header, which reads
  // document.title (#wg-apps-ux:#44).
  useServerPageDocumentLabel(title);
  const returnFocus = useCallback(() => [openerRef.current, ...fallbackFocus(appKeyRef.current)], [fallbackFocus]);
  const restoreFocus = useFocusRestore(returnFocus);

  // A column of the row while it stands beside the list (ChannelSideArea plans it: rowPlan withAppsPageAppColumn).
  useLayoutEffect(() => {
    if (!inRow) return undefined;
    useRowPlanStore.setState({ appsPageOpen: true });
    return () => useRowPlanStore.setState({ appsPageOpen: false });
  }, [inRow]);

  // What opened this App (a card), measured before paint and before focus moves in; then focus moves in. Keyed on
  // the App, not its name: two Apps of one name are two openings.
  useDomMeasureEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const doc = panel.ownerDocument;
    const active = doc.activeElement;
    openerRef.current = active instanceof (doc.defaultView?.HTMLElement ?? HTMLElement) && active !== doc.body && !panel.contains(active)
      ? active
      : null;
    if (!panel.contains(doc.activeElement)) panel.focus({ preventScroll: true });
  }, [appKey]);

  // Closed (by any path, Back included): focus goes back to the opener, else the App's card or the list.
  useEffect(() => () => restoreFocus(), [restoreFocus]);

  const steps = useSidePanelEscape(panelRef, true, { onClose, returnFocus: () => returnFocus().find((target) => target?.isConnected) ?? null });
  const backProps = useMemo(() => ({
    "aria-label": formatMessage({ id: "common.announcement.back" }),
    "data-testid": "app-detail-panel-back",
  }), [formatMessage]);

  const footer = footerActions ? (
    <div className="flex flex-wrap items-center justify-end gap-2" data-testid="connected-app-detail-footer">{footerActions}</div>
  ) : null;
  const scroller = (
    <SidePanelEscapeProvider value={steps}>
      <ScrollArea
        className="min-h-0 flex-1"
        // The page's insets (raft-design spacing.md): the surface's sides, 12px under the head with a mouse.
        contentClassName="px-(--surface-inset) pt-(--page-top) pb-8 safe-bottom"
      >
        {/* Every section keeps its own height: the column scrolls, never squeezes them (a Card is overflow-hidden). */}
        <div className="mx-auto flex max-w-250 flex-col gap-5 *:shrink-0" data-testid="connected-app-detail-body">
          {/* The identity, then its actions: under the name in a narrow panel, at the head's end in a wide one. */}
          {identityShown ? (
            <div className="flex min-w-0 flex-col gap-3 @2xl/app-detail:flex-row @2xl/app-detail:items-start">
              <div className="min-w-0 flex-1">{identity}</div>
              {actions ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2 ps-15 @2xl/app-detail:ps-0" data-testid="connected-app-detail-actions">
                  {actions}
                </div>
              ) : null}
            </div>
          ) : null}
          {tabs ? (
            // The selected tab's content, its Save at its end.
            <TabsPanel value={tabs.value} className="flex flex-col gap-5 *:shrink-0" data-testid="connected-app-detail-tabpanel">
              {children}
              {footer}
            </TabsPanel>
          ) : <>{children}{footer}</>}
        </div>
      </ScrollArea>
    </SidePanelEscapeProvider>
  );

  const panel = (
    <Panel
      ref={panelRef}
      edge="inset"
      tabIndex={-1}
      // Without the identity its name is gone: the panel takes the App's name itself.
      {...(identityShown ? { "aria-labelledby": labelledBy } : { "aria-label": title })}
      // The content lays itself out for the panel's width (raft-design responsive.md, Switch on the region's width).
      className="@container/app-detail flex min-h-0 min-w-0 flex-1 flex-col bg-layer-canvas text-foreground outline-none"
      data-testid="app-detail-panel"
      data-placement={placement.mode}
      data-expanded={expanded ? "true" : "false"}
      data-app-key={appKey}
    >
      <AppPanelHeader
        title={title}
        iconSlot={<ConnectedAppLogo name={title} logoUrl={logoUrl} seed={logoSeed} size="header" />}
        iconKind="avatar"
        iconAlwaysVisible
        // Over the list it is a pushed page: Back alone (navigation.md, Closing), nothing to expand into.
        onMobileBack={beside ? undefined : onClose}
        backButtonVisibility={beside ? "responsive" : "always"}
        mobileBackProps={backProps}
        actions={beside ? (
          <>
            <RowExpandAction region={APPS_PAGE_APP} testId="app-detail-panel-expand" />
            <PanelAction aria-label={closeLabel} onClick={onClose} data-testid="app-detail-panel-close">
              <X />
            </PanelAction>
          </>
        ) : undefined}
      />
      {/* The strip under the head (raft-design Banner: under a panel's head, PanelNotice; at most two lines), pinned. */}
      {notice ? (
        <PanelNotice status="info" data-testid={notice.testId}>
          <Info aria-hidden="true" />
          <PanelNoticeContent className="break-words">{notice.text}</PanelNoticeContent>
          {notice.action ? <PanelNoticeActions>{notice.action}</PanelNoticeActions> : null}
        </PanelNotice>
      ) : null}
      {tabs ? (
        // The tabs hold the row and the content. The row is raft-ui's panel tab row (its seam and insets, as an
        // agent's profile tabs), pinned; it scrolls sideways in its own box, never widening the panel.
        <Tabs value={tabs.value} onValueChange={tabs.onValueChange} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ConversationPanelTabs className="min-w-0">{tabs.list}</ConversationPanelTabs>
          {scroller}
        </Tabs>
      ) : scroller}
    </Panel>
  );

  if (!beside) {
    return <div className={COVER_CLASS} data-testid="app-detail-cover">{panel}</div>;
  }
  const column = (
    <div
      className={COLUMN_CLASS}
      // Its remembered width; in the planned row, the width the row gives it (rowLayout `--row-width`).
      style={{ width }}
      data-row-column={inRow ? APPS_PAGE_APP : undefined}
      data-testid="app-detail-column"
    >
      <ColumnResizeHandle column="detail" edge="left" ownBorder data-testid="app-detail-resize" />
      <RowRegionContext.Provider value={APPS_PAGE_APP}>{panel}</RowRegionContext.Provider>
    </div>
  );
  // In the row, right after the list's column (until its slot has mounted, nothing yet); else beside the list in the page.
  return inRow ? (placement.rowSlot ? createPortal(column, placement.rowSlot) : null) : column;
}

/**
 * The details outside the Apps page (Settings › Applications): a centred
 * card, on a phone too (view-only dialogs stay centred; stdrc, Artea,
 * 2026-10-21), at the DS Dialog's lg width (640) for its key-value facts. A
 * raft-ui Dialog: Base UI owns Esc, the focus trap and focus return; the body
 * scrolls between the identity head and the footer. No scrim press, as the
 * old Modal.
 */
function ConnectedAppDetailDialog({
  labelledBy,
  onClose,
  closeLabel,
  identity,
  actions,
  footerActions,
  notice,
  tabs,
  children,
}: ConnectedAppDetailProps) {
  const { formatMessage } = useIntl();
  const popupRef = useRef<HTMLDivElement | null>(null);
  const handleOpenChange = useCallback((open: boolean) => { if (!open) onClose(); }, [onClose]);
  return (
    // disablePointerDismissal is deliberate, as the old Modal: a stray press doesn't lose the place in a long detail.
    <Dialog open disablePointerDismissal onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        ref={popupRef}
        narrow="centered"
        size="lg"
        // Focus starts on the dialog itself, as the old Modal: not on ×.
        initialFocus={popupRef}
        title={null}
        closeLabel={closeLabel}
        aria-labelledby={labelledBy}
        header={(
          <DialogHeader className="items-start">
            {/* The head is two columns, content and ×; the actions share the
                first with the identity, so × stays at the top-right (and a
                direct child, as a phone sheet needs). */}
            {actions ? (
              <div className="flex min-w-0 items-start gap-3">
                <div className="min-w-0 flex-1">{identity}</div>
                <div className="flex shrink-0 items-center gap-2" data-testid="connected-app-detail-actions">{actions}</div>
              </div>
            ) : identity}
            <DialogClose aria-label={closeLabel} />
          </DialogHeader>
        )}
      >
        {/* The body scrolls (overflow-y-auto, flex-1 in a max-height dialog), so
            its sections must keep their own height: a raft-ui Card is
            overflow-hidden, whose automatic minimum height is 0, and as a
            shrinkable flex item it was squeezed to a sliver once the detail
            outgrew the dialog. shrink-0 on every section; the body scrolls instead. */}
        {/* Inside a dialog a notice is part of the content: a Banner (raft-design Banner), pinned over the body. */}
        {notice ? (
          <div className="min-w-0 shrink-0 px-(--surface-inset) pt-2">
            <Banner intent="info" density="sm" live={false} withIcon title={notice.title} actions={notice.action} data-testid={notice.testId}>{helperText(notice.body, { why: notice.why ?? "audience", about: notice.about ?? "an App built here" })}</Banner>
          </div>
        ) : null}
        {tabs ? (
          // The tabs hold the row (pinned, a seam under it, scrolling sideways in its own box) and the body.
          <Tabs value={tabs.value} onValueChange={tabs.onValueChange} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="min-w-0 shrink-0 border-b border-line-seam px-(--surface-inset)">{tabs.list}</div>
            <DialogBody className="text-foreground" data-testid="connected-app-detail-body">
              <TabsPanel value={tabs.value} className="flex flex-col gap-4 pt-4 pb-4 *:shrink-0" data-testid="connected-app-detail-tabpanel">{children}</TabsPanel>
            </DialogBody>
          </Tabs>
        ) : (
          <DialogBody className="flex flex-col gap-4 pt-4 pb-4 text-foreground *:shrink-0" data-testid="connected-app-detail-body">
            {children}
          </DialogBody>
        )}
        <div className="shrink-0 px-(--surface-inset) pb-(--surface-inset)">
          <Separator className="mb-4" />
          <div className="flex items-center justify-end gap-2">
            {footerActions}
            <Button type="button" variant="outline" onClick={onClose} size="lg">
              {formatMessage({ id: "settings.common.close" })}
            </Button>
          </div>
        </div>
      </NarrowDialogContent>
    </Dialog>
  );
}
