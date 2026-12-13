import { isPageTabOwner, isRailBrowserOwner } from "@botiverse/raft-shared";


/**
 * Where a built-in browser's page shows now, Raft Desktop (Kirby, #proj-workspace:#478 msg 4459a355): an App's page
 * (its rail-owned browser, railBrowserOwner) is one object, the same whether it shows as the App in the main area or
 * as an App tab under workspace tabs, so it has one view, shown in one place at a time: the place that showed it last
 * and is still mounted. A web page tab's own browser (`page:<tab id>`) only ever shows in its tab.
 *
 * Each place that shows a page says so (showPageViewIn) and takes it back as it goes; the page shows in the last one
 * still there (a stack per browser). With workspace tabs off there are no App tabs: an App's page only ever shows in
 * the main area, as today.
 *
 * Light on purpose (no store, no React): browserViews and the node unit tests load it.
 */
export type PageViewPlace = { at: "main" } | { at: "tab"; tabId: string };

const places = new Map<string, PageViewPlace[]>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** `owner`'s page shows in `place` from now on; returns the take-back, after which the place before shows it again. */
export function showPageViewIn(owner: string, place: PageViewPlace): () => void {
  const claim = { ...place };
  places.set(owner, [...(places.get(owner) ?? []), claim]);
  notify();
  return () => {
    const rest = (places.get(owner) ?? []).filter((each) => each !== claim);
    if (rest.length > 0) places.set(owner, rest);
    else places.delete(owner);
    notify();
  };
}

/** Where `owner`'s page shows now, or null where nothing shows it. */
export function pageViewPlaceOf(owner: string): PageViewPlace | null {
  return places.get(owner)?.at(-1) ?? null;
}

/** The rail-owned browsers (an App's page) that show in a workspace tab now, sorted: what Raft Desktop is told (shellKeys). */
export function appPagesShownInTabs(): string[] {
  const owners: string[] = [];
  for (const [owner, stack] of places) if (isRailBrowserOwner(owner) && stack.at(-1)?.at === "tab") owners.push(owner);
  return owners.sort();
}

/** Calls `listener` whenever a page's place changes; returns the unsubscribe. */
export function subscribePageViewPlace(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether `owner`'s page shows in `place` now. */
export function pageViewShowsIn(owner: string, place: PageViewPlace): boolean {
  const now = pageViewPlaceOf(owner);
  if (!now || now.at !== place.at) return false;
  return now.at === "main" || (place.at === "tab" && now.tabId === place.tabId);
}

/**
 * Which rule a new tab or window a page asks for follows (browserViews' openRequestedPage), by where its page shows,
 * not by its browser alone (AppFather, #proj-workspace:4a79be72):
 * - `railApp`: an App in the main area (or an App's page shown nowhere: today's only place for it): the rail's rules,
 *   a link out of the App in place with its origin head or as another App's page (railAppTabs openRailAppRequest).
 * - `workspaceTab`: an App tab or a web page tab: what it opens is a new workspace tab after it (through openObject),
 *   except an App's own window on its own origin, which loads in the App's one tab.
 * - `conversation`: the browser beside a conversation: its tab strip's rules, as today.
 */
export type PageRequestRule = { rule: "railApp" } | { rule: "workspaceTab"; tabId: string | null } | { rule: "conversation" };

export function pageRequestRule(owner: string): PageRequestRule {
  const place = pageViewPlaceOf(owner);
  if (isRailBrowserOwner(owner)) return place?.at === "tab" ? { rule: "workspaceTab", tabId: place.tabId } : { rule: "railApp" };
  if (isPageTabOwner(owner)) return { rule: "workspaceTab", tabId: place?.at === "tab" ? place.tabId : null };
  return { rule: "conversation" };
}

/** Tests: forget every place. */
export function resetPageViewPlacesForTests(): void {
  places.clear();
  notify();
}
