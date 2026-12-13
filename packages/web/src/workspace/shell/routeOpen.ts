import { mouseTriggerOf, startedInObjectWindow, triggerElementOf } from "../legacyOpeners/triggerElement";
import type { OpenOptions, PaneObjectRef, ShellRouteResult } from "../openObject";
import { tabKeyOf, tabModuleFor } from "../tabModule";
import type { TabKey, TabPlacement } from "../tabModule";
import type { TabId } from "../tabId";
import { WEB_LINK_ATTRIBUTE } from "../../features/webPreview/webLinkRouting";
import { openWebPreviewInNewTab } from "../../features/webPreview/webPreviewStore";
import { keepFocusThrough } from "./keepFocus";
import { raftOwnPageOf } from "./raftPageRef";
import { showMergedTab, useSqueezeStore } from "./squeeze";
import { openWorkspaceTabAfter, replaceWorkspaceNewTab } from "./newTabStore";
import { closeWorkspaceTab, focusWorkspacePane, openWorkspaceTab, placeOf, tabOfKey, useWorkspaceTabsStore } from "./tabsStore";
import type { PaneTarget } from "./tabsStore";

/** A shell pane's element: `data-workspace-pane` is its pane id. */
export const WORKSPACE_PANE_ATTRIBUTE = "data-workspace-pane";
/** The channel's side column (MainLayout's `channel-side-slot`): an open from inside it goes to the side pane. */
const CHANNEL_SIDE_SLOT_SELECTOR = '[data-testid="channel-side-slot"]';

/**
 * The shell's router (openObject's `registerShellRouter`; rules: raft-design
 * design/patterns/tabs-and-panes.md, Opening an object):
 *
 * - a kind with no module → `"legacy"`;
 * - `from: "list"` → `"legacy"` (the pane beside a list comes later);
 * - `from: "url"` → `"legacy"`: the address still names what is open beside
 *   the conversation, and its own opener keeps it (tabs aren't in the
 *   address yet), so a tab would be opened again on every navigation;
 * - a click or key with ⌘, Ctrl, Shift or Alt → `"legacy"`: each kind's
 *   opener decides those today (a new browser tab, an object window), and
 *   the shell has no rule of its own for them yet; a middle click opens a
 *   tab in the background, any other button (a right-button auxclick) is
 *   left alone. Not a web link openObject's link decision already sent to
 *   Raft (`opts.inRaft`, #proj-workspace:#506): a Shift-click on it is a tab
 *   in front, as any open in Raft;
 * - an open from an object window (Raft Desktop) → `"legacy"`: the shell is
 *   the main window's;
 * - a module's `placeOpen` saying `main`, `elsewhere` or `beside` → `"legacy"`,
 *   except `beside` for an object already open as a tab in this anchor: that
 *   tab comes to the front (a thread kept as a tab: a click on its replies
 *   goes to the tab, #proj-workspace:#487); `{ at: "tab" }` or nothing → a
 *   tab. `opts.asTab` (Open as tab, a drop) is the module's to read there;
 * - `opts.toggle` (a header button that shows and hides its panel): the
 *   object's tab in front and on screen closes instead;
 * - the pane: `pane: "side"`, `from: "panel"`, or a trigger inside the
 *   channel's side column → the side pane; a trigger inside a shell pane →
 *   that pane; else the focused pane; else the side pane (made if there is
 *   none);
 * - one tab per object per anchor (`tabKeyOf`): an open tab of the key gets
 *   the ref, its openSeq goes up and it comes to the front; else a new tab, in
 *   front unless the open is a background one (`opts.background`, or a middle
 *   click).
 *
 * An open from a New tab's page (`from: "newTab"`, `openerTab` the New tab) has its own rules: `fromNewTab`.
 *
 * A page whose address is Raft's own (raftOwnPageOf; #proj-workspace:#493 A1) is never a web tab: an Artifact's
 * page opens as that Artifact (these same rules, for the Artifact); any other Raft address is `"legacy"`, a new
 * browser page as with the flag off, and typed into a New tab, which has no legacy opener of its own for it, a new
 * browser page here. An Artifact's page is `"legacy"` too from a page's Open in browser, and from a click on a link
 * that is its own and not a content link (no `data-web-link`: a panel's link, a card's button; the Artifact card's
 * ↗ Open in new page is one, should it ever come here): its own `href`, a new browser page.
 *
 * Where nothing anchors the tabs (no scope or no main anchor yet), `"legacy"`.
 */
export function routeOpen(ref: PaneObjectRef, opts: OpenOptions): ShellRouteResult {
  const raftPage = raftOwnPageOf(ref);
  if (raftPage === "raft") return fromShellNewTab(opts) && ref.kind === "page" && ref.url ? openRaftPageFromNewTab(ref.url) : "legacy";
  if (raftPage) return opensInBrowserPage(opts) ? "legacy" : routeOpen(raftPage, opts);
  if (!tabModuleFor(ref.kind)) return "legacy";
  const newTab = opts.from === "newTab" && opts.openerTab ? opts.openerTab : null;
  if (newTab && useWorkspaceTabsStore.getState().tabs[newTab]?.kind === "newTab") return fromNewTab(ref, opts, newTab);
  if (opts.from === "list" || opts.from === "url") return "legacy";
  if ((isModifiedOpen(opts) && !opts.inRaft) || isOtherButton(opts) || startedInObjectWindow(opts)) return "legacy";
  const placement = placementOf(ref, opts);
  if (placement?.at === "beside") return frontOpenTab(ref, opts) ? true : "legacy";
  const tab = tabOpenOf(ref, opts, placement);
  if (!tab) return "legacy";
  const state = useWorkspaceTabsStore.getState();
  const { scope, anchor } = state;
  if (!scope || !anchor) return "legacy";
  if (opts.toggle) {
    const open = tabOfKey(state, anchor, tab.key);
    if (open && placeOf(state, open)?.pane.front === open && state.published[open]?.visible) {
      closeWorkspaceTab(open);
      return true;
    }
  }
  openWorkspaceTab(anchor, paneTargetOf(anchor, tab.placement, opts), ref, tab.key, isBackgroundOpen(opts));
  return true;
}

/**
 * A result chosen on a New tab (tabs-and-panes.md, New tab, "Choosing a result"):
 * - ↩ or a click: the New tab becomes the object's tab, in place;
 * - ⌥↩, a ⌘ (Ctrl) click or a middle click: another tab right after the New tab, in the background (after those
 *   opened from it already), and the New tab stays with its query;
 * - one tab per object: something already open in this set goes to its tab, wherever it is (its located highlight
 *   once), and the New tab, holding nothing, closes; with ⌥↩ nothing opens and that tab is only marked once.
 * What isn't a tab (a module's `main` or `elsewhere`) is its legacy opener's, and the New tab stays; but a page that
 * isn't a tab (in a browser every page, an App's or another site's, #proj-workspace:#499) opens in a new browser page
 * here, as a Raft address typed here does: the page's legacy opener opens a New Tab page's choice in the built-in
 * browser's tab it shows in, which a shell New tab isn't. A thread's `beside` is a tab here: a New tab is anywhere
 * else (Opening an object).
 */
function fromNewTab(ref: PaneObjectRef, opts: OpenOptions, newTab: TabId): ShellRouteResult {
  if (isOtherButton(opts) || startedInObjectWindow(opts)) return "legacy";
  const placement = placementOf(ref, opts);
  if (placement?.at === "elsewhere" && ref.kind === "page" && ref.url) {
    openWebPreviewInNewTab(ref.url);
    return true;
  }
  if (placement === undefined || placement?.at === "main" || placement?.at === "elsewhere") return "legacy";
  let key: TabKey | undefined;
  try {
    key = tabKeyOf(ref);
  } catch {
    key = undefined;
  }
  const state = useWorkspaceTabsStore.getState();
  const anchor = state.tabs[newTab]?.anchor;
  if (!key || !anchor || !state.scope) return "legacy";
  const trigger = opts.trigger;
  const background = opts.background === true || mouseTriggerOf(opts)?.button === 1 || (trigger !== undefined && (trigger.altKey || trigger.metaKey || trigger.ctrlKey));
  const open = tabOfKey(state, anchor, key);
  if (open) {
    if (background) {
      openWorkspaceTab(anchor, "side", ref, key, true);
      return true;
    }
    keepFocusThrough(() => {
      openWorkspaceTab(anchor, "side", ref, key, false);
      const place = placeOf(useWorkspaceTabsStore.getState(), open);
      if (place) focusWorkspacePane(anchor, place.pane.id);
      closeWorkspaceTab(newTab);
    }, { tabId: open });
    return true;
  }
  if (background) {
    openWorkspaceTabAfter(newTab, ref, key);
    return true;
  }
  // The focus was in the New tab's field, which goes with it: it moves to the object's tab (read once laid out).
  const target: { tabId: TabId | null } = { tabId: null };
  // A merged New tab chosen in the pane it is merged into (squeeze.ts): the object shows there in its place.
  const { shown } = useSqueezeStore.getState();
  const host = Object.keys(shown).find((paneId) => shown[paneId] === newTab) ?? null;
  keepFocusThrough(() => {
    target.tabId = replaceWorkspaceNewTab(newTab, ref, key);
    if (host && target.tabId) showMergedTab(host, target.tabId);
  }, target);
  return target.tabId !== null;
}

/**
 * An object whose click opens beside the conversation, already open as a tab in the anchor on screen: that tab gets
 * the ref and comes to the front (its located highlight once), where it is. False where it isn't open.
 */
function frontOpenTab(ref: PaneObjectRef, opts: OpenOptions): boolean {
  const state = useWorkspaceTabsStore.getState();
  if (!state.scope || !state.anchor) return false;
  let key: TabKey | undefined;
  try {
    key = tabKeyOf(ref);
  } catch {
    return false;
  }
  const open = key ? tabOfKey(state, state.anchor, key) : null;
  if (!key || !open) return false;
  openWorkspaceTab(state.anchor, "side", ref, key, isBackgroundOpen(opts));
  return true;
}

/** Whether an open of `ref` is a tab (its module's placeOpen says a tab, or nothing), and the tab's key; else null. */
function tabOpenOf(ref: PaneObjectRef, opts: OpenOptions, placement: TabPlacement | null | undefined = placementOf(ref, opts)): { key: TabKey; placement: TabPlacement | null } | null {
  if (placement === undefined) return null;
  if (placement !== null && placement.at !== "tab") return null;
  let key: TabKey | undefined;
  try {
    key = tabKeyOf(ref);
  } catch {
    return null;
  }
  return key ? { key, placement } : null;
}

/**
 * The tab key of an object dragged in from a message (shellDrag.tsx), where it can be a tab here (routeOpen's rules
 * for an open from a conversation the person asked a tab for, `asTab`: a module, its placeOpen saying a tab or
 * nothing, a key; an image whose click is the Lightbox is a tab when dropped); null where it can't (an App on the web
 * opens in a new browser tab; a kind with no module), so it isn't picked up and the press stays the browser's.
 */
export function draggedObjectTabKey(ref: PaneObjectRef): TabKey | null {
  if (!tabModuleFor(ref.kind)) return null;
  return tabOpenOf(ref, { from: "conversation", asTab: true })?.key ?? null;
}

/** The module's placeOpen answer; undefined when it threw (the legacy opener takes the open). */
function placementOf(ref: PaneObjectRef, opts: OpenOptions): TabPlacement | null | undefined {
  const module = tabModuleFor(ref.kind);
  try {
    return (module?.placeOpen as ((ref: PaneObjectRef, opts: OpenOptions) => TabPlacement | null) | undefined)?.(ref, opts) ?? null;
  } catch (error) {
    if (import.meta.env.DEV) console.error(`routeOpen: placeOpen of "${ref.kind}" threw`, error);
    return undefined;
  }
}

function paneTargetOf(anchor: string, placement: TabPlacement | null, opts: OpenOptions): PaneTarget {
  const el = triggerElementOf(opts);
  if ((placement?.at === "tab" && placement.pane === "side") || opts.from === "panel" || el?.closest(CHANNEL_SIDE_SLOT_SELECTOR)) return "side";
  const entry = useWorkspaceTabsStore.getState().anchors[anchor];
  const inPane = el?.closest(`[${WORKSPACE_PANE_ATTRIBUTE}]`)?.getAttribute(WORKSPACE_PANE_ATTRIBUTE) ?? null;
  if (inPane && entry?.panes.some((pane) => pane.id === inPane)) return { pane: inPane };
  if (entry?.focusedPane && entry.panes.some((pane) => pane.id === entry.focusedPane)) return { pane: entry.focusedPane };
  return "side";
}

/** An open from a shell New tab's page (its address box, its lists). */
function fromShellNewTab(opts: OpenOptions): boolean {
  return opts.from === "newTab" && !!opts.openerTab && useWorkspaceTabsStore.getState().tabs[opts.openerTab]?.kind === "newTab";
}

/** A Raft address (not an Artifact's page) typed into a New tab: a new browser page; the New tab stays with its words. */
function openRaftPageFromNewTab(url: string): true {
  openWebPreviewInNewTab(url);
  return true;
}

/**
 * A Raft address opened as a new browser page whatever the flag: a page's Open in browser, or a click on a link that
 * is not a content link (`webLinkProps`), whose own address is the open (a panel's link, a card's button).
 */
function opensInBrowserPage(opts: OpenOptions): boolean {
  if (opts.from === "page" && opts.pageAction === "openInBrowser") return true;
  const el = triggerElementOf(opts);
  return el?.tagName === "A" && !el.hasAttribute(WEB_LINK_ATTRIBUTE);
}

/** A click or key press with a modifier: today's openers give those their own meaning. */
function isModifiedOpen(opts: OpenOptions): boolean {
  const trigger = opts.trigger;
  if (!trigger) return false;
  return trigger.metaKey || trigger.ctrlKey || trigger.shiftKey || trigger.altKey;
}

/** A press of a button other than the main or the middle one (a right-button auxclick): never an open of the shell's. */
function isOtherButton(opts: OpenOptions): boolean {
  const button = mouseTriggerOf(opts)?.button;
  return button !== undefined && button !== 0 && button !== 1;
}

/** Open without taking the front: the open says so (a web link's decision: `inRaft`), or the trigger is a middle click. */
function isBackgroundOpen(opts: OpenOptions): boolean {
  if (opts.background === true) return true;
  if (opts.inRaft) return opts.inRaft.background;
  return mouseTriggerOf(opts)?.button === 1;
}
