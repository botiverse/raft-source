import { normalizeRailTabOrder } from "./railTabOrder";
import type { RailTabId } from "./railTabOrder";

/**
 * A person's places on one server (task #415): the rail / tab bar list of
 * places they return to, which they pick and order themselves. Chat,
 * Activity, Tasks, Artifacts, Members, Computers, the Apps page and any
 * installed App stand as equals in it (raft-design
 * navigation.md).
 *
 * Chat and Activity (RAIL_KEPT_PLACE_IDS) are on every list: first unless the
 * person moves them, moved like any place, never removed (the desktop rail has
 * no other way to them). A list stored before they could move has neither and
 * reads with both first (withRailKeptPlaces). Search is the phone's own and
 * the web's top bar's; it is never in the list. Stored per server on the
 * member (`server_members.rail_places`), read and written through
 * GET/PATCH /api/servers/:id/sidebar-order (`desktopPlaces`: the whole list;
 * `places`: the same without Chat and Activity, for clients that draw those
 * first themselves; `placesVersion`; and `placeableApps`: the RailPlaceApps a
 * write would accept from the caller).
 *
 * A phone or tablet has a list of its own (`mobilePlaces`,
 * `mobilePlacesVersion`; `server_members.mobile_rail_places`): the
 * RAIL_MOBILE_PLACE_IDS built-ins (Search among them) and
 * Apps, read always complete. Its keys parse with
 * canonicalRailMobilePlaceKey; the desktop list's never hold Search.
 * `mobileBarCount` (stored with that list in `server_members.mobile_rail_places`)
 * says how many of them, from the first, the person put in the phone's
 * bottom bar: their choice, a whole number from RAIL_MOBILE_BAR_MIN to
 * RAIL_PLACES_MAX (a sanity bound, not a display size), or null: never saved
 * (read as RAIL_MOBILE_BAR_DEFAULT). It is written with that list, under its
 * version. The server holds only the choice and encodes no device's bar size:
 * each client clamps it to its own bar when it draws it (Android's App shows
 * up to 5, an iPhone 4; Kirby, design v12 §7, #proj-mobile:#463), and never
 * writes it back because of a read, so a 5 saved on Android stays 5 while an
 * iPhone shows 4 of it. A client tells a change or reset from elsewhere by
 * `mobilePlacesVersion`, never by comparing the count's presence or value. A
 * tablet's rail doesn't read it.
 */
export const RAIL_FIXED_TAB_IDS = ["search"] as const satisfies readonly RailTabId[];

/** The places on every list, in their default order (first): moved, never removed. */
export const RAIL_KEPT_PLACE_IDS = ["chat", "activity"] as const satisfies readonly RailTabId[];

export type RailKeptPlaceId = (typeof RAIL_KEPT_PLACE_IDS)[number];

/** The built-in places, in their default order: the rail tabs that are not fixed, Chat and Activity first. */
export const RAIL_BUILT_IN_PLACE_IDS = [...RAIL_KEPT_PLACE_IDS, "tasks", "artifacts", "members", "computers", "apps"] as const satisfies readonly RailTabId[];

export type RailBuiltInPlaceId = (typeof RAIL_BUILT_IN_PLACE_IDS)[number];

/**
 * Places that were, kept so an older bundle that sends its whole list back
 * still saves: a write drops them rather than refusing it. `code`: Raft Code,
 * listed by 1.40.0 servers, removed 2026-11-26. `assistant`: the personal
 * assistant (RFC 075), removed (#proj-assistant:#41).
 */
export const RETIRED_RAIL_PLACE_IDS: ReadonlySet<string> = new Set(["code", "assistant"]);

/**
 * The built-in places of the phone-and-tablet list, in its default order
 * (Home is `chat`). Search is a place here, moved like the others.
 */
export const RAIL_MOBILE_PLACE_IDS = ["chat", "activity", "tasks", "search", "artifacts", "members", "computers", "apps"] as const satisfies readonly RailTabId[];

export type RailMobilePlaceId = (typeof RAIL_MOBILE_PLACE_IDS)[number];

/** An installed App's place: `app:<clientId>`, the App's id (oauth_clients.id, the `clientId` of the integrations routes). */
export const RAIL_APP_PLACE_PREFIX = "app:";

export type RailAppPlaceKey = `app:${string}`;
export type RailPlaceKey = RailBuiltInPlaceId | RailAppPlaceKey;
/** A key of the phone-and-tablet list. */
export type RailMobilePlaceKey = RailMobilePlaceId | RailAppPlaceKey;

/** What a never-saved `mobileBarCount` (null) reads as. A default, not a limit: each client caps the bar it draws itself. */
export const RAIL_MOBILE_BAR_DEFAULT = 4;

/** Fewest places in the phone's bottom bar: it always keeps one. */
export const RAIL_MOBILE_BAR_MIN = 1;

/** Most keys one list may hold; also the sanity bound on `mobileBarCount`. */
export const RAIL_PLACES_MAX = 50;

const BUILT_IN_SET: ReadonlySet<string> = new Set(RAIL_BUILT_IN_PLACE_IDS);
const KEPT_SET: ReadonlySet<string> = new Set(RAIL_KEPT_PLACE_IDS);
const MOBILE_SET: ReadonlySet<string> = new Set(RAIL_MOBILE_PLACE_IDS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRailBuiltInPlaceId(value: unknown): value is RailBuiltInPlaceId {
  return typeof value === "string" && BUILT_IN_SET.has(value);
}

export function isRailMobilePlaceId(value: unknown): value is RailMobilePlaceId {
  return typeof value === "string" && MOBILE_SET.has(value);
}

/** Whether `value` is Chat or Activity: a place on every list, which a write can't remove. */
export function isRailKeptPlaceId(value: unknown): value is RailKeptPlaceId {
  return typeof value === "string" && KEPT_SET.has(value);
}

/** The App's id in an `app:<clientId>` key, lowercased, or null when `key` is not one. */
export function railAppPlaceClientId(key: string): string | null {
  if (!key.startsWith(RAIL_APP_PLACE_PREFIX)) return null;
  const id = key.slice(RAIL_APP_PLACE_PREFIX.length);
  return UUID.test(id) ? id.toLowerCase() : null;
}

/** A known key in its canonical form (an App's id lowercased), or null for anything else (search included). */
export function canonicalRailPlaceKey(value: unknown): RailPlaceKey | null {
  if (typeof value !== "string") return null;
  if (isRailBuiltInPlaceId(value)) return value;
  const clientId = railAppPlaceClientId(value);
  return clientId ? `${RAIL_APP_PLACE_PREFIX}${clientId}` : null;
}

/** A known key of the phone-and-tablet list in its canonical form (search included), or null. */
export function canonicalRailMobilePlaceKey(value: unknown): RailMobilePlaceKey | null {
  if (typeof value !== "string") return null;
  if (isRailMobilePlaceId(value)) return value;
  const clientId = railAppPlaceClientId(value);
  return clientId ? `${RAIL_APP_PLACE_PREFIX}${clientId}` : null;
}

/**
 * The places of a person who never saved any on this server: Chat and
 * Activity, then their account's rail order (`users.rail_tab_order`, one
 * order for every server) of the other built-in places. Every built-in place,
 * so nobody loses a tab they had.
 */
export function railPlacesFromAccountOrder(accountOrder: unknown): RailBuiltInPlaceId[] {
  return [...RAIL_KEPT_PLACE_IDS, ...normalizeRailTabOrder(accountOrder).filter((id): id is RailBuiltInPlaceId => isRailBuiltInPlaceId(id) && !isRailKeptPlaceId(id))];
}

/** `keys` with Chat or Activity, where it has neither or one, put first (in their default order): a stored list from before they could move. */
export function withRailKeptPlaces<K extends string>(keys: readonly K[]): Array<K | RailKeptPlaceId> {
  const missing = RAIL_KEPT_PLACE_IDS.filter((id) => !(keys as readonly string[]).includes(id));
  return [...missing, ...keys];
}

/** A place as the server returns it: a built-in one by its key, an App with what a client needs to draw and open it. */
export type RailPlace =
  | { kind: "built_in"; key: RailBuiltInPlaceId }
  | { kind: "app"; key: RailAppPlaceKey; app: RailPlaceApp };

/** A place of the phone-and-tablet list: the same shape, its built-in keys RailMobilePlaceId (Search among them). */
export type RailMobilePlace =
  | { kind: "built_in"; key: RailMobilePlaceId }
  | { kind: "app"; key: RailAppPlaceKey; app: RailPlaceApp };

export interface RailPlaceApp {
  /** oauth_clients.id. */
  clientId: string;
  name: string;
  /** The App's logo, or null when it has none. */
  iconUrl: string | null;
  /**
   * The App's monochrome icon (#proj-apps:#152), or null when it has none: a
   * 96x96 WebP, white plus the shape's alpha (8px clear a side), for a client
   * to tint with the theme's colour. Absent from older servers: read a missing
   * one as null.
   */
  monochromeIconUrl: string | null;
  /** Where the place opens: the App's homepage (https, or http on loopback). */
  homepageUrl: string;
}
