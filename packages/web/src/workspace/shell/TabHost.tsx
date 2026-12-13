import { Component, createElement, Suspense, useCallback, useEffect, useState } from "react";
import type { FocusEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useIntl } from "react-intl";
import { Button, EmptyState, EmptyStateActions, EmptyStateContent, EmptyStateTitle } from "@botiverse/raft-ui";

import { PanelLoading } from "../../components/layout/PanelLoading";
import type { PaneObjectKind } from "../openObject";
import type { TabId } from "../tabId";
import { tabModuleFor } from "../tabModule";
import type { TabBackground, TabModule, TabNew, TabProviderProps, TabState } from "../tabModule";
import { registerTabEscape, runShellEscapeStep, runTabEscape } from "./escape";
import { useSqueezeStore } from "./squeeze";
import { forgetTabElements, tabElementsOf } from "./tabElements";
import { markPaneFocusEvent, markTabKeyEvent, useTabState } from "./tabState";
import { closeWorkspaceTab, focusWorkspacePane, placeOf, publishWorkspaceTab, useWorkspaceTabsStore } from "./tabsStore";

type AnyModule = TabModule<PaneObjectKind>;
type AnyTab = TabState<PaneObjectKind>;

/** A module with no Provider: its parts render as they are. Module-level, so its identity never changes. */
function NoProvider({ children }: TabProviderProps<PaneObjectKind>) {
  return <>{children}</>;
}

const useNothingNew = (): TabNew => null;
const INLINE: TabBackground = { layer: "inline" };
const useInlineBackground = (): TabBackground | null => INLINE;
const useRowWhenGiven = (): boolean => true;

/**
 * One tab of the shell, mounted once for the tab's life (WorkspaceShell keys
 * the list by TabId and keeps it at the shell's level, never inside a pane):
 * the module's Provider, and inside it the host that runs the module's hooks
 * and renders its parts into the tab's elements (tabElements.ts).
 */
export function TabHost({ tabId }: { tabId: TabId }) {
  const tab = useTabState(tabId);
  const module = tab ? (tabModuleFor(tab.ref.kind) as AnyModule | undefined) : undefined;
  // The elements are forgotten once the tab is gone from the store; a remount of the same tab (Strict Mode) keeps them.
  useEffect(() => () => {
    queueMicrotask(() => {
      // oxlint-disable-next-line react-doctor/no-event-handler -- unmount cleanup of DOM this host owns, not an event
      if (!useWorkspaceTabsStore.getState().tabs[tabId]) forgetTabElements(tabId);
    });
  }, [tabId]);
  const { formatMessage } = useIntl();
  if (!tab || !module) return null;
  const Provider = module.Provider ?? NoProvider;
  return (
    <TabFailureBoundary tabId={tabId} message={formatMessage({ id: "workspace.tabs.cantOpen" })} closeLabel={formatMessage({ id: "workspace.tabs.closeTab" })}>
      <Provider tab={tab}>
        {/* A module hook that suspends waits here, not in the entry's Suspense (which would blank every tab). */}
        <Suspense fallback={null}>
          <TabHostBody module={module} tab={tab} />
        </Suspense>
      </Provider>
    </TabFailureBoundary>
  );
}

/**
 * A module part that throws (its Provider, hooks, row or body) takes down its
 * own tab only: the tab shows the one can't-open look with Close tab, as an
 * object that can't open does, and the rest of the app goes on.
 */
class TabFailureBoundary extends Component<{ tabId: TabId; message: string; closeLabel: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    publishWorkspaceTab(this.props.tabId, { label: { source: "object", icon: null, title: null }, fresh: null, availability: "unavailable", visible: false });
  }

  private close = () => closeWorkspaceTab(this.props.tabId);

  render() {
    if (!this.state.failed) return this.props.children;
    const { tabId, message, closeLabel } = this.props;
    return createPortal(<TabUnavailable message={message} closeLabel={closeLabel} onClose={this.close} />, tabElementsOf(tabId).body);
  }
}

/** ToolRow's handFocus: PR 1's shell puts no focus back after a row's own menus (the row draws them), so nothing to skip. */
const NO_FOCUS_RESTORE = () => {};

function TabHostBody({ module, tab }: { module: AnyModule; tab: AnyTab }) {
  const { formatMessage } = useIntl();
  const tabId = tab.tabId;
  // A tab's module never changes (its kind is fixed), so these are the same hooks on every render.
  const useNew = module.useNew ?? useNothingNew;
  const useBackground = module.useBackground ?? useInlineBackground;
  const useHasToolRow = module.useHasToolRow ?? useRowWhenGiven;
  const label = module.useLabel(tab);
  const fresh = useNew(tab);
  const availability = module.useAvailability(tab);
  const background = useBackground(tab);
  const hasToolRow = useHasToolRow(tab) && module.ToolRow !== undefined;

  // (7) Read once, from the first answer that isn't null; until then Content waits. `fixed` Content stays mounted while
  // hidden, as `inline`: a module's iframe lives in FrameHost's layer (its slot in this tab's body), and only FrameHost
  // unloads it, by its own limit (8 hidden that aren't `busy`; the module sets busy from the same state it reports as
  // keepLoaded, which the shell doesn't read). The shell never unmounts Content or the Provider for that; a native view
  // registers nothing there (tabModule.ts).
  const [layer, setLayer] = useState<TabBackground["layer"] | null>(background?.layer ?? null);
  if (layer === null && background) setLayer(background.layer);
  // Content mounts the first time the tab is in front (a tab restored behind another loads when first shown), then stays.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- a latch (ever in front), not a copy of the prop
  const [shown, setShown] = useState(tab.front);
  if (!shown && tab.front) setShown(true);

  // What the hooks answered, for the tab bar (it renders outside this Provider), synced to the shell's store; the
  // store closes a tab whose module answers `closed` (5) and notes when it comes on screen.
  useEffect(() => {
    publishWorkspaceTab(tabId, { label, fresh, availability: availability.state, visible: tab.visible });
  });

  const registerEscape = useCallback((handler: (event: KeyboardEvent) => boolean) => registerTabEscape(tabId, handler), [tabId]);
  // (8) A frame's reported Escape runs the same chain as one pressed in the pane: this tab's layers, then the shell's.
  const forwardEscape = useCallback((event?: KeyboardEvent) => {
    if (!runTabEscape(tabId, event ?? new KeyboardEvent("keydown", { key: "Escape" }))) runShellEscapeStep();
  }, [tabId]);
  const focusPane = useCallback(() => {
    const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
    if (!place) return;
    // A merged tab chosen in a narrow window is used in the pane it shows in (squeeze.ts).
    const { shown } = useSqueezeStore.getState();
    const host = Object.keys(shown).find((paneId) => shown[paneId] === tabId);
    focusWorkspacePane(place.anchor, host ?? place.pane.id);
  }, [tabId]);
  const closeTab = useCallback(() => closeWorkspaceTab(tabId), [tabId]);

  // A press or a focus anywhere in the tab's parts, its menus and popovers included (React events cross portals).
  const onFocusIn = useCallback((event: PointerEvent | FocusEvent) => {
    markPaneFocusEvent(event.nativeEvent);
    focusPane();
  }, [focusPane]);
  const onKeyDownCapture = useCallback((event: ReactKeyboardEvent) => {
    markTabKeyEvent(event.nativeEvent, tabId);
  }, [tabId]);

  const elements = tabElementsOf(tabId);
  // The row only beside Content: an object that can't open shows the one look alone (its head could name it).
  const opens = availability.state === "ready" || availability.state === "loading";
  const ToolRow = module.ToolRow;
  const loading = <PanelLoading label={formatMessage({ id: "common.loadingLabel" })} testId="workspace-tab-loading" />;
  // What shows in place of Content (the one can't-open look, an actionable view, the shell's wait for useBackground),
  // and whether Content is mounted: shown, or kept hidden behind an actionable view (a fixed tab's frame, unless the
  // module clears it). Content keeps its place in the tree either way, so showing or hiding it never mounts it again.
  let overlay: ReactNode = null;
  let content = false;
  if (shown) {
    if (availability.state === "unavailable") {
      overlay = <TabUnavailable message={availability.message} closeLabel={formatMessage({ id: "workspace.tabs.closeTab" })} onClose={closeTab} />;
    } else if (availability.state === "actionable") {
      overlay = createElement(availability.view, { closeTab });
      content = layer === "fixed" && !availability.clear;
    } else if (availability.state !== "closed") {
      if (layer === null) overlay = loading;
      else content = true;
    }
  }
  const body = (
    <>
      {overlay}
      {content ? (
        <div className="contents" hidden={overlay !== null}>
          <Suspense fallback={loading}>
            <module.Content tab={tab} registerEscape={registerEscape} forwardEscape={forwardEscape} focusPane={focusPane} closeTab={closeTab} />
          </Suspense>
        </div>
      ) : null}
    </>
  );
  return (
    <div
      className="contents"
      data-workspace-tab-host={tabId}
      onPointerDownCapture={onFocusIn}
      onFocusCapture={onFocusIn}
      onKeyDownCapture={onKeyDownCapture}
    >
      {/* Like Content, the row mounts when the tab is first in front and stays mounted, hidden behind another tab (its
          pulled-down head, its own state survive a switch): the pane shows only the front tab's row (layPaneTabs). */}
      {ToolRow && hasToolRow && opens && shown ? createPortal(<Suspense fallback={null}><ToolRow tab={tab} handFocus={NO_FOCUS_RESTORE} /></Suspense>, elements.toolRow) : null}
      {createPortal(body, elements.body)}
    </div>
  );
}

/** (5) The one look of an object that can't open: the module's message and Close tab; never its title or why. */
function TabUnavailable({ message, closeLabel, onClose }: { message: ReactNode; closeLabel: string; onClose: () => void }) {
  return (
    <EmptyState className="flex-1" data-testid="workspace-tab-unavailable">
      <EmptyStateContent>
        <EmptyStateTitle>{message}</EmptyStateTitle>
      </EmptyStateContent>
      <EmptyStateActions>
        <Button variant="outline" size="md" type="button" onClick={onClose}>{closeLabel}</Button>
      </EmptyStateActions>
    </EmptyState>
  );
}
