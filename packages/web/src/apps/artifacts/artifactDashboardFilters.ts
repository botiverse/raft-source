import { useCallback, useSyncExternalStore } from "react";
import { WEB_SEARCH_QUERY_MAX_CHARS } from "@botiverse/raft-shared";
import type { ArtifactActor, ArtifactDashboardAuthor, ArtifactDashboardConversation, ArtifactShownActor } from "@botiverse/raft-shared";

import { onDraftsForgotten } from "../../store/appLocalDrafts";
import { authorValueOf, isArtifactDashboardAuthor } from "./artifactDashboardAuthors";
import { ARTIFACT_PLACE_HOMES } from "./artifactDashboardParts";
import type { ArtifactPlace, ArtifactPlaceHome } from "./artifactDashboardParts";
import { ARTIFACT_HOME_STATUS_FILTERS } from "./artifactHomeDateGroups";
import type { ArtifactHomeStatusFilter } from "./artifactHomeDateGroups";

/**
 * Filter choices persisted per `(readerId, serverId)` in `localStorage` and
 * cleanly memoized for `useSyncExternalStore` so switching away, switching
 * servers, reloading, or restarting Desktop restores each workspace's
 * Artifacts filters without polluting its route place (`docs/frontend/layout-memory.md`),
 * syncs across tabs via `storage` events, and clears on sign-out (`onDraftsForgotten`).
 */
export interface ArtifactDashboardFilters {
  place: ArtifactPlace | null;
  author: ArtifactDashboardAuthor | null;
  /** Cached actor metadata for `author` so empty reloads still render the author name and avatar. */
  authorActor: ArtifactActor | null;
  status: ArtifactHomeStatusFilter;
  search: string;
  relevant: boolean;
}

export const DEFAULT_DASHBOARD_FILTERS: ArtifactDashboardFilters = Object.freeze({
  place: null,
  author: null,
  authorActor: null,
  status: "unsettled",
  search: "",
  relevant: false,
});

const STORAGE_PREFIX = "raft:artifacts:filters:v1:";
const STORAGE_VERSION = 1;
const MOST_SERVERS = 16;
const MAX_PARSED_CACHE = 64;
const MAX_ID_LEN = 200;
const MAX_NAME_LEN = 200;
const MAX_UPDATED_AT_LEN = 100;
const MAX_URL_LEN = 2048;
const SAFE_KEY_PART = /^[0-9A-Za-z_-]+$/;
const CONVERSATION_TYPES = new Set<ArtifactDashboardConversation["type"]>(["channel", "private", "dm", "joint"]);

interface StoredDashboardFilters extends ArtifactDashboardFilters {
  v: typeof STORAGE_VERSION;
  at: number;
}

const parsedCache = new Map<string, { raw: string; value: ArtifactDashboardFilters }>();
/** Fallback cache used only when `localStorage` is unavailable/blocked/full or `readerId` is absent. */
const memoryFallback = new Map<string, ArtifactDashboardFilters>();
const listeners = new Set<() => void>();
let listeningCrossTab = false;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function memKey(readerId: string | null | undefined, serverId: string): string {
  return `${readerId ?? ""}\0${serverId}`;
}

function isDefaultFilters(filters: ArtifactDashboardFilters): boolean {
  return filters.place === null
    && filters.author === null
    && filters.authorActor === null
    && filters.status === DEFAULT_DASHBOARD_FILTERS.status
    && filters.search === DEFAULT_DASHBOARD_FILTERS.search
    && filters.relevant === DEFAULT_DASHBOARD_FILTERS.relevant;
}

function normalizeAuthor(value: unknown): ArtifactDashboardAuthor | null {
  return isArtifactDashboardAuthor(value) ? (value.toLowerCase() as ArtifactDashboardAuthor) : null;
}

function sanitizeAuthorActor(author: ArtifactDashboardAuthor | null, raw: unknown): ArtifactActor | null {
  if (!author || author === "me" || author === "my-agents") return null;
  const parsed = parseActor(raw);
  return parsed && authorValueOf({ type: parsed.type, id: parsed.id }).toLowerCase() === author ? parsed : null;
}

function isSafeAvatarUrl(url: string): boolean {
  return url.startsWith("https://")
    || url.startsWith("http://")
    || (url.startsWith("/") && !url.startsWith("//"))
    || url.startsWith("pixel:")
    || url.startsWith("pixel-human:");
}

function clampSearch(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_DASHBOARD_FILTERS.search;
  const trimmed = value.trim();
  const trimmedCodePoints = Array.from(trimmed);
  if (trimmedCodePoints.length > WEB_SEARCH_QUERY_MAX_CHARS) {
    return trimmedCodePoints.slice(0, WEB_SEARCH_QUERY_MAX_CHARS).join("");
  }
  if (value.length > WEB_SEARCH_QUERY_MAX_CHARS * 4) return trimmed;
  return value;
}

/** Storage key for one `(readerId, serverId)` pair (`raft:artifacts:filters:v1:<userId>:<serverId>`). */
export function artifactDashboardFiltersStorageKey(readerId: string | null | undefined, serverId: string | null | undefined): string | null {
  if (!readerId || !serverId || !SAFE_KEY_PART.test(readerId) || !SAFE_KEY_PART.test(serverId)) return null;
  return `${STORAGE_PREFIX}${readerId}:${serverId}`;
}

function parseOnBehalfOf(value: unknown): ArtifactActor["onBehalfOf"] | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > MAX_ID_LEN
    || typeof value.name !== "string" || value.name.length > MAX_NAME_LEN
    || typeof value.displayName !== "string" || value.displayName.length > MAX_NAME_LEN) {
    return undefined;
  }
  return { id: value.id, name: value.name, displayName: value.displayName };
}

function parseActor(value: unknown): ArtifactActor | undefined {
  if (!isRecord(value)) return undefined;
  if ((value.type !== "user" && value.type !== "agent")
    || typeof value.id !== "string" || !value.id.trim() || value.id.length > MAX_ID_LEN
    || typeof value.name !== "string" || value.name.length > MAX_NAME_LEN
    || typeof value.displayName !== "string" || value.displayName.length > MAX_NAME_LEN) {
    return undefined;
  }
  if (value.avatarUrl !== null && (typeof value.avatarUrl !== "string" || value.avatarUrl.length > MAX_URL_LEN || !isSafeAvatarUrl(value.avatarUrl))) {
    return undefined;
  }
  if (value.gone !== undefined && value.gone !== "deleted" && value.gone !== "system") return undefined;
  const actor: ArtifactActor = {
    type: value.type,
    id: value.id,
    name: value.name,
    displayName: value.displayName,
    avatarUrl: value.avatarUrl,
  };
  if (value.gone !== undefined) actor.gone = value.gone;
  if (value.onBehalfOf !== undefined) {
    if (value.type !== "agent") return undefined;
    const owner = parseOnBehalfOf(value.onBehalfOf);
    if (!owner) return undefined;
    actor.onBehalfOf = owner;
  }
  return actor;
}

function parsePlace(value: unknown): ArtifactPlace | null {
  if (!isRecord(value)) return null;
  if (value.kind === "home") {
    return typeof value.home === "string" && (ARTIFACT_PLACE_HOMES as readonly string[]).includes(value.home)
      ? { kind: "home", home: value.home as ArtifactPlaceHome }
      : null;
  }
  if (value.kind !== "conversation" || !isRecord(value.conversation)) return null;
  const c = value.conversation;
  if (typeof c.id !== "string" || !c.id.trim() || c.id.length > MAX_ID_LEN
    || typeof c.name !== "string" || c.name.length > MAX_NAME_LEN
    || typeof c.type !== "string" || !CONVERSATION_TYPES.has(c.type as ArtifactDashboardConversation["type"])
    || typeof c.count !== "number" || !Number.isSafeInteger(c.count) || c.count < 0
    || typeof c.updatedAt !== "string" || !c.updatedAt.trim() || c.updatedAt.length > MAX_UPDATED_AT_LEN) {
    return null;
  }
  const convType = c.type as ArtifactDashboardConversation["type"];
  if (convType !== "joint" && convType !== "dm" && !c.name.trim()) return null;
  if (c.archived !== undefined && typeof c.archived !== "boolean") return null;
  if (convType !== "dm" && (c.peerDisplayName !== undefined || c.peer !== undefined)) return null;
  const conversation: ArtifactDashboardConversation = {
    id: c.id,
    name: c.name,
    type: convType,
    count: c.count,
    updatedAt: c.updatedAt,
  };
  if (c.archived === true) conversation.archived = true;
  if (c.peerDisplayName !== undefined) {
    if (typeof c.peerDisplayName !== "string" || c.peerDisplayName.length > MAX_NAME_LEN) return null;
    conversation.peerDisplayName = c.peerDisplayName;
  }
  if (c.peer !== undefined) {
    const peer = parseActor(c.peer);
    if (!peer) return null;
    conversation.peer = peer;
  }
  return { kind: "conversation", conversation };
}

/** Parse and validate stored JSON filters; unknown versions, corrupt JSON, or out-of-range fields fall back cleanly. */
export function parseStoredDashboardFilters(raw: string | null): ArtifactDashboardFilters {
  if (!raw) return DEFAULT_DASHBOARD_FILTERS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_DASHBOARD_FILTERS;
  }
  if (!isRecord(parsed)) return DEFAULT_DASHBOARD_FILTERS;
  if (parsed.v !== undefined && parsed.v !== STORAGE_VERSION) return DEFAULT_DASHBOARD_FILTERS;
  const status = typeof parsed.status === "string" && (ARTIFACT_HOME_STATUS_FILTERS as readonly string[]).includes(parsed.status)
    ? (parsed.status as ArtifactHomeStatusFilter)
    : DEFAULT_DASHBOARD_FILTERS.status;
  const author = normalizeAuthor(parsed.author);
  const candidate: ArtifactDashboardFilters = {
    place: parsePlace(parsed.place),
    author,
    authorActor: sanitizeAuthorActor(author, parsed.authorActor),
    status,
    search: clampSearch(parsed.search),
    relevant: parsed.relevant === true,
  };
  return isDefaultFilters(candidate) ? DEFAULT_DASHBOARD_FILTERS : Object.freeze(candidate);
}

/** Pure in-memory memoization of parsed storage entries; never touches `localStorage`. */
function cacheParsed(key: string, raw: string, value: ArtifactDashboardFilters): void {
  parsedCache.delete(key);
  parsedCache.set(key, { raw, value });
  while (parsedCache.size > MAX_PARSED_CACHE) {
    const oldest = parsedCache.keys().next().value;
    if (oldest === undefined) break;
    parsedCache.delete(oldest);
  }
}

function setMemoryFallback(
  readerId: string | null | undefined,
  serverId: string,
  filters: ArtifactDashboardFilters,
  shadowDefault = false,
): void {
  const prefix = `${readerId ?? ""}\0`;
  const mk = `${prefix}${serverId}`;
  memoryFallback.delete(mk);
  if (!shadowDefault && isDefaultFilters(filters)) return;
  memoryFallback.set(mk, filters);
  let count = 0;
  let oldestForReader: string | undefined;
  for (const key of memoryFallback.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (oldestForReader === undefined) oldestForReader = key;
    count += 1;
  }
  if (count > MOST_SERVERS && oldestForReader !== undefined) memoryFallback.delete(oldestForReader);
}

function readStoredAt(store: Storage, key: string): number {
  try {
    const raw = store.getItem(key);
    if (!raw) return 0;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0;
  } catch {
    return 0;
  }
}

/** Write-time LRU cap across at most `MOST_SERVERS` servers for `readerId` in `localStorage`. */
function pruneStoredServers(store: Storage, readerId: string, currentKey: string, currentNow: number): void {
  const prefix = `${STORAGE_PREFIX}${readerId}:`;
  const matching: string[] = [];
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i);
    if (key?.startsWith(prefix)) matching.push(key);
  }
  if (matching.length <= MOST_SERVERS) return;
  const dated = matching.map((key) => ({
    key,
    at: key === currentKey ? currentNow : readStoredAt(store, key),
    isCurrent: key === currentKey ? 1 : 0,
  }));
  dated.sort((a, b) => a.at - b.at || a.isCurrent - b.isCurrent || a.key.localeCompare(b.key));
  for (let i = 0; i < dated.length - MOST_SERVERS; i += 1) {
    const doomed = dated[i]!.key;
    store.removeItem(doomed);
    parsedCache.delete(doomed);
  }
}

function onStorageEvent(event: StorageEvent): void {
  const store = storage();
  if (event.storageArea !== null && store !== null && event.storageArea !== store) return;
  if (event.key === null) {
    parsedCache.clear();
    memoryFallback.clear();
    notify();
    return;
  }
  if (!event.key.startsWith(STORAGE_PREFIX)) return;
  parsedCache.delete(event.key);
  const rest = event.key.slice(STORAGE_PREFIX.length);
  const split = rest.indexOf(":");
  if (split > 0) memoryFallback.delete(`${rest.slice(0, split)}\0${rest.slice(split + 1)}`);
  notify();
}

function syncCrossTabListener(): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (listeners.size > 0 && !listeningCrossTab) {
    window.addEventListener("storage", onStorageEvent);
    listeningCrossTab = true;
  } else if (listeners.size === 0 && listeningCrossTab) {
    window.removeEventListener("storage", onStorageEvent);
    listeningCrossTab = false;
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  syncCrossTabListener();
  return () => {
    listeners.delete(listener);
    syncCrossTabListener();
  };
}

/** True when any server-queried filter (`dashboardAll` narrowed) is active on `filters`. */
export function hasNarrowedDashboardFilters(filters: Pick<ArtifactDashboardFilters, "place" | "author" | "search" | "relevant">): boolean {
  return filters.place !== null || filters.author !== null || filters.search.trim() !== "" || filters.relevant;
}

/**
 * Pure snapshot reader for `(readerId, serverId)` suitable for `useSyncExternalStore`:
 * never mutates `localStorage` or unrelated accounts' entries.
 */
export function readDashboardFilters(readerId: string | null, serverId: string | null): ArtifactDashboardFilters {
  if (!serverId) return DEFAULT_DASHBOARD_FILTERS;
  const fallback = memoryFallback.get(memKey(readerId, serverId));
  if (fallback !== undefined) return fallback;
  const key = artifactDashboardFiltersStorageKey(readerId, serverId);
  const store = storage();
  if (key && store) {
    try {
      const raw = store.getItem(key);
      if (raw !== null) {
        const cached = parsedCache.get(key);
        if (cached && cached.raw === raw) return cached.value;
        const parsed = parseStoredDashboardFilters(raw);
        cacheParsed(key, raw, parsed);
        return parsed;
      }
    } catch {
      // Fall back to defaults below when localStorage reads throw.
    }
  }
  return DEFAULT_DASHBOARD_FILTERS;
}

/** Persist filter updates for `(readerId, serverId)`, removing stored state once back to defaults. */
export function writeDashboardFilters(
  readerId: string | null,
  serverId: string | null,
  patch: Partial<ArtifactDashboardFilters>,
  now: number = Date.now(),
): void {
  if (!serverId) return;
  const current = readDashboardFilters(readerId, serverId);
  const author = "author" in patch ? normalizeAuthor(patch.author) : current.author;
  const rawAuthorActor = "authorActor" in patch
    ? patch.authorActor
    : "author" in patch && author !== current.author
      ? null
      : current.authorActor;
  const merged: ArtifactDashboardFilters = {
    place: "place" in patch ? (patch.place ?? null) : current.place,
    author,
    authorActor: sanitizeAuthorActor(author, rawAuthorActor),
    status: patch.status ?? current.status,
    search: clampSearch("search" in patch ? patch.search : current.search),
    relevant: "relevant" in patch ? Boolean(patch.relevant) : current.relevant,
  };
  const next = isDefaultFilters(merged) ? DEFAULT_DASHBOARD_FILTERS : Object.freeze(merged);
  const key = artifactDashboardFiltersStorageKey(readerId, serverId);
  const mk = memKey(readerId, serverId);
  const store = storage();
  if (isDefaultFilters(next)) {
    if (key) parsedCache.delete(key);
    if (key && store) {
      try {
        store.removeItem(key);
        memoryFallback.delete(mk);
      } catch {
        // Keep defaults in memoryFallback so a stale entry in localStorage does not shadow reset.
        setMemoryFallback(readerId, serverId, DEFAULT_DASHBOARD_FILTERS, true);
      }
    } else {
      memoryFallback.delete(mk);
    }
    notify();
    return;
  }
  if (key && store) {
    const payload: StoredDashboardFilters = { v: STORAGE_VERSION, at: now, ...next };
    const raw = JSON.stringify(payload);
    try {
      store.setItem(key, raw);
      memoryFallback.delete(mk);
      cacheParsed(key, raw, next);
      pruneStoredServers(store, readerId!, key, now);
      notify();
      return;
    } catch {
      parsedCache.delete(key);
      // Quota or private mode: hold in memory for this session (takes precedence over stale storage).
    }
  }
  setMemoryFallback(readerId, serverId, next);
  notify();
}

/** Sign-out / account switch: forget all stored Artifacts filters for `userId` on every server. */
export function forgetDashboardFilters(userId: string | null | undefined): void {
  if (!userId) return;
  const memPrefix = `${userId}\0`;
  for (const key of [...memoryFallback.keys()]) {
    if (key.startsWith(memPrefix)) memoryFallback.delete(key);
  }
  if (SAFE_KEY_PART.test(userId)) {
    const prefix = `${STORAGE_PREFIX}${userId}:`;
    for (const key of [...parsedCache.keys()]) {
      if (key.startsWith(prefix)) parsedCache.delete(key);
    }
    const store = storage();
    if (store) {
      try {
        const doomed: string[] = [];
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i);
          if (key?.startsWith(prefix)) doomed.push(key);
        }
        for (const key of doomed) store.removeItem(key);
      } catch {
        // Storage unavailable.
      }
    }
  }
  notify();
}

onDraftsForgotten(forgetDashboardFilters);

/** Drop only the in-memory caches without touching `localStorage` (simulates a full reload in tests). */
export function clearDashboardFiltersMemoryOnly(): void {
  parsedCache.clear();
  memoryFallback.clear();
  notify();
}

/** Forget every stored filter in memory and `localStorage` (test seam). */
export function clearDashboardFilters(): void {
  parsedCache.clear();
  memoryFallback.clear();
  const store = storage();
  if (store) {
    try {
      const doomed: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key?.startsWith(STORAGE_PREFIX)) doomed.push(key);
      }
      for (const key of doomed) store.removeItem(key);
    } catch {
      // Storage unavailable.
    }
  }
  notify();
}

/** Subscribe to per-(readerId, serverId) filters with stable setters across navigation, server switch, and reload. */
export function useDashboardFilters(readerId: string | null, serverId: string | null) {
  const filters = useSyncExternalStore(
    subscribe,
    () => readDashboardFilters(readerId, serverId),
    () => DEFAULT_DASHBOARD_FILTERS,
  );
  const setPlace = useCallback((place: ArtifactPlace | null) => writeDashboardFilters(readerId, serverId, { place }), [readerId, serverId]);
  const setAuthor = useCallback(
    (author: ArtifactDashboardAuthor | null, actor?: ArtifactShownActor | null) =>
      writeDashboardFilters(readerId, serverId, {
        author,
        authorActor: actor?.id ? { ...actor, id: actor.id } : null,
      }),
    [readerId, serverId],
  );
  const setStatus = useCallback((status: ArtifactHomeStatusFilter) => writeDashboardFilters(readerId, serverId, { status }), [readerId, serverId]);
  const setSearch = useCallback((search: string) => writeDashboardFilters(readerId, serverId, { search }), [readerId, serverId]);
  const setRelevant = useCallback((relevant: boolean) => writeDashboardFilters(readerId, serverId, { relevant }), [readerId, serverId]);
  const resetFilters = useCallback(() => writeDashboardFilters(readerId, serverId, DEFAULT_DASHBOARD_FILTERS), [readerId, serverId]);
  return { filters, setPlace, setAuthor, setStatus, setSearch, setRelevant, resetFilters };
}
