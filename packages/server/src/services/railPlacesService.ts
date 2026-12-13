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
 *   the person can open from the rail: usableAppOrigins (enabled, actively
 *   installed here, the viewer a member, no account-mode App for a guest),
 *   with a web entry (its homepage, on an origin the App proved and no other
 *   App here proved too: serverAppOrigins), and the viewer not a guest. A
 *   homepage alone is only an intro link. Otherwise it is left out of what is
 *   read, not deleted: it comes back, in its place, when the App does.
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
 *   for a guest. When it may have changed for a server (an App installed,
 *   paused or resumed, removed or deleted, its homepage, name or icon
 *   changed, a server-local App created) the server's room gets
 *   `rail_places:apps_changed` (`{ serverId }` only, no App named;
 *   listChangedRealtime.ts, held to it by listChangedWriters.contract.test.ts),
 *   and a client reads the sidebar order again. The places lists themselves
 *   are not pushed for it: each member's read filters them.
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
 *   (mobileRailPlacesToStore: the same installation-record and non-guest
 *   rule as withKeptRailPlaces). A guest has no Apps on it.
 * - `mobileBarCount` (#proj-mobile:#455, #456, #463): how many of the list,
 *   from the first, the person put in the phone's bottom bar (the rest are
 *   under the server tab): their choice, a whole number from
 *   RAIL_MOBILE_BAR_MIN to RAIL_PLACES_MAX, or null: never saved here (read
 *   as RAIL_MOBILE_BAR_DEFAULT, 4). The server holds only that choice, kept
 *   and returned as stored: it encodes no device's bar size (RAIL_PLACES_MAX
 *   is a sanity bound only). Each client clamps it to its own bar when it
 *   draws it (Android's App up to 5, an iPhone 4) and never writes it back
 *   because of a read; a change or reset from elsewhere shows as a new
 *   `mobilePlacesVersion`, not as a different value or a missing one. Until
 *   #463 the server refused anything over 4, a device's display size, so a
 *   one-slot UI change needed a server release, and an older client that
 *   read a count it didn't know as null snapped the bar back. Stored with the list,
 *   in the same value of server_members.mobile_rail_places, under its
 *   version: a write that leaves a count stores `{ places, barCount }`
 *   (StoredMobileRailPlaces; `places` null: the list never saved or reset);
 *   one with no count stores the plain key array (or null) as before, so no
 *   row changes shape until a phone sets a count, and a server version from
 *   before it (a rolling deploy, a rollback), which reads anything but an
 *   array as never saved, keeps reading everyone else's list (Tenny). The
 *   read takes either shape (an array: barCount null). One value because together they are one thing, the
 *   phone's bar layout, and a write changes them under one version; and no
 *   column of its own, since server_members is published to RisingWave and
 *   a new column waited on the RW081 window (Tenny, #proj-mobile:#456).
 *   RisingWave reads nothing of the places, so the value's shape is ours. A
 *   PATCH may carry it with or without `mobilePlaces`, always with
 *   `mobilePlacesVersion`; stale, the same 409, whose body carries it too, as
 *   do the read and `mobile_places:updated`. Refused (rail_places_invalid):
 *   anything but such a whole number or null; null resets it. A reset of the
 *   list (`mobilePlaces: null`) resets it too, unless the same request sets
 *   it. A tablet's rail doesn't read it.
 *
 * Retiring a built-in place (either list): a retired id must be accepted and
 * dropped on write, never refused, so an older client's reorder that still
 * sends it doesn't fail; only misspelt or garbage keys are refused. A stored
 * retired id is already dropped at read (it is not a known key any more). The
 * desktop list retired `code` and `assistant` (RETIRED_RAIL_PLACE_IDS); the
 * phone list has retired none, so either there is refused as unknown.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  RAIL_KEPT_PLACE_IDS,
  RAIL_MOBILE_BAR_MIN,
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
import { usableAppOrigins } from "./installedAppOrigins";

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
  /** How many of mobilePlaces, from the first, the person put in the phone's bottom bar, as stored (each phone shows at most its own bar's size); null: never saved (read as 4). */
  mobileBarCount: number | null;
}

/**
 * The Apps that may stand in the viewer's places here, by id: the one rule for
 * what a read shows, what a write accepts and `placeableApps`. None for a guest.
 */
export async function railPlaceApps(serverId: string, userId: string): Promise<Map<string, RailPlaceApp>> {
  const apps = new Map<string, RailPlaceApp>();
  const usable = await usableAppOrigins(serverId, userId);
  if (usable.viewerRole === "guest") return apps;
  for (const app of usable.apps) {
    if (!app.webEntry) continue;
    apps.set(app.id, {
      clientId: app.id,
      name: app.name,
      iconUrl: app.logoUrl,
      monochromeIconUrl: app.monochromeIconUrl,
      homepageUrl: app.webEntry,
    });
  }
  return apps;
}

/** The stored list's known keys, canonical, once each; null when nothing is saved here. */
function storedRailPlaceKeys(raw: unknown): RailPlaceKey[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.map(canonicalRailPlaceKey).filter((key): key is RailPlaceKey => key !== null))];
}

/**
 * What server_members.mobile_rail_places holds since #proj-mobile:#456: the
 * list (null: never saved, or reset) and the phone's bar count with it.
 */
export interface StoredMobileRailPlaces {
  places: RailMobilePlaceKey[] | null;
  barCount: number | null;
}

/**
 * The stored phone-and-tablet value, read: `{ places, barCount }`, or a plain
 * key array (a row written before the count; barCount null). Known keys only,
 * canonical, once each; places null when nothing is saved here.
 */
function storedMobileRailPlaces(raw: unknown): StoredMobileRailPlaces {
  const keysOf = (value: unknown) => (Array.isArray(value)
    ? [...new Set(value.map(canonicalRailMobilePlaceKey).filter((key): key is RailMobilePlaceKey => key !== null))]
    : null);
  if (Array.isArray(raw)) return { places: keysOf(raw), barCount: null };
  if (!raw || typeof raw !== "object") return { places: null, barCount: null };
  const record = raw as Record<string, unknown>;
  return { places: keysOf(record.places), barCount: isMobileBarCount(record.barCount) ? record.barCount : null };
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
  const mobile = storedMobileRailPlaces(row.mobileRailPlaces);
  return {
    desktopPlaces,
    places: desktopPlaces.filter((place) => !isRailKeptPlaceId(place.key)),
    placesVersion: Number(row.railPlacesVersion) || 0,
    placeableApps,
    mobilePlaces: mobileRailPlaces(mobile.places, apps, placeableApps),
    mobilePlacesVersion: Number(row.mobileRailPlacesVersion) || 0,
    mobileBarCount: mobile.barCount,
  };
}

/** A bar count the server keeps: a whole number from RAIL_MOBILE_BAR_MIN to RAIL_PLACES_MAX (a sanity bound, not any device's bar size). */
function isMobileBarCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= RAIL_MOBILE_BAR_MIN && (value as number) <= RAIL_PLACES_MAX;
}

/** A PATCH's `mobileBarCount`: a whole number from RAIL_MOBILE_BAR_MIN to RAIL_PLACES_MAX, or null to reset it. */
export function parseMobileBarCountInput(raw: unknown): { ok: true; count: number | null } | { ok: false; refusal: RailPlacesInputRefusal } {
  if (raw === null) return { ok: true, count: null };
  if (isMobileBarCount(raw)) return { ok: true, count: raw };
  return {
    ok: false,
    refusal: { code: "rail_places_invalid", error: `mobileBarCount must be a whole number from ${RAIL_MOBILE_BAR_MIN} to ${RAIL_PLACES_MAX}, or null` },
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

/** A write of the phone-and-tablet list and/or the phone's bar count; undefined leaves each as it is stored. */
export interface MobileRailPlacesWrite {
  /** The keys (null = back to the default); undefined: the list as stored. */
  keys?: RailMobilePlaceKey[] | null;
  /** The bar count (null = never saved); undefined: as stored, except that a reset of the list (keys null) resets it too. */
  barCount?: number | null;
}

/**
 * The value to store for `write` at `expectedVersion` (StoredMobileRailPlaces):
 * the keys as sent (a partial list stays partial) with the member's stored App
 * keys hidden at read merged back where they are stored (mergeKeptRailPlaces),
 * under withKeptRailPlaces' rule (an installation record on this server, not a
 * guest), or the stored list when the write carries none; the count as sent,
 * else as stored (a reset of the list resets it). No place is forced in.
 * `apps` (railPlaceApps) is read only for a list sent. "stale" when what is
 * stored is not at `expectedVersion`; the write still carries the version
 * condition, which catches a change after this read.
 */
export async function mobileRailPlacesToStore(
  serverId: string,
  userId: string,
  write: MobileRailPlacesWrite,
  apps: () => Promise<ReadonlyMap<string, RailPlaceApp>>,
  expectedVersion: number,
): Promise<StoredMobileRailPlaces | "stale"> {
  const [member] = await getDb().select({ mobileRailPlaces: serverMembers.mobileRailPlaces, version: serverMembers.mobileRailPlacesVersion, role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
  const saved = storedMobileRailPlaces(member?.mobileRailPlaces);
  if (member && member.version !== expectedVersion) return "stale";
  let places = saved.places;
  if (write.keys === null) places = null;
  else if (write.keys !== undefined) {
    places = member && saved.places
      ? mergeKeptRailPlaces(write.keys, saved.places, await keptHiddenApps(serverId, member.role, saved.places, write.keys, await apps()))
      : write.keys;
  }
  const barCount = write.barCount !== undefined ? write.barCount : write.keys === null ? null : saved.barCount;
  return { places, barCount };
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

/** A phone-and-tablet write as updateMemberSidebarOrder takes it: the value to store (mobileRailPlacesToStore), at its version. */
export interface MobileRailPlacesUpdate {
  stored: StoredMobileRailPlaces;
  expectedVersion: number;
}

/**
 * The columns updateMemberSidebarOrder sets for a phone-and-tablet write; the version bump is in SQL. With no count
 * the list is stored as it always was (the key array, or null), so a server from before the count still reads it;
 * `{ places, barCount }` only once a count is set.
 */
export function mobileRailPlacesUpdateColumns(stored: StoredMobileRailPlaces): Pick<typeof serverMembers.$inferInsert, "mobileRailPlaces" | "mobileRailPlacesVersion"> {
  return {
    mobileRailPlaces: stored.barCount === null ? stored.places : { places: stored.places, barCount: stored.barCount },
    mobileRailPlacesVersion: sql`${serverMembers.mobileRailPlacesVersion} + 1` as unknown as number,
  };
}
