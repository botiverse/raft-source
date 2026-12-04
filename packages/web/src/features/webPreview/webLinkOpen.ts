import { create } from "zustand";
import type { DesktopWebPreviewBridge } from "@botiverse/raft-shared";
import { useAnnouncementStore } from "../../store/announcementStore";
import { useLegacyTaskPanelStore } from "../../store/legacyTaskPanelStore";
import { useThreadStore } from "../../store/threadStore";
import { trackWebPreviewOpened } from "../../analytics/webPreview";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { browserOf, useBrowserTabsStore } from "./browserTabsStore";
import { installedAppFor } from "./installedApps";
import { OVERLAY_PORTAL_SELECTOR } from "./webPreviewOverlays";
import { canShowWebPreview, openWebPreviewBeside, openWebPreviewInNewTab, webPreviewHostOf, webPreviewTarget } from "./webPreviewStore";

const ANNOUNCEMENT_MODAL_SELECTOR = '[data-testid="announcement-modal"]';

function isInsideOverlay(from: Element | null): boolean {
  return Boolean(from?.closest(OVERLAY_PORTAL_SELECTOR));
}

function hasBlockingModal(from: Element | null): boolean {
  if (useThreadStore.getState().taskModal !== null) return true;
  if (typeof document !== "undefined" && useAnnouncementStore.getState().pending.length > 0 && document.querySelector(ANNOUNCEMENT_MODAL_SELECTOR) !== null) return true;
  return isInsideOverlay(from) && useLegacyTaskPanelStore.getState().task !== null;
}

export type WebPreviewOverlayDismisser = (from: Element | null) => void;

/** Mutable hover/focus state shared by floating link overlays dismissed when opening a native web preview. */
export interface OverlayDismissState {
  open: boolean;
  suppressReopen: boolean;
  dismissedForBrowser: boolean;
  pointerInside: boolean;
}

/** Create fresh tracking state for a floating link overlay. */
export function createOverlayDismissState(): OverlayDismissState {
  return { open: false, suppressReopen: false, dismissedForBrowser: false, pointerInside: false };
}

/** Mark pointer inside an overlay trigger and lift any prior browser-dismiss reopen suppression. */
export function markOverlayPointerEnter(state: OverlayDismissState): void {
  state.pointerInside = true;
  state.suppressReopen = false;
}

/** Mark pointer outside an overlay trigger and lift any prior browser-dismiss reopen suppression. */
export function markOverlayPointerLeave(state: OverlayDismissState): void {
  state.pointerInside = false;
  state.suppressReopen = false;
}

/** Lift reopen suppression on blur only once the pointer is no longer parked on the trigger. */
export function clearOverlaySuppressOnBlur(state: OverlayDismissState): void {
  if (!state.pointerInside) state.suppressReopen = false;
}

/**
 * Dismiss an open overlay (or suppress hover reopen from its trigger) when opening a native web preview.
 * Preserves an earlier `dismissedForBrowser` flag if invoked repeatedly while the overlay is mid-close, and
 * treats clicks originating inside a still-mounted overlay (such as `closeOnClick` menu link items whose own
 * close handler fires before the link click handler) as browser-driven dismissals.
 */
export function dismissOverlayForBrowser(
  from: Element | null,
  trigger: HTMLElement | null,
  overlay: HTMLElement | null,
  state: OverlayDismissState,
  actions: { close: () => void } | null,
): void {
  const fromTrigger = Boolean(from && trigger && (from === trigger || trigger.contains(from)));
  const fromOverlay = Boolean(from && overlay && overlay.contains(from));
  if (fromTrigger) state.suppressReopen = true;
  if (!state.open && !fromTrigger && !fromOverlay) return;
  if (state.open || fromOverlay) state.dismissedForBrowser = true;
  actions?.close();
}

/**
 * Coordinate overlay `onOpenChange` transitions with browser-driven dismissal: cancels hover reopen while
 * suppressed, clears stale suppression flags on genuine reopen, and skips custom focus restoration when the
 * overlay closed to open a native web preview.
 */
export function handleOverlayDismissOpenChange(
  nextOpen: boolean,
  eventDetails: { cancel: () => void },
  state: OverlayDismissState,
  onNonBrowserClose?: () => void,
): void {
  if (nextOpen && state.suppressReopen) {
    eventDetails.cancel();
    return;
  }
  state.open = nextOpen;
  if (nextOpen) {
    state.dismissedForBrowser = false;
    return;
  }
  if (state.dismissedForBrowser) {
    if (onNonBrowserClose) state.dismissedForBrowser = false;
    return;
  }
  onNonBrowserClose?.();
}

/** Return `false` once to suppress Base UI `finalFocus` after a browser-driven dismissal, otherwise `true`. */
export function consumeOverlayFinalFocus(state: OverlayDismissState): boolean {
  if (!state.dismissedForBrowser) return true;
  state.dismissedForBrowser = false;
  return false;
}

const linkOverlayDismissers = new Set<WebPreviewOverlayDismisser>();

/** Register a floating link overlay (hover preview card / consent popover / overflow menu) to dismiss before opening a native web preview. */
export function registerWebPreviewOverlayDismisser(dismiss: WebPreviewOverlayDismisser): () => void {
  linkOverlayDismissers.add(dismiss);
  return () => {
    linkOverlayDismissers.delete(dismiss);
  };
}

function dismissBlockingModals(from: Element | null): void {
  const thread = useThreadStore.getState();
  if (thread.taskModal !== null) thread.closeTaskModal();
  const announcement = useAnnouncementStore.getState().pending[0];
  if (announcement && typeof document !== "undefined" && document.querySelector(ANNOUNCEMENT_MODAL_SELECTOR) !== null) {
    // Local close hides the modal without sending a server read-complete dismissal when leaving for a browser tab.
    useAnnouncementStore.getState().close(announcement.id);
  }
  if (isInsideOverlay(from)) {
    const legacy = useLegacyTaskPanelStore.getState();
    if (legacy.task !== null) legacy.closeLegacyTask();
  }
  for (const dismiss of [...linkOverlayDismissers]) {
    if (!linkOverlayDismissers.has(dismiss)) continue;
    try {
      dismiss(from);
    } catch {
      // A failing overlay dismisser must never prevent opening the native web preview.
    }
  }
}

function hostForActivation(from: Element | null, nativeView = true): string | null {
  return webPreviewHostOf(from, { ignoreInert: nativeView && hasBlockingModal(from) });
}

function activateBeside(
  href: string,
  from: HTMLElement | null,
  raftHostnames: readonly string[],
  nativeView: boolean,
  app?: { origin: string },
): boolean {
  const anchor = from?.isConnected ? from : null;
  const target = webPreviewTarget(href, raftHostnames);
  if (!target || !canShowWebPreview(target.href, nativeView)) return false;
  const conversationId = hostForActivation(anchor, nativeView);
  if (!conversationId) return false;
  const inOverlay = isInsideOverlay(anchor);
  if (nativeView) dismissBlockingModals(anchor);
  return openWebPreviewBeside(target.href, anchor, nativeView && inOverlay ? null : anchor, raftHostnames, nativeView, {
    ...(app ? { app } : null),
    conversationId,
  });
}

/**
 * A plain web link in a message, in Raft Desktop with its web preview view:
 * whether it can open beside the conversation, opening it either way, and
 * the native right-click menu's Open Beside.
 * MessageWebLink decides when; the rules of what opens beside stay
 * webPreviewStore's (http(s), not Raft's own hosts, no credentials, a
 * conversation to open beside).
 */

/** Whether `href` can open beside the conversation `from` is in, in the native view. */
export function canOpenWebLinkBeside(href: string, from: Element | null, raftHostnames: readonly string[]): boolean {
  return webPreviewTarget(href, raftHostnames) !== null && hostForActivation(from) !== null;
}

/**
 * Opens the link beside the conversation, or, where it can't, in the system browser. `via`: the entry it came from,
 * for web_preview_opened (a content link the router decided, or the native link menu's Open Beside).
 */
export function openWebLinkBeside(href: string, from: HTMLElement | null, raftHostnames: readonly string[], via: "content_link" | "link_menu" = "content_link"): void {
  if (activateBeside(href, from, raftHostnames, true)) trackWebPreviewOpened(via, "beside");
  else openWebPreviewInNewTab(href);
}

/** Opens a MessageCard link button beside the conversation, dismissing blocking modals; false lets the anchor fall back. */
export function openCardLinkBeside(href: string, from: HTMLElement | null, raftHostnames: readonly string[], nativeView: boolean): boolean {
  if (!activateBeside(href, from, raftHostnames, nativeView)) return false;
  trackWebPreviewOpened("card_button", "beside");
  return true;
}

/**
 * Opens the link in a new tab of the conversation's built-in browser, behind the tab in front (a middle
 * click); with no browser open yet, or on a shell without tabs, as openWebLinkBeside.
 */
export function openWebLinkBehind(href: string, from: HTMLElement | null, raftHostnames: readonly string[]): void {
  const anchor = from?.isConnected ? from : null;
  const target = webPreviewTarget(href, raftHostnames);
  const conversationId = target ? hostForActivation(anchor) : null;
  const browsers = useBrowserTabsStore.getState();
  if (target && conversationId && getDesktopBridge()?.webPreview?.tabs && browserOf(browsers, conversationId)) {
    if (browsers.openUrlInTab(conversationId, target.href, { background: true })) trackWebPreviewOpened("content_link", "background");
    return;
  }
  openWebLinkBeside(href, from, raftHostnames);
}

/**
 * A Raft App's link, opened from Raft's own App entry (an App link card's link, `appTabLinkProps`, or any link to an
 * App installed on this Server, openInstalledAppBeside; WebLinkRouter): beside the conversation, in a tab of
 * the built-in browser that is that App's (its top-level navigations to the App's origin carry `Raft-Host: desktop`,
 * so the App starts its Log in with Raft, which the shell takes in the app). Whatever How web links open says: the
 * system browser could neither send the header nor take the sign-in. False where it can't open there (no
 * conversation hosts it, an address Raft doesn't show): the caller keeps its own way.
 */
export function openAppBeside(href: string, from: HTMLElement | null, raftHostnames: readonly string[]): boolean {
  const target = webPreviewTarget(href, raftHostnames);
  return target ? activateBeside(target.href, from, raftHostnames, true, { origin: target.origin }) : false;
}

/**
 * Where an App's link opens in Raft when no conversation on screen can take its tab (a message in Activity, search,
 * the inbox, a full-page thread, two conversations side by side; the Apps page): the App's page in the main area, or
 * its tab beside the conversation opened last (railPlaceActions useAppLinkElsewhere, which WebLinkRouter sets in Raft
 * Desktop). `can` asks without opening; `open` opens, false where it can't.
 */
export interface AppLinkElsewhere {
  can: (href: string) => boolean;
  open: (href: string) => boolean;
}

/** The one AppLinkElsewhere set now, in a store so a link's ↗ (useOpensAsAppTab) follows it being set. */
export const useAppLinkElsewhereStore = create<{ elsewhere: AppLinkElsewhere | null }>(() => ({ elsewhere: null }));

export function setAppLinkElsewhere(elsewhere: AppLinkElsewhere | null): () => void {
  useAppLinkElsewhereStore.setState({ elsewhere });
  return () => {
    if (useAppLinkElsewhereStore.getState().elsewhere === elsewhere) useAppLinkElsewhereStore.setState({ elsewhere: null });
  };
}

/**
 * A Raft App's link, plainly clicked, in Raft Desktop on a shell that keeps the tab list: in Raft, never by How web
 * links open (raft-design navigation.md): beside the conversation as the App's tab (openAppBeside), else where
 * AppLinkElsewhere opens it. False where neither can: the caller sends it to the system browser.
 */
export function openAppInRaft(href: string, from: HTMLElement | null, raftHostnames: readonly string[]): boolean {
  if (openAppBeside(href, from, raftHostnames)) {
    trackWebPreviewOpened("app_link", "beside");
    return true;
  }
  // Elsewhere records its own open (railPlaceActions useAppLinkElsewhere): it knows where the App went.
  const elsewhere = useAppLinkElsewhereStore.getState().elsewhere;
  if (!elsewhere?.can(href)) return false;
  // As beside a conversation (activateBeside): nothing Raft shows over the main area (a task, What's new, a hover
  // card or menu) stays on top of the App's native page.
  dismissBlockingModals(from?.isConnected ? from : null);
  return elsewhere.open(href);
}

/**
 * openAppBeside for a conversation that isn't on screen yet (an App's place on the rail clicked with no
 * conversation open: the last one opened is about to be shown, and the App's tab opens beside it). Raft Desktop on a
 * shell that keeps the tab list only, and an address Raft shows; false otherwise, and nothing opens.
 */
export function openAppBesideConversation(href: string, conversationId: string, raftHostnames: readonly string[]): boolean {
  if (!getDesktopBridge()?.webPreview?.tabs?.list) return false;
  const target = webPreviewTarget(href, raftHostnames);
  if (!target || !canShowWebPreview(target.href, true)) return false;
  return openWebPreviewBeside(target.href, null, null, raftHostnames, true, { app: { origin: target.origin }, conversationId });
}

/**
 * A link to a Raft App installed on this Server (installedAppFor), plainly clicked, in Raft Desktop on a shell that
 * keeps the tab list: opened in Raft (openAppInRaft: as that App's tab beside the conversation, else its page in the
 * main area or its tab beside the conversation opened last), whatever How web links open says. WebLinkRouter asks
 * it for every content link; the links it doesn't see (a card button, an App's homepage on the Apps pages and on an
 * agent's page) ask it from their own click. False where it doesn't apply or can't open in Raft: the caller keeps its
 * own way.
 */
export function openInstalledAppBeside(href: string, from: HTMLElement | null, raftHostnames: readonly string[]): boolean {
  if (!getDesktopBridge()?.webPreview?.tabs?.list || !installedAppFor(href)) return false;
  return openAppInRaft(href, from, raftHostnames);
}

/**
 * Whether a plain click on `from`, an App's link to `href` (installedAppFor, or a card's `appTabLinkProps`), opens it
 * in Raft (openAppInRaft), without opening anything: Raft Desktop on a shell that keeps the tab list, an address Raft
 * shows, and a conversation to open it beside, or else the App's page in the main area or a conversation opened last
 * (AppLinkElsewhere). Where it does, the link takes no ↗ and no "(opens in a new tab)" (raft-design navigation.md,
 * "Links that leave Raft").
 */
export function opensAsAppTab(href: string, from: Element | null, raftHostnames: readonly string[]): boolean {
  if (!getDesktopBridge()?.webPreview?.tabs?.list) return false;
  const target = webPreviewTarget(href, raftHostnames);
  if (target === null || !canShowWebPreview(target.href, true)) return false;
  return hostForActivation(from?.isConnected ? from : null) !== null || (useAppLinkElsewhereStore.getState().elsewhere?.can(target.href) ?? false);
}

/** Whether a click is a plain one (the primary button, no modifier): the only click an App's tab takes. */
export function isPlainClick(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** A link's own click handler (a link WebLinkRouter doesn't decide for): openInstalledAppBeside on a plain click, the link's own way otherwise. */
export function openInstalledAppOnPlainClick(
  event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; currentTarget: HTMLAnchorElement; preventDefault: () => void },
  raftHostnames: readonly string[],
): void {
  if (isPlainClick(event) && openInstalledAppBeside(event.currentTarget.href, event.currentTarget, raftHostnames)) event.preventDefault();
}

interface OfferedLink {
  url: string;
  element: HTMLElement;
  raftHostnames: readonly string[];
}

/** The link last right-clicked: the only one the native menu's Open Beside may open. */
let offered: OfferedLink | null = null;
const subscribed = new WeakSet<DesktopWebPreviewBridge>();

/**
 * Called from the link's `contextmenu` event: the shell's native menu for
 * this right-click then offers Open Beside (beside its Open in Browser), and
 * picking it opens the link beside the conversation it is in. Nothing on a
 * shell without the two bridge methods: its menu stays as it was.
 */
export function offerWebLinkMenu(bridge: DesktopWebPreviewBridge, href: string, element: HTMLElement, raftHostnames: readonly string[]): void {
  if (!bridge.offerLinkMenu || !bridge.onOpenLinkBeside) return;
  const target = webPreviewTarget(href, raftHostnames);
  if (!target || hostForActivation(element) === null) return;
  if (!subscribed.has(bridge)) {
    subscribed.add(bridge);
    // Kept for the page's life: one listener, whichever link is right-clicked.
    bridge.onOpenLinkBeside((url) => {
      const link = offered;
      if (!link || webPreviewTarget(url, link.raftHostnames)?.href !== link.url) return;
      openWebLinkBeside(link.url, link.element, link.raftHostnames, "link_menu");
    });
  }
  offered = { url: target.href, element, raftHostnames };
  bridge.offerLinkMenu(target.href);
}
