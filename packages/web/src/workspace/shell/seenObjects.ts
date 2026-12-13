import type { PaneObjectRef } from "../openObject";
import type { TabKey, TabLabel } from "../tabModule";
import type { PublishedTab } from "./tabsStore";

/** Recently seen keeps at most this many objects per person and server (the New tab page shows a few). */
export const WORKSPACE_TABS_MAX_SEEN = 50;

/**
 * An object the person saw in a tab (on screen) or closed, for the New tab page's Recently seen (tabs-and-panes.md,
 * New tab): newest first, one per object, across this person's tabs on this server. What its tab last said is kept
 * as it was, and it follows a rename while its tab is open; one whose tab says it can't open is dropped. Session
 * only, never kept on the device (as the closed tabs aren't). A New tab is never one.
 */
export interface SeenObject {
  key: TabKey;
  ref: PaneObjectRef;
  label: TabLabel;
  /** The main anchor whose tab it was in. */
  anchor: string;
  /** When it was last on screen or closed (ms). */
  at: number;
}

/** A tab as Recently seen keeps it: its object (as kept on this device) and its main anchor. */
export type SeenTab = Pick<SeenObject, "key" | "ref" | "anchor">;

/**
 * `seen` with `tab`'s object first, as of `at`, saying what its tab last said (`published`). Not where its tab never
 * said anything, or says it can't open: then it is dropped (Recently seen never shows a title the person can't see).
 */
export function withSeen(seen: SeenObject[], tab: SeenTab, published: PublishedTab | undefined, at: number): SeenObject[] {
  const rest = seen.filter((each) => each.key !== tab.key);
  if (!published || published.availability === "unavailable" || published.availability === "closed") return rest;
  return [{ ...tab, label: published.label, at }, ...rest].slice(0, WORKSPACE_TABS_MAX_SEEN);
}

/**
 * Recently seen after a tab's module answered: its object first once it comes on screen; what it says followed while
 * it is in the list; dropped once it can't open. A New tab is never in it (the store doesn't ask).
 */
export function seenAfterPublish(seen: SeenObject[], tab: SeenTab, published: PublishedTab, cameOnScreen: boolean, now: number): { seen: SeenObject[] } | null {
  if (cameOnScreen || published.availability === "unavailable") return { seen: withSeen(seen, tab, published, now) };
  const at = seen.findIndex((each) => each.key === tab.key);
  if (at < 0 || seen[at]!.label === published.label) return null;
  return { seen: seen.map((each, index) => (index === at ? { ...each, label: published.label } : each)) };
}
