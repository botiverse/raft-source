import { create } from "zustand";
import { canonicalRailMobilePlaceKey, canonicalRailPlaceKey, isRailBuiltInPlaceId, railAppPlaceClientId, withRailKeptPlaces } from "@botiverse/raft-shared";
import type { RailPlace, RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import api from "../api/client";

/**
 * The person's places on the current server (task #415; shared railPlaces.ts):
 * the rail's list, Chat and Activity in it where the person put them, one
 * list per person per server, read and written with the sidebar order
 * (GET/PATCH /servers/:id/sidebar-order: `desktopPlaces`, `placesVersion`,
 * `placeableApps`; an answer without `desktopPlaces` is read from `places`
 * with Chat and Activity first).
 *
 * - Read: every GET of the sidebar order hands its answer here
 *   (serverStore.loadSidebarOrder, applyRailPlacesResponse). Nothing here
 *   until it does, or when the server is an older one with no `places`: the
 *   rail then shows the account's rail order (useRailPlaces).
 * - Write: the whole list at the version it was read at
 *   (saveRailPlaces). Shown at once; a refused write puts back what was there,
 *   and a 409 shows the list the server has now (it carries it).
 * - Live: `rail_places:updated` (the person's own other clients) and
 *   `permission-updates:changed` (an App installed or removed here,
 *   reloadRailPlaces), and a reconnect, which asks that list again.
 * - `unavailableApp`: an App place that turned out not to be usable when it
 *   was opened; the main area shows its empty state (RailPlaceUnavailable)
 *   until the person goes anywhere.
 * - `mobile`: the phone-and-tablet list of the same answer (`mobilePlaces`,
 *   `mobilePlacesVersion`, `mobileBarCount`), kept only for the Apps page
 *   inside the mobile App (features/apps/useAppNavigationBar.ts), which
 *   writes it (saveMobilePlaces); the desktop rail never reads it. A
 *   reconnect or `rail_places:apps_changed` reads it again with the rest.
 */
export interface RailPlacesSnapshot {
  serverId: string;
  places: RailPlace[];
  /** The version the server last confirmed (a write names it). */
  placesVersion: number;
  placeableApps: RailPlaceApp[];
  /** When the server's answer was taken (Date.now()); a place about to open checks it is recent (ensureFreshRailPlaces). */
  loadedAt: number;
  /** The phone-and-tablet list of the same answer; null from a server that has none. */
  mobile: MobilePlacesSnapshot | null;
}

/** The phone-and-tablet list as the server last confirmed it (shared railPlaces.ts). */
export interface MobilePlacesSnapshot {
  /** Its keys, in order: the first `barCount` are in the phone's bottom bar. */
  keys: string[];
  version: number;
  /** null: never saved (the phone shows 4). */
  barCount: number | null;
}

export interface UnavailableRailApp {
  serverId: string;
  clientId: string;
  name: string;
}

interface RailPlacesState {
  snapshot: RailPlacesSnapshot | null;
  unavailableApp: UnavailableRailApp | null;
}

export const useRailPlacesStore = create<RailPlacesState>(() => ({ snapshot: null, unavailableApp: null }));

function parseApp(value: unknown): RailPlaceApp | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.clientId !== "string" || typeof record.name !== "string" || typeof record.homepageUrl !== "string") return null;
  return {
    clientId: record.clientId.toLowerCase(),
    name: record.name,
    iconUrl: typeof record.iconUrl === "string" && record.iconUrl ? record.iconUrl : null,
    // Not drawn yet (#proj-apps:#152 step b); null from an older server.
    monochromeIconUrl: typeof record.monochromeIconUrl === "string" && record.monochromeIconUrl ? record.monochromeIconUrl : null,
    homepageUrl: record.homepageUrl,
  };
}

/** The whole list of an answer, a 409 or a push: `desktopPlaces`, else (an older server) `places`; Chat and Activity first when it has neither. */
function parseListOf(record: Record<string, unknown>): RailPlace[] {
  const places = parsePlaces(Array.isArray(record.desktopPlaces) ? record.desktopPlaces : record.places);
  const known = new Map(places.map((place) => [place.key, place]));
  return withRailKeptPlaces(places.map((place) => place.key)).flatMap((key): RailPlace[] => {
    const place = known.get(key);
    if (place) return [place];
    return isRailBuiltInPlaceId(key) ? [{ kind: "built_in", key }] : [];
  });
}

function parsePlaces(value: unknown): RailPlace[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const places: RailPlace[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const key = canonicalRailPlaceKey(record.key);
    if (!key || seen.has(key)) continue;
    if (record.kind === "built_in" && isRailBuiltInPlaceId(key)) {
      seen.add(key);
      places.push({ kind: "built_in", key });
      continue;
    }
    const app = record.kind === "app" ? parseApp(record.app) : null;
    if (app && railAppPlaceClientId(key) === app.clientId) {
      seen.add(key);
      places.push({ kind: "app", key: key as RailPlace["key"] & `app:${string}`, app });
    }
  }
  return places;
}

/** `mobilePlaces`, `mobilePlacesVersion` and `mobileBarCount` of an answer, a 409 or a push; null without them. */
export function parseMobilePlaces(data: unknown): MobilePlacesSnapshot | null {
  const record = data && typeof data === "object" ? data as Record<string, unknown> : null;
  if (!record || !Array.isArray(record.mobilePlaces) || typeof record.mobilePlacesVersion !== "number") return null;
  const keys: string[] = [];
  for (const item of record.mobilePlaces) {
    const key = item && typeof item === "object" ? canonicalRailMobilePlaceKey((item as Record<string, unknown>).key) : null;
    if (key && !keys.includes(key)) keys.push(key);
  }
  // The count as the server holds it, the person's choice, whatever its value: never null for a number this bundle
  // doesn't expect (that snapped bars back). Where the bar is drawn or edited it is read against this device's own
  // bar (features/apps/phoneNavigationBar.ts); a change elsewhere shows as a newer version, not as a different value.
  const count = record.mobileBarCount;
  const barCount = typeof count === "number" ? count : null;
  return { keys, version: record.mobilePlacesVersion, barCount };
}

/** `places`, `placesVersion` and `placeableApps` of a sidebar-order answer (and `mobile`); null for an answer without places (an older server). */
export function parseRailPlacesResponse(data: unknown): Omit<RailPlacesSnapshot, "serverId" | "loadedAt"> | null {
  const record = data && typeof data === "object" ? data as Record<string, unknown> : null;
  if (!record || !Array.isArray(record.places) || typeof record.placesVersion !== "number") return null;
  return {
    places: parseListOf(record),
    placesVersion: record.placesVersion,
    placeableApps: Array.isArray(record.placeableApps)
      ? record.placeableApps.map(parseApp).filter((app): app is RailPlaceApp => app !== null)
      : [],
    mobile: parseMobilePlaces(record),
  };
}

/** A sidebar-order answer (GET, PATCH) for `serverId`: its places become the rail's. An answer without places changes nothing. */
export function applyRailPlacesResponse(serverId: string, data: unknown): void {
  const parsed = parseRailPlacesResponse(data);
  if (!parsed) return;
  const current = useRailPlacesStore.getState().snapshot;
  // A read that left before a newer write landed is older than what is shown.
  if (current?.serverId === serverId && parsed.placesVersion < current.placesVersion) return;
  // The same for the phone list, which has its own version.
  const shownMobile = current?.serverId === serverId ? current.mobile : null;
  const mobile = shownMobile && (!parsed.mobile || parsed.mobile.version < shownMobile.version) ? shownMobile : parsed.mobile;
  useRailPlacesStore.setState({ snapshot: { serverId, ...parsed, mobile, loadedAt: Date.now() } });
}

/**
 * `mobile_places:updated`: the person changed their phone-and-tablet list or bar count on any client (the mobile
 * App's own screens included). Kept for the Apps page inside the mobile App; an older version is not applied.
 */
export function applyMobilePlacesUpdated(payload: unknown): void {
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  const mobile = parseMobilePlaces(record);
  const current = useRailPlacesStore.getState().snapshot;
  if (!record || !mobile || !current || current.serverId !== record.serverId) return;
  if (current.mobile && mobile.version < current.mobile.version) return;
  useRailPlacesStore.setState({ snapshot: { ...current, mobile } });
}

/** `rail_places:updated`: the person changed their places on another client (or this one). */
export function applyRailPlacesUpdated(payload: unknown): void {
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (!record || typeof record.serverId !== "string" || typeof record.placesVersion !== "number" || !Array.isArray(record.places)) return;
  const current = useRailPlacesStore.getState().snapshot;
  if (!current || current.serverId !== record.serverId || record.placesVersion < current.placesVersion) return;
  useRailPlacesStore.setState({
    snapshot: { ...current, places: parseListOf(record), placesVersion: record.placesVersion },
  });
}

const reloads = new Map<string, Promise<void>>();

/** Reads the places of `serverId` again (the sidebar order's GET, only its places taken). One read at a time per server. */
export function reloadRailPlaces(serverId: string): Promise<void> {
  const running = reloads.get(serverId);
  if (running) return running;
  const read = (async () => {
    try {
      const { data } = await api.get(`/servers/${serverId}/sidebar-order`);
      applyRailPlacesResponse(serverId, data);
    } catch {
      // What is shown stays; the next trigger reads again.
    } finally {
      reloads.delete(serverId);
    }
  })();
  reloads.set(serverId, read);
  return read;
}

/** `permission-updates:changed` for a server: an App was installed, changed or removed there. Only the server shown is read. */
export function requestRailPlacesReload(serverId: string): void {
  if (useRailPlacesStore.getState().snapshot?.serverId === serverId) void reloadRailPlaces(serverId);
}

/** How old the places may be when an App place opens before they are read again. */
export const RAIL_PLACES_FRESH_MS = 15_000;

/** Whether the places of `serverId` were read within `maxAgeMs`, with no read running. */
export function railPlacesFresh(serverId: string, maxAgeMs = RAIL_PLACES_FRESH_MS): boolean {
  const snapshot = useRailPlacesStore.getState().snapshot;
  return snapshot?.serverId === serverId && !reloads.has(serverId) && Date.now() - snapshot.loadedAt < maxAgeMs;
}

/** Reads the places again unless they are fresh (railPlacesFresh); resolves once they are. */
export function ensureFreshRailPlaces(serverId: string, maxAgeMs = RAIL_PLACES_FRESH_MS): Promise<void> {
  const running = reloads.get(serverId);
  if (running) return running;
  if (railPlacesFresh(serverId, maxAgeMs)) return Promise.resolve();
  return reloadRailPlaces(serverId);
}

/** The App `clientId` as the person may still open it here (the last read's placeableApps), or null. */
export function usableRailApp(serverId: string, clientId: string): RailPlaceApp | null {
  const snapshot = useRailPlacesStore.getState().snapshot;
  if (snapshot?.serverId !== serverId) return null;
  return snapshot.placeableApps.find((app) => app.clientId === clientId.toLowerCase()) ?? null;
}

/**
 * The App the person may open here (the last read's placeableApps, on their rail or not) whose homepage is on
 * `url`'s origin, or null: the App whose page in the main area can show `url`.
 */
export function usableRailAppOn(serverId: string, url: string): RailPlaceApp | null {
  const snapshot = useRailPlacesStore.getState().snapshot;
  if (snapshot?.serverId !== serverId) return null;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  return snapshot.placeableApps.find((app) => {
    try {
      return new URL(app.homepageUrl).origin === origin;
    } catch {
      return false;
    }
  }) ?? null;
}

/** The list `keys` would show, drawn from what is known of each App (the list's own entry, else placeableApps). */
export function railPlacesForKeys(keys: readonly RailPlaceKey[], known: Pick<RailPlacesSnapshot, "places" | "placeableApps">): RailPlace[] {
  const apps = new Map<string, RailPlaceApp>();
  for (const app of known.placeableApps) apps.set(app.clientId, app);
  for (const place of known.places) if (place.kind === "app") apps.set(place.app.clientId, place.app);
  return keys.flatMap((key): RailPlace[] => {
    if (isRailBuiltInPlaceId(key)) return [{ kind: "built_in", key }];
    const clientId = railAppPlaceClientId(key);
    const app = clientId ? apps.get(clientId) : undefined;
    return app ? [{ kind: "app", key: key as `app:${string}`, app }] : [];
  });
}

export type RailPlacesSaveResult = "saved" | "conflict" | "failed" | "skipped";

function conflictBody(error: unknown): unknown {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  // refusal-ok: by status and data: a 409 whose body is the current places (parsed by the caller).
  if (response?.status !== 409) return null;
  const data = response.data as Record<string, unknown> | undefined;
  return data && typeof data === "object" ? data : null;
}

let saveTail: Promise<unknown> = Promise.resolve();

/**
 * Saves `keys` (the whole list, Apps hidden for now are kept by the server)
 * as the person's places on `serverId`, or `null` to go back to the default.
 * Shown at once. Writes run one after another, each at the version the one
 * before it left. A 409 shows the list the server has (`conflict`: say so);
 * any other failure puts back what was shown (`failed`).
 */
export function saveRailPlaces(serverId: string, keys: readonly RailPlaceKey[] | null): Promise<RailPlacesSaveResult> {
  const before = useRailPlacesStore.getState().snapshot;
  if (before?.serverId !== serverId) return Promise.resolve("skipped");
  if (keys) {
    useRailPlacesStore.setState({ snapshot: { ...before, places: railPlacesForKeys(keys, before) } });
  }
  const run = saveTail.then(async (): Promise<RailPlacesSaveResult> => {
    const current = useRailPlacesStore.getState().snapshot;
    if (current?.serverId !== serverId) return "skipped";
    try {
      const { data } = await api.patch(`/servers/${serverId}/sidebar-order`, {
        places: keys === null ? null : [...keys],
        placesVersion: current.placesVersion,
      });
      applyRailPlacesResponse(serverId, data);
      return "saved";
    } catch (error) {
      const latest = useRailPlacesStore.getState().snapshot;
      if (latest?.serverId !== serverId) return "skipped";
      const conflict = conflictBody(error);
      const parsed = conflict ? parseRailPlacesResponse({ ...conflict as object, placeableApps: latest.placeableApps }) : null;
      if (parsed) {
        useRailPlacesStore.setState({ snapshot: { ...latest, places: parsed.places, placesVersion: parsed.placesVersion, loadedAt: Date.now() } });
        return "conflict";
      }
      useRailPlacesStore.setState({ snapshot: { ...latest, places: before.places } });
      return "failed";
    }
  });
  saveTail = run.catch(() => undefined);
  return run;
}

/**
 * Saves the phone-and-tablet list and the phone's bar count on `serverId` (features/apps/useAppNavigationBar.ts,
 * inside the mobile App): `plan` gives the whole list and the count from what is shown, written at its version.
 * Shown at once. On a 409 the list the server has (the body carries it) is shown and `plan` runs on it once more:
 * a second 409, or nothing left to do, is `conflict` (say so); any other failure puts back what was shown.
 * Queued behind the desktop list's writes.
 */
export function saveMobilePlaces(
  serverId: string,
  plan: (mobile: MobilePlacesSnapshot) => { keys: string[]; barCount: number | null } | null,
): Promise<RailPlacesSaveResult> {
  const run = saveTail.then(async (): Promise<RailPlacesSaveResult> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = useRailPlacesStore.getState().snapshot;
      if (current?.serverId !== serverId || !current.mobile) return "skipped";
      const next = plan(current.mobile);
      if (!next) return attempt === 0 ? "skipped" : "conflict";
      const before = current.mobile;
      const shown: MobilePlacesSnapshot = { ...before, keys: next.keys, barCount: next.barCount };
      useRailPlacesStore.setState({ snapshot: { ...current, mobile: shown } });
      try {
        const { data } = await api.patch(`/servers/${serverId}/sidebar-order`, {
          mobilePlaces: next.keys,
          mobileBarCount: next.barCount,
          mobilePlacesVersion: before.version,
        });
        applyRailPlacesResponse(serverId, data);
        return "saved";
      } catch (error) {
        const latest = useRailPlacesStore.getState().snapshot;
        if (latest?.serverId !== serverId) return "skipped";
        const conflict = conflictBody(error);
        const mobile = conflict ? parseMobilePlaces(conflict) : null;
        if (mobile) {
          useRailPlacesStore.setState({ snapshot: { ...latest, mobile, loadedAt: Date.now() } });
          continue;
        }
        // Put back what was there, unless something newer (a read, a push) replaced what this write showed.
        if (latest.mobile === shown) useRailPlacesStore.setState({ snapshot: { ...latest, mobile: before } });
        return "failed";
      }
    }
    return "conflict";
  });
  saveTail = run.catch(() => undefined);
  return run;
}

export function showUnavailableRailApp(app: UnavailableRailApp): void {
  useRailPlacesStore.setState({ unavailableApp: app });
}

/**
 * Whether an App place's empty state covers the main area on `serverId` (RailPlaceUnavailable): the page under it
 * isn't what is on screen, so nothing on the rail or in the sidebar reads as selected while it shows.
 */
export function useRailPlaceUnavailableOn(serverId: string | null | undefined): boolean {
  return useRailPlacesStore((s) => s.unavailableApp !== null && s.unavailableApp.serverId === serverId);
}

export function clearUnavailableRailApp(): void {
  if (useRailPlacesStore.getState().unavailableApp) useRailPlacesStore.setState({ unavailableApp: null });
}

/** Tests: forget everything. */
export function resetRailPlacesForTests(): void {
  reloads.clear();
  saveTail = Promise.resolve();
  useRailPlacesStore.setState({ snapshot: null, unavailableApp: null });
}
