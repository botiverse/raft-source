import type { TabId } from "../tabId";

/**
 * Each tab's own two elements, made once for the tab's life: its tool row and
 * its body. The tab's host (TabHost.tsx) portals the module's ToolRow and
 * Content into them; the tab's pane (ShellPane.tsx) lays them into its
 * tool-row slot and its body. A portal's target never changes for the tab, so
 * neither switching tabs nor switching channels mounts its React tree again
 * (Provider, ToolRow and Content keep their state).
 *
 * Their DOM does move, though: switching channels unmounts the pane and its
 * tabs' elements wait detached until the channel is shown again. An iframe
 * inside a detached element is unloaded by the browser. A `fixed` module's
 * iframe isn't in them: only its FrameSlot is, and the frame lives in
 * FrameHostLayer, so it stays loaded (counted there as hidden, under
 * FrameHost's limit). An inline frame does reload when its channel comes back:
 * today the Artifact module's (it renders its frame in the body under
 * DisableFrameHost, until a follow-up moves it into FrameHost).
 *
 * A detached element also loses its scroll offsets, and so does everything in
 * it: the browser keeps them across `hidden` but not out of the document. A
 * pane's slot is replaced whenever its PaneGrid lays out anew (split down, a
 * pane closing, maximize, restore: raft-ui PaneGrid mounts its cells' content
 * again, by design), so the pane keeps its tabs' offsets as its slot goes
 * (`keepScrollOffsets`) and `layPaneTabs` puts them back once the tab shows
 * again, before paint (#proj-workspace:#479).
 */
export interface TabElements {
  toolRow: HTMLDivElement;
  body: HTMLDivElement;
}

const elements = new Map<TabId, TabElements>();

export const tabElementId = (tabId: TabId) => `workspace-tab-${tabId}`;
export const tabPanelId = (tabId: TabId) => `workspace-tab-panel-${tabId}`;

/** The tab's elements, made on first ask. */
export function tabElementsOf(tabId: TabId): TabElements {
  let found = elements.get(tabId);
  if (!found) {
    const toolRow = document.createElement("div");
    toolRow.dataset.workspaceTabToolRow = tabId;
    const body = document.createElement("div");
    body.dataset.workspaceTabBody = tabId;
    body.className = "absolute inset-0 flex min-h-0 min-w-0 flex-col";
    body.id = tabPanelId(tabId);
    body.setAttribute("role", "tabpanel");
    body.setAttribute("aria-labelledby", tabElementId(tabId));
    body.hidden = true;
    found = { toolRow, body };
    elements.set(tabId, found);
  }
  return found;
}

/** The tab is gone: its elements leave the document and are forgotten. */
export function forgetTabElements(tabId: TabId): void {
  const found = elements.get(tabId);
  if (!found) return;
  found.toolRow.remove();
  found.body.remove();
  elements.delete(tabId);
}

/**
 * One scrolled element of a tab's body (the body itself included) and where it was scrolled to; `end`: it was at its
 * vertical end (a timeline following its newest message), so it goes back to its end, wherever that is by then.
 */
interface ScrollMark {
  element: Element;
  top: number;
  left: number;
  end: boolean;
}

/** Is `element` scrolled to its vertical end (to the pixel; one that doesn't overflow isn't)? */
function atEnd(element: Element): boolean {
  return element.scrollHeight > element.clientHeight && element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
}

/**
 * Each tab body's offsets as they were when it last stopped showing (hidden
 * behind another tab, moved, its slot gone), until it shows again.
 */
const keptScroll = new WeakMap<HTMLElement, readonly ScrollMark[]>();

/**
 * Is `element` laid out: in the document, with no `display: none` on it or
 * above it (a background tab, a hidden column, a cell hidden by a maximized
 * pane)? Only then are its offsets real, to read or to set.
 */
function isLaidOut(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (typeof element.checkVisibility === "function") return element.checkVisibility();
  const view = element.ownerDocument.defaultView;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || view?.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

/**
 * A tab's body is about to stop showing: keep the offsets of every scrolled
 * element in it. Only a shown body has offsets to read; one already out of
 * sight keeps what was kept when it went. One that came into sight with no
 * layPaneTabs to put its kept offsets back (a hidden column shown again) gets
 * them back first, so what is read is what it had.
 */
function keepBodyScroll(body: HTMLElement): void {
  if (!isLaidOut(body)) return;
  putBackScrollOffsets(body, false);
  const marks: ScrollMark[] = [];
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_ELEMENT);
  for (let node: Node | null = body; node; node = walker.nextNode()) {
    const element = node as Element;
    if (element.scrollTop !== 0 || element.scrollLeft !== 0) marks.push({ element, top: element.scrollTop, left: element.scrollLeft, end: atEnd(element) });
  }
  if (marks.length > 0) keptScroll.set(body, marks);
  else keptScroll.delete(body);
}

/**
 * A pane's body slot is about to leave the document (ShellPane's layout
 * effect cleanup as the pane unmounts, which React runs before it removes the
 * slot): keep the offsets of the tabs' bodies it shows.
 */
export function keepScrollOffsets(slot: HTMLElement): void {
  for (const child of slot.children) {
    if ((child as HTMLElement).dataset.workspaceTabBody !== undefined) keepBodyScroll(child as HTMLElement);
  }
}

/**
 * The tab's body shows: its kept offsets go back on the elements that lost
 * theirs (out of the document a browser drops them; one hidden but never
 * detached kept its own, and reads non-zero). As layPaneTabs shows it
 * (`showing`), one that was at its end goes to its end as it is now, whatever
 * it reads (rows that came while it was out of sight are below the old
 * offset): written in the same task as the show, so the scroll event the
 * browser then sends already finds it at its end (a timeline that follows its
 * newest message stops following on a scroll away from it that no hand made).
 * Put back as it is about to stop showing (`keepBodyScroll`), it has been in
 * sight a while: one that reads non-zero keeps what it reads. A size still
 * settling (a PaneGrid cell laid out in its own layout effect) can clamp one:
 * those are set again in the next frame, still before paint, unless something
 * moved them meanwhile; one at its end goes to its end again. Out of sight
 * still (a cell hidden by a maximized pane), the offsets wait for the next
 * time it shows.
 */
function putBackScrollOffsets(body: HTMLElement, showing: boolean): void {
  const marks = keptScroll.get(body);
  if (!marks || !isLaidOut(body)) return;
  keptScroll.delete(body);
  const settling: Array<{ mark: ScrollMark; lost: boolean; got: { top: number; left: number } }> = [];
  for (const mark of marks) {
    const { element } = mark;
    if (!body.contains(element)) continue;
    const lost = element.scrollTop === 0 && element.scrollLeft === 0;
    if (!lost && !(mark.end && showing)) continue;
    element.scrollTop = mark.end ? element.scrollHeight : mark.top;
    if (lost) element.scrollLeft = mark.left;
    const got = { top: element.scrollTop, left: element.scrollLeft };
    // At its end, it is checked in the next frame whatever it reads now: a size that settles after this can leave it short of the end.
    if (mark.end || got.top !== mark.top || got.left !== mark.left) settling.push({ mark, lost, got });
  }
  if (settling.length === 0) return;
  body.ownerDocument.defaultView?.requestAnimationFrame(() => {
    for (const { mark, lost, got } of settling) {
      const { element } = mark;
      if (!body.contains(element) || element.scrollTop !== got.top || element.scrollLeft !== got.left) continue;
      if (mark.end) {
        if (!atEnd(element)) element.scrollTop = element.scrollHeight;
      } else {
        element.scrollTop = mark.top;
      }
      if (lost) element.scrollLeft = mark.left;
    }
  });
}

/**
 * Lays a pane's tabs into its slots: every tab's body into `body` and every
 * tab's tool row into `toolRow`, only the front tab's shown (a background
 * tab's row and content stay mounted, hidden). An element already in place
 * isn't moved (a move would drop the focus inside it). A body that stops
 * showing here (hidden, moved, removed) has its scroll offsets kept, and the
 * front tab's go back on whatever lost them (`putBackScrollOffsets`).
 */
export function layPaneTabs(toolRow: HTMLElement, body: HTMLElement, tabIds: readonly TabId[], front: TabId | null): void {
  const own = new Set<string>(tabIds);
  for (const child of [...body.children]) {
    const id = (child as HTMLElement).dataset.workspaceTabBody;
    if (id === undefined || !own.has(id)) {
      if (id !== undefined) keepBodyScroll(child as HTMLElement);
      child.remove();
    }
  }
  for (const child of [...toolRow.children]) {
    const id = (child as HTMLElement).dataset.workspaceTabToolRow;
    if (id === undefined || !own.has(id)) child.remove();
  }
  for (const tabId of tabIds) {
    const each = tabElementsOf(tabId);
    // Moved here: from another pane's slot its offsets are kept before the move; from a slot already gone (a remount)
    // they were kept as it went, and read now they would be the browser's dropped zeros.
    const moved = each.body.parentElement !== body;
    if (moved) {
      keepBodyScroll(each.body);
      body.append(each.body);
    }
    if (each.toolRow.parentElement !== toolRow) toolRow.append(each.toolRow);
    if (tabId !== front && !moved && !each.body.hidden) keepBodyScroll(each.body);
    each.body.hidden = tabId !== front;
    each.toolRow.hidden = tabId !== front;
    if (tabId === front) putBackScrollOffsets(each.body, true);
  }
}
