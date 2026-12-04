import { RAIL_BUILT_IN_PLACE_IDS, isRailKeptPlaceId } from "@botiverse/raft-shared";
import type { RailBuiltInPlaceId, RailPlace, RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";

/**
 * The person's places as a list (task #415), with no React and no store:
 * what a move, a drop, a removal or an addition writes, and how many places
 * the rail has room for.
 */

/** The keys of a list, for a write. */
export function placeKeys(places: readonly RailPlace[]): RailPlaceKey[] {
  return places.map((place) => place.key);
}

/**
 * The list with `key` moved one place up or down among the places the viewer
 * sees (`visible`): it swaps with its visible neighbour, so a place the viewer
 * can't see (a guest's Members) keeps its spot. Null when it can't move.
 */
export function movePlace(keys: readonly RailPlaceKey[], visible: readonly RailPlaceKey[], key: RailPlaceKey, direction: -1 | 1): RailPlaceKey[] | null {
  const at = visible.indexOf(key);
  const neighbour = visible[at + direction];
  if (at < 0 || neighbour === undefined) return null;
  return movePlaceTo(keys, key, neighbour);
}

/** The list with `key` put where `target` is (a drag's drop: after it going down, before it going up). */
export function movePlaceTo(keys: readonly RailPlaceKey[], key: RailPlaceKey, target: RailPlaceKey): RailPlaceKey[] | null {
  const from = keys.indexOf(key);
  const to = keys.indexOf(target);
  if (from < 0 || to < 0 || from === to) return null;
  const next = [...keys];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

/**
 * The list with `key` standing next to `target`, before it or `after` it: a
 * place brought onto the rail from More. A place already on the list (one
 * that didn't fit) is taken from where it was, so it moves rather than shows
 * twice; one that isn't is added. Null when `target` is `key` or isn't on the list.
 */
export function placeNextTo(keys: readonly RailPlaceKey[], key: RailPlaceKey, target: RailPlaceKey, after: boolean): RailPlaceKey[] | null {
  if (key === target) return null;
  const next = keys.filter((k) => k !== key);
  const at = next.indexOf(target);
  if (at < 0) return null;
  next.splice(at + (after ? 1 : 0), 0, key);
  return next;
}

/** The list without `key`; unchanged for Chat and Activity, which stay on every list (isRailKeptPlaceId). */
export function removePlace(keys: readonly RailPlaceKey[], key: RailPlaceKey): RailPlaceKey[] {
  if (isRailKeptPlaceId(key)) return [...keys];
  return keys.filter((k) => k !== key);
}

/** The list with `key` added at its end (an Add to navigation bar); unchanged when it is there. */
export function addPlace(keys: readonly RailPlaceKey[], key: RailPlaceKey): RailPlaceKey[] {
  return keys.includes(key) ? [...keys] : [...keys, key];
}

/** Raft's own places not on the list, in their default order, of those the viewer can see (never Chat or Activity, which always are). */
export function builtInsNotOnList(keys: readonly RailPlaceKey[], canSee: (key: RailBuiltInPlaceId) => boolean): RailBuiltInPlaceId[] {
  return RAIL_BUILT_IN_PLACE_IDS.filter((key) => canSee(key) && !keys.includes(key));
}

/** Installed Apps with a page that aren't on the list (placeableApps), by name as the server sorts them. */
export function appsNotOnList(keys: readonly RailPlaceKey[], apps: readonly RailPlaceApp[]): RailPlaceApp[] {
  return apps.filter((app) => !keys.includes(`app:${app.clientId}`));
}

/**
 * How many rail items fit a nav `available` px tall: items `item` px, `gap`
 * apart. The nav's last child, the frame's decoration (AppRail recipe's
 * `after:`), shrinks to nothing but still takes one gap.
 */
export function railSlots(available: number, item: number, gap: number): number {
  if (!(available > 0) || !(item > 0)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor(available / (item + Math.max(0, gap))));
}

/**
 * How many of `placeCount` places the rail shows when `slots` items fit:
 * after the `fixedCount` fixed items (Search) and `trailingCount` others (a guest's
 * Saved), with More always last. The rest go into More, in order.
 */
export function visiblePlaceCount(placeCount: number, slots: number, fixedCount: number, trailingCount: number): number {
  if (!Number.isFinite(slots)) return placeCount;
  return Math.max(0, Math.min(placeCount, slots - fixedCount - trailingCount - 1));
}
