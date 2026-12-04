/**
 * A person's places on one server (task #415; shared railPlaces.ts): the
 * rail / tab bar list they pick and order, stored on their member row
 * (server_members.rail_places, rail_places_version) and served with the
 * sidebar order (GET/PATCH /api/servers/:id/sidebar-order).
 *
 * - Never saved here (NULL): read as Chat and Activity, then the account's
 *   rail order (users.rail_tab_order) of the other built-in places. Nothing
 *   is written on a read: until the person saves on this server, an older
 *   client's drag of the account order still shows here.
 * - Chat and Activity (RAIL_KEPT_PLACE_IDS) are on every list, moved like any
 *   place, never removed (Kirby, xxchan: the desktop rail has no other way to
 *   them). A list stored before they could move has neither: it reads with
 *   both first (withRailKeptPlaces). A read answers the whole list as
 *   `desktopPlaces` and, unchanged for clients that draw them first
 *   themselves (every client before this one), the list without them as
 *   `places`; the 409 body and the push carry both.
 * - A save that leaves Chat or Activity out (every older client's does) is
 *   not refused: each goes back where it is stored, right after the nearest
 *   place before it there (mergeKeptRailPlaces), first when nothing is, so
 *   an older client's reorder keeps the person's own spot for them.
 * - An App's place (`app:<clientId>`) is returned only while the App is one
 *   the person can open from the rail: usableInstalledApps (enabled, actively
 *   installed here, the viewer a member, no account-mode App for a guest),
 *   with a homepage a tab may open (appTabOrigin), and the viewer not a
 *   guest. Otherwise it is left out of what is read, not deleted: it comes
 *   back, in its place, when the App does.
 * - A save keeps an App hidden for a while (Kirby, PR #16682; one rule,
 *   Tenny): a stored App key hidden at read is merged back into the list the
 *   client sent (withKeptRailPlaces) when an installation record for
 *   that App still exists on this server, in any state, and the person is not
 *   a guest; it is dropped when there is no installation record or the person
 *   is a guest. The client can't see it to keep it, so the person can't
 *   remove one while it is hidden. A reset (`places: null`) drops everything.
 *   A save that names a hidden App is still refused. The merge is against the
 *   list stored at the version the request names, and the write still carries
 *   that version (stale: 409, nothing written). Merged-back keys (these Apps,
 *   Chat and Activity) don't count toward RAIL_PLACES_MAX and never fail the
 *   request: the cap is on what the client sent. The 409 body and the push
 *   carry only the filtered list.
 * - `placeableApps`: every App a write would accept for this viewer now
 *   (railPlaceApps, the one rule), in it or not, for a client's picker. Empty
 *   for a guest. App changes (install, pause, uninstall) push nothing; a
 *   client sees them on its next read of the sidebar order.
 * - A write is the whole list. Unknown keys, search, repeats and Apps that
 *   don't qualify now are refused, not dropped.
 * - A saved list is what the person picked: a built-in place added in a
 *   later release is not put into it; it waits until the person picks it
 *   (only the never-saved, derived list has every built-in place).
 *
 * The phone-and-tablet list (#proj-mobile:#329): a second list per member per
 * server (server_members.mobile_rail_places, mobile_rail_places_version),
 * served beside the desktop one as `mobilePlaces` and `mobilePlacesVersion`.
 * Clients that don't know it see nothing change.
 * - Its own keys (shared RAIL_MOBILE_PLACE_IDS, canonicalRailMobilePlaceKey):
 *   Chat (Home), Activity, Tasks, Search, Artifacts, Members, Computers, the
 *   Apps page, and Apps (`app:<clientId>`). Search is a place here; the
 *   assistant is not. The desktop list's keys are unchanged.
 * - The read is always complete (mobileRailPlaces): the stored known keys in
 *   their order (an App's only while it is in railPlaceApps, the one rule;
 *   left out, not deleted, while hidden), then every mobile built-in it
 *   lacks in the default order, then every App in railPlaceApps it lacks, by
 *   name then clientId. Never saved (NULL): the default order, then the
 *   Apps. Nothing is written on a read, and nothing is copied from the
 *   desktop list. No place is forced first (no Chat/Activity rule here).
 * - A write (`mobilePlaces`: keys or null to reset, with
 *   `mobilePlacesVersion`) is independent of `places`: its own version and
 *   version condition, its own 409 (MOBILE_PLACES_VERSION_CONFLICT, carrying
 *   `mobilePlaces` and `mobilePlacesVersion`) and its own push,
 *   `mobile_places:updated` (`serverId`, `mobilePlaces`,
 *   `mobilePlacesVersion`), sent only when this list was written; one request
 *   may carry either or both. Refused as on desktop: non-strings, unknown
 *   keys, repeats, and Apps not in railPlaceApps now. No RAIL_PLACES_MAX: a
 *   complete list as read (more than 50 places where the server has over 42
 *   usable Apps) must always be writable back (Tenny, Kirby); the checks above
 *   already bound it to the mobile built-ins plus the usable Apps. A partial list is accepted and stored as sent (an
 *   older phone app doesn't know places added later); the read appends what
 *   it lacks. A hidden App stored and not sent is merged back where it was
 *   (withKeptMobileRailPlaces: the same installation-record and non-guest
 *   rule as withKeptRailPlaces). A guest has no Apps on it.
 *
 * Retiring a built-in place (either list): a retired id must be accepted and
 * dropped on write, never refused, so an older client's reorder that still
 * sends it doesn't fail; only misspelt or garbage keys are refused. A stored
 * retired id is already dropped at read (it is not a known key any more). The
 * desktop list retired `code` (RETIRED_RAIL_PLACE_IDS); the phone list has
 * retired none, so `code` there is refused as unknown.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  RAIL_KEPT_PLACE_IDS,
  RAIL_MOBILE_PLACE_IDS,
  RAIL_PLACES_MAX,
  RETIRED_RAIL_PLACE_IDS,
  canonicalRailMobilePlaceKey,
  canonicalRailPlaceKey,
  isRailKeptPlaceId,
  railAppPlaceClientId,
  railPlacesFromAccountOrder,
  withRailKeptPlaces,
} from "@botiverse/raft-shared";
import type { RailMobilePlace, RailMobilePlaceKey, RailPlace, RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import { getDb } from "../db";
import { oauthClientInstalls, serverMembers, users } from "../db/schema";
import { appTabOrigin, usableInstalledApps } from "./installedAppOrigins";

export interface MemberRailPlaces {
  /** The whole list, Chat and Activity where the person put them. */
  desktopPlaces: RailPlace[];
  /** desktopPlaces without Chat and Activity: what clients that draw those two first themselves read. */
  places: RailPlace[];
  placesVersion: number;
  /** The Apps a places write would accept from this viewer now (railPlaceApps), by name. */
  placeableApps: RailPlaceApp[];
  /** The phone-and-tablet list, always complete (mobileRailPlaces). */
  mobilePlaces: RailMobilePlace[];
  mobilePlacesVersion: number;
}

/**
 * The Apps that may stand in the viewer's places here, by id: the one rule for
 * what a read shows, what a write accepts and `placeableApps`. None for a guest.
 */
export async function railPlaceApps(serverId: string, userId: string): Promise<Map<string, RailPlaceApp>> {
  const apps = new Map<string, RailPlaceApp>();
  for (const row of await usableInstalledApps(serverId, userId)) {
    if (row.viewerRole === "guest" || !row.homepageUrl || !appTabOrigin(row.homepageUrl)) continue;
    apps.set(row.id, { clientId: row.id, name: row.name, iconUrl: row.logoUrl ?? null, homepageUrl: row.homepageUrl });
  }
  return apps;
}

/** The stored list's known keys, canonical, once each; null when nothing is saved here. */
function storedRailPlaceKeys(raw: unknown): RailPlaceKey[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.map(canonicalRailPlaceKey).filter((key): key is RailPlaceKey => key !== null))];
}

/** The stored phone-and-tablet list's known keys, canonical, once each; null when nothing is saved here. */
function storedMobileRailPlaceKeys(raw: unknown): RailMobilePlaceKey[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.map(canonicalRailMobilePlaceKey).filter((key): key is RailMobilePlaceKey => key !== null))];
}

/** `apps` by name, then clientId: placeableApps' order, and the order the mobile read appends Apps in. */
function appsByName(apps: ReadonlyMap<string, RailPlaceApp>): RailPlaceApp[] {
  return [...apps.values()].sort((a, b) => a.name.localeCompare(b.name) || a.clientId.localeCompare(b.clientId));
}

/**
 * The phone-and-tablet list as read: `stored`'s keys in their order (Apps only
 * while in `apps`), then the mobile built-ins it lacks in their default order,
 * then the Apps of `apps` it lacks, in `sortedApps` order. `stored` null
 * (never saved): the default order, then the Apps.
 */
export function mobileRailPlaces(stored: readonly RailMobilePlaceKey[] | null, apps: ReadonlyMap<string, RailPlaceApp>, sortedApps: readonly RailPlaceApp[] = appsByName(apps)): RailMobilePlace[] {
  const seen = new Set<string>();
  const places: RailMobilePlace[] = [];
  for (const key of stored ?? []) {
    if (seen.has(key)) continue;
    const clientId = railAppPlaceClientId(key);
    if (clientId === null) {
      seen.add(key);
      places.push({ kind: "built_in", key: key as Exclude<RailMobilePlaceKey, `app:${string}`> });
      continue;
    }
    const app = apps.get(clientId);
    if (!app) continue;
    seen.add(key);
    places.push({ kind: "app", key: key as `app:${string}`, app });
  }
  for (const id of RAIL_MOBILE_PLACE_IDS) {
    if (!seen.has(id)) places.push({ kind: "built_in", key: id });
  }
  for (const app of sortedApps) {
    const key = `app:${app.clientId}` as const;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push({ kind: "app", key, app });
  }
  return places;
}

/** What is stored (or derived), as places: known keys once each, Apps only while they qualify. */
export function hydrateRailPlaces(keys: readonly unknown[], apps: ReadonlyMap<string, RailPlaceApp>): RailPlace[] {
  const seen = new Set<string>();
  const places: RailPlace[] = [];
  for (const raw of keys) {
    const key = canonicalRailPlaceKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const clientId = railAppPlaceClientId(key);
    if (clientId === null) {
      places.push({ kind: "built_in", key: key as Exclude<RailPlaceKey, `app:${string}`> });
      continue;
    }
    const app = apps.get(clientId);
    if (app) places.push({ kind: "app", key: key as `app:${string}`, app });
  }
  return places;
}

/** The member's places on this server, or null when they have no member row. */
export async function loadMemberRailPlaces(serverId: string, userId: string): Promise<MemberRailPlaces | null> {
  const [[row], apps] = await Promise.all([
    getDb().select({
      railPlaces: serverMembers.railPlaces,
      railPlacesVersion: serverMembers.railPlacesVersion,
      mobileRailPlaces: serverMembers.mobileRailPlaces,
      mobileRailPlacesVersion: serverMembers.mobileRailPlacesVersion,
      accountOrder: users.railTabOrder,
    }).from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId))),
    railPlaceApps(serverId, userId),
  ]);
  if (!row) return null;
  const stored = storedRailPlaceKeys(row.railPlaces);
  const desktopPlaces = hydrateRailPlaces(stored ? withRailKeptPlaces(stored) : railPlacesFromAccountOrder(row.accountOrder), apps);
  const placeableApps = appsByName(apps);
  return {
    desktopPlaces,
    places: desktopPlaces.filter((place) => !isRailKeptPlaceId(place.key)),
    placesVersion: Number(row.railPlacesVersion) || 0,
    placeableApps,
    mobilePlaces: mobileRailPlaces(storedMobileRailPlaceKeys(row.mobileRailPlaces), apps, placeableApps),
    mobilePlacesVersion: Number(row.mobileRailPlacesVersion) || 0,
  };
}

export type RailPlacesInputRefusal = { code: "rail_places_invalid" | "rail_place_unknown" | "rail_place_duplicate"; error: string; key?: string };

/**
 * A PATCH's `places`: null (back to the default: Chat, Activity, then the
 * account's order) or an array of at most RAIL_PLACES_MAX known keys (Chat
 * and Activity may be among them; left out, they are kept: withKeptRailPlaces),
 * none twice; a retired place (RETIRED_RAIL_PLACE_IDS) is dropped. App keys come back canonical
 * (id lowercased); whether each App qualifies is the caller's check.
 */
export function parseRailPlacesInput(raw: unknown): { ok: true; keys: RailPlaceKey[] | null } | { ok: false; refusal: RailPlacesInputRefusal } {
  return parsePlaceKeysInput(raw, "places", canonicalRailPlaceKey, { max: RAIL_PLACES_MAX, retired: RETIRED_RAIL_PLACE_IDS });
}

/**
 * A PATCH's `mobilePlaces`: null (back to the default mobile order) or an
 * array of known phone-and-tablet keys (canonicalRailMobilePlaceKey: search
 * included, assistant not), none twice; it may leave places out (the
 * read appends them). No RAIL_PLACES_MAX here (Tenny, Kirby, #415): the read
 * is complete (every mobile built-in and every usable App), so a list read
 * must always be writable back however many Apps the server has. Its length
 * is bounded by the checks themselves: no repeats, known keys only, and every
 * App usable now (the caller's check), so at most the mobile built-ins plus
 * the usable Apps. Same codes as `places`.
 */
export function parseMobileRailPlacesInput(raw: unknown): { ok: true; keys: RailMobilePlaceKey[] | null } | { ok: false; refusal: RailPlacesInputRefusal } {
  return parsePlaceKeysInput(raw, "mobilePlaces", canonicalRailMobilePlaceKey, { max: null, retired: NO_RETIRED_PLACES });
}

const NO_RETIRED_PLACES: ReadonlySet<string> = new Set();

function parsePlaceKeysInput<K extends string>(raw: unknown, field: string, canonical: (value: unknown) => K | null, { max, retired }: { max: number | null; retired: ReadonlySet<string> }): { ok: true; keys: K[] | null } | { ok: false; refusal: RailPlacesInputRefusal } {
  if (raw === null) return { ok: true, keys: null };
  if (!Array.isArray(raw) || (max !== null && raw.length > max) || raw.some((key) => typeof key !== "string")) {
    const error = max === null ? `${field} must be an array of place keys, or null` : `${field} must be an array of at most ${max} place keys, or null`;
    return { ok: false, refusal: { code: "rail_places_invalid", error } };
  }
  const keys: K[] = [];
  const seen = new Set<string>();
  for (const value of raw as string[]) {
    // A retired place from an older bundle's desktop list is left out, not
    // refused. The phone list never had one, so it passes none.
    if (retired.has(value)) continue;
    const key = canonical(value);
    if (!key) return { ok: false, refusal: { code: "rail_place_unknown", error: `${field} has a key that is not a place`, key: value } };
    if (seen.has(key)) return { ok: false, refusal: { code: "rail_place_duplicate", error: `${field} has the same place more than once`, key: value } };
    seen.add(key);
    keys.push(key);
  }
  return { ok: true, keys };
}

/** The first App key in `keys` whose App may not stand in the viewer's places now, or null. */
export function firstUnavailableRailApp<K extends string>(keys: readonly K[], apps: ReadonlyMap<string, RailPlaceApp>): K | null {
  for (const key of keys) {
    const clientId = railAppPlaceClientId(key);
    if (clientId !== null && !apps.has(clientId)) return key;
  }
  return null;
}

/**
 * `next` with the `keep` keys of `stored` put back, each right after the
 * nearest key before it in `stored` that is in the result (a kept key before
 * it included, so kept keys keep their order), or first when there is none.
 * A key already in `next` is not added again.
 */
export function mergeKeptRailPlaces<K extends string>(next: readonly K[], stored: readonly K[], keep: ReadonlySet<K>): K[] {
  const result = [...next];
  const present = new Set<K>(next);
  for (const [index, key] of stored.entries()) {
    if (!keep.has(key) || present.has(key)) continue;
    let at = 0;
    for (let before = index - 1; before >= 0; before -= 1) {
      const found = result.indexOf(stored[before]!);
      if (found >= 0) { at = found + 1; break; }
    }
    result.splice(at, 0, key);
    present.add(key);
  }
  return result;
}

/**
 * The places to store for a save of `keys` at `expectedVersion`, with what
 * the client couldn't or didn't send merged back where it is stored
 * (mergeKeptRailPlaces): Chat and Activity when the save leaves them out (an
 * older client's; from a list stored before they could move, or never saved,
 * they go first), and the member's stored App keys hidden at read (not in
 * `apps`, railPlaceApps) where an installation record for the App still
 * exists on this server and the member is not a guest. "stale" when what is
 * stored is not at `expectedVersion` (the caller answers 409); the write must
 * still carry the version condition, which catches a change after this read.
 */
export async function withKeptRailPlaces(
  serverId: string,
  userId: string,
  keys: RailPlaceKey[],
  apps: ReadonlyMap<string, RailPlaceApp>,
  expectedVersion: number,
): Promise<RailPlaceKey[] | "stale"> {
  const db = getDb();
  const [member] = await db.select({ railPlaces: serverMembers.railPlaces, version: serverMembers.railPlacesVersion, role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
  if (!member) return keys;
  if (member.version !== expectedVersion) return "stale";
  const saved = storedRailPlaceKeys(member.railPlaces);
  const stored: RailPlaceKey[] = saved ? withRailKeptPlaces(saved) : [...RAIL_KEPT_PLACE_IDS];
  const keep = new Set<RailPlaceKey>([...RAIL_KEPT_PLACE_IDS, ...await keptHiddenApps(serverId, member.role, saved, keys, apps)]);
  return mergeKeptRailPlaces(keys, stored, keep);
}

/**
 * The phone-and-tablet list to store for a save of `keys` at
 * `expectedVersion`: `keys` as sent (a partial list stays partial) with the
 * member's stored App keys hidden at read merged back where they are stored
 * (mergeKeptRailPlaces), under withKeptRailPlaces' rule (an installation
 * record on this server, not a guest). No place is forced in. "stale" when
 * what is stored is not at `expectedVersion`; the write still carries the
 * version condition.
 */
export async function withKeptMobileRailPlaces(
  serverId: string,
  userId: string,
  keys: RailMobilePlaceKey[],
  apps: ReadonlyMap<string, RailPlaceApp>,
  expectedVersion: number,
): Promise<RailMobilePlaceKey[] | "stale"> {
  const [member] = await getDb().select({ mobileRailPlaces: serverMembers.mobileRailPlaces, version: serverMembers.mobileRailPlacesVersion, role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
  if (!member) return keys;
  if (member.version !== expectedVersion) return "stale";
  const saved = storedMobileRailPlaceKeys(member.mobileRailPlaces);
  if (!saved) return keys;
  return mergeKeptRailPlaces(keys, saved, await keptHiddenApps(serverId, member.role, saved, keys, apps));
}

/**
 * The App keys of `saved` a save of `keys` keeps: hidden at read (not in
 * `apps`), not sent, with an installation record for the App on this server
 * in any state, the member not a guest. The one rule for both lists.
 */
async function keptHiddenApps<K extends string>(serverId: string, role: string, saved: readonly K[] | null, keys: readonly K[], apps: ReadonlyMap<string, RailPlaceApp>): Promise<Set<K>> {
  const kept = new Set<K>();
  const hidden = new Map<string, K>();
  if (role !== "guest" && saved) {
    for (const key of saved) {
      const clientId = railAppPlaceClientId(key);
      if (clientId !== null && !apps.has(clientId) && !keys.includes(key)) hidden.set(clientId, key);
    }
  }
  if (hidden.size === 0) return kept;
  const installed = await getDb().select({ clientId: oauthClientInstalls.clientId }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.serverId, serverId), inArray(oauthClientInstalls.clientId, [...hidden.keys()])));
  for (const row of installed) {
    const key = hidden.get(row.clientId);
    if (key) kept.add(key);
  }
  return kept;
}

/** The columns updateMemberSidebarOrder sets for a places write; the version bump is in SQL. */
export function railPlacesUpdateColumns(keys: RailPlaceKey[] | null): Pick<typeof serverMembers.$inferInsert, "railPlaces" | "railPlacesVersion"> {
  return {
    railPlaces: keys,
    railPlacesVersion: sql`${serverMembers.railPlacesVersion} + 1` as unknown as number,
  };
}

/** The columns updateMemberSidebarOrder sets for a phone-and-tablet list write; the version bump is in SQL. */
export function mobileRailPlacesUpdateColumns(keys: RailMobilePlaceKey[] | null): Pick<typeof serverMembers.$inferInsert, "mobileRailPlaces" | "mobileRailPlacesVersion"> {
  return {
    mobileRailPlaces: keys,
    mobileRailPlacesVersion: sql`${serverMembers.mobileRailPlacesVersion} + 1` as unknown as number,
  };
}
