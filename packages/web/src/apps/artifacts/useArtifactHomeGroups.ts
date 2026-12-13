import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useIntl } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactId, ArtifactSettled, ArtifactWebDashboardAll } from "@botiverse/raft-shared";

import { closeToast, showToast } from "../../components/toastBridge";
import { onDraftsForgotten } from "../../store/appLocalDrafts";
import { artifactErrorCode, artifactErrorDetails } from "./artifactApi";
import type { SettleOpenCommentsPrompt } from "./ArtifactSettleOpenCommentsDialog";
import { useArtifactReaderId } from "./artifactAuthorText";
import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import type { ArtifactDashboardView } from "./artifactDashboardPrefs";
import { buildArtifactHomeGroups } from "./artifactHomeDateGroups";
import type { ArtifactHomeDateGroupsResult, ArtifactHomeStatusFilter } from "./artifactHomeDateGroups";
import { onOwnFollow, withOwnFollows } from "./artifactOwnFollows";
import type { ArtifactHomeFollow } from "./artifactOwnFollows";
import { onOwnSettle, reportOwnSettle } from "./artifactOwnSettles";
import { settleRefusal, settledShown, withOwnSettles } from "./artifactSettled";
import type { ArtifactHomeSettle } from "./artifactSettled";
import { artifactSource, setArtifactFollowingHere } from "./artifactSource";

interface RetainedUnfollowedItem {
  item: ArtifactDashboardItem;
  afterId: string | null;
}

/**
 * The reader's own answers within the active view scope: preserved across
 * background `keepRows: true` refreshes (`useArtifactActivityChanged`, `setSettled`)
 * and reset whenever a filter/server change clears `page` to `null` or changes `scopeKey`.
 */
interface OwnAnswers {
  reloadKey: string;
  settled: ReadonlyMap<string, ArtifactSettled | null>;
  follows: ReadonlyMap<string, boolean>;
  unfollowedIds: ReadonlySet<string>;
  retained: ReadonlyMap<string, RetainedUnfollowedItem>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function emptyOwnAnswers(reloadKey = ""): OwnAnswers {
  return {
    reloadKey,
    settled: new Map(),
    follows: new Map(),
    unfollowedIds: EMPTY_SET,
    retained: new Map(),
  };
}

function mergeRetainedUnfollowed(
  items: ArtifactDashboardItem[],
  retained: ReadonlyMap<string, RetainedUnfollowedItem>,
  follows: ReadonlyMap<string, boolean>,
  unfollowedIds: ReadonlySet<string>,
): ArtifactDashboardItem[] {
  if (retained.size === 0) return items;
  const present = new Set<string>(items.map((item) => item.card.id));
  const missing: Array<[string, RetainedUnfollowedItem]> = [];
  for (const [id, entry] of retained) {
    if (!present.has(id) && (unfollowedIds.has(id) || follows.get(id) === true)) {
      missing.push([id, entry]);
    }
  }
  if (missing.length === 0) return items;
  const merged = [...items];
  for (const [id, { item, afterId }] of missing) {
    const clearedNews = unfollowedIds.has(id) && !item.news.mentioned
      ? { mentioned: false, newerVersion: false, newComments: 0 }
      : item.news;
    const restored: ArtifactDashboardItem = { ...item, news: clearedNews };
    const anchorIdx = afterId === null ? -1 : merged.findIndex((row) => row.card.id === afterId);
    merged.splice(anchorIdx + 1, 0, restored);
    present.add(id);
  }
  return merged;
}

export interface ArtifactHomeSettled {
  /** The rows with the reader's own settles, unsettles, and follows applied until the list is read again. */
  items: ArtifactDashboardItem[];
  /** Filtered + grouped home sections ("For you" + adaptive date groups, or flat when searching). */
  grouped: ArtifactHomeDateGroupsResult;
  /** Whether the settled feature is active on this server. */
  settledEnabled: boolean;
  /** Settle or unsettle one from its menu (ArtifactHomeMenu), and which are being asked. */
  settle: ArtifactHomeSettle;
  /** Open-comments confirmation dialog state for settling from Home (#proj-workspace:#516). */
  settleDialog: {
    state: { card: ArtifactCard; prompt: SettleOpenCommentsPrompt } | null;
    busy: boolean;
    close: () => void;
    confirm: (resolveAll: boolean) => Promise<void>;
  };
  /** Follow or unfollow one from its menu (ArtifactHomeMenu), keeping unfollowed items in place until reload. */
  follow: ArtifactHomeFollow;
}

/**
 * Remembers per-(readerId, serverId) whether settled support was seen on that server
 * so filtering to 0 rows, remounting, or hard-reloading preserves the Status filter
 * without leaking across servers or accounts, and clears on sign-out (`onDraftsForgotten`).
 */
const SETTLED_SEEN_PREFIX = "raft:artifacts:settled-seen:v1:";
const MOST_SETTLED_SERVERS = 16;
const MAX_SERVER_ID_LEN = 200;
const SAFE_KEY_PART = /^[0-9A-Za-z_-]+$/;

const settledSeenByReader = new Map<string, Set<string>>();
const hydratedReaders = new Set<string>();
const settledSeenListeners = new Set<() => void>();
let listeningSettledStorage = false;

function settledStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function settledSeenStorageKey(readerId: string | null | undefined): string | null {
  if (!readerId || !SAFE_KEY_PART.test(readerId)) return null;
  return `${SETTLED_SEEN_PREFIX}${readerId}`;
}

function parseStoredSettledServers(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry === "string" && entry.trim().length > 0 && entry.length <= MAX_SERVER_ID_LEN) {
        unique.delete(entry);
        unique.add(entry);
      }
    }
    const list = [...unique];
    return list.length > MOST_SETTLED_SERVERS ? list.slice(list.length - MOST_SETTLED_SERVERS) : list;
  } catch {
    return [];
  }
}

function notifySettledSeen() {
  for (const listener of [...settledSeenListeners]) listener();
}

function onSettledStorageEvent(event: StorageEvent) {
  const store = settledStorage();
  if (event.storageArea !== null && store !== null && event.storageArea !== store) return;
  if (event.key === null) {
    settledSeenByReader.clear();
    hydratedReaders.clear();
    notifySettledSeen();
    return;
  }
  if (!event.key.startsWith(SETTLED_SEEN_PREFIX)) return;
  const userId = event.key.slice(SETTLED_SEEN_PREFIX.length);
  settledSeenByReader.delete(userId);
  hydratedReaders.delete(userId);
  notifySettledSeen();
}

function syncSettledStorageListener() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (settledSeenListeners.size > 0 && !listeningSettledStorage) {
    window.addEventListener("storage", onSettledStorageEvent);
    listeningSettledStorage = true;
  } else if (settledSeenListeners.size === 0 && listeningSettledStorage) {
    window.removeEventListener("storage", onSettledStorageEvent);
    listeningSettledStorage = false;
  }
}

function subscribeSettledSeen(listener: () => void) {
  settledSeenListeners.add(listener);
  syncSettledStorageListener();
  return () => {
    settledSeenListeners.delete(listener);
    syncSettledStorageListener();
  };
}

function ensureSettledReaderLoaded(readerId: string | null): Set<string> {
  const rk = readerId ?? "";
  const existing = settledSeenByReader.get(rk);
  if (existing && (readerId === null || hydratedReaders.has(rk))) return existing;
  const set = existing ?? new Set<string>();
  const key = settledSeenStorageKey(readerId);
  const store = settledStorage();
  if (key && store && !hydratedReaders.has(rk)) {
    hydratedReaders.add(rk);
    try {
      for (const server of parseStoredSettledServers(store.getItem(key))) set.add(server);
    } catch {
      // Storage unavailable.
    }
  }
  settledSeenByReader.set(rk, set);
  return set;
}

function persistSettledReader(readerId: string | null, servers: ReadonlySet<string>) {
  const key = settledSeenStorageKey(readerId);
  const store = settledStorage();
  if (!key || !store) return;
  try {
    if (servers.size === 0) store.removeItem(key);
    else store.setItem(key, JSON.stringify([...servers]));
  } catch {
    // Quota or private mode: memory still holds it for this session.
  }
}

function readSettledSeen(readerId: string | null, serverId: string | null): boolean {
  if (!serverId) return false;
  return ensureSettledReaderLoaded(readerId).has(serverId);
}

function observeSettledSeen(readerId: string | null, serverId: string | null, detected: boolean, rowsLoaded: boolean) {
  if (!serverId) return;
  const servers = ensureSettledReaderLoaded(readerId);
  if (detected) {
    const hadAlready = servers.has(serverId);
    const last = hadAlready ? [...servers].at(-1) : undefined;
    if (hadAlready && last === serverId) return;
    servers.delete(serverId);
    servers.add(serverId);
    while (servers.size > MOST_SETTLED_SERVERS) {
      const oldest = servers.values().next().value;
      if (oldest === undefined) break;
      servers.delete(oldest);
    }
    persistSettledReader(readerId, servers);
    if (!hadAlready) notifySettledSeen();
    return;
  }
  if (rowsLoaded && servers.delete(serverId)) {
    persistSettledReader(readerId, servers);
    notifySettledSeen();
  }
}

function forgetSettledSeen(userId: string | null | undefined) {
  if (!userId) return;
  settledSeenByReader.delete(userId);
  hydratedReaders.delete(userId);
  const key = settledSeenStorageKey(userId);
  const store = settledStorage();
  if (key && store) {
    try {
      store.removeItem(key);
    } catch {
      // Storage unavailable.
    }
  }
  notifySettledSeen();
}

onDraftsForgotten(forgetSettledSeen);

/** Drop only the in-memory settled-seen cache without touching `localStorage` (simulates a reload in tests). */
export function clearSettledSeenMemoryOnlyForTests() {
  settledSeenByReader.clear();
  hydratedReaders.clear();
  notifySettledSeen();
}

export function clearSettledSeenForTests() {
  settledSeenByReader.clear();
  hydratedReaders.clear();
  const store = settledStorage();
  if (store) {
    try {
      const doomed: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key?.startsWith(SETTLED_SEEN_PREFIX)) doomed.push(key);
      }
      for (const key of doomed) store.removeItem(key);
    } catch {
      // Storage unavailable.
    }
  }
  notifySettledSeen();
}

/**
 * Manages immediate own-settle responsiveness (`onOwnSettle`, `ArtifactHomeSettleContext`)
 * and builds the Artifacts home page's settled-filtered "For you" + adaptive date groups (#362).
 */
export function useArtifactHomeGroups({
  items,
  page,
  serverId,
  pageServerId = serverId,
  reloadKey,
  relevant = false,
  view,
  status,
  searching,
  byOpened,
  extended,
  read,
  now,
  timeZone,
}: {
  items: ArtifactDashboardItem[];
  /** The rows' page: background `keepRows: true` refreshes replace `page` without going through `null`; filter reloads pass `null`. */
  page: ArtifactWebDashboardAll | null;
  serverId: string | null;
  /** Which server produced `page`; defaults to `serverId` for standalone hook callers. */
  pageServerId?: string | null;
  /** Identifies the current filter/server load boundary; stable across `keepRows: true` refreshes. */
  reloadKey?: string;
  /** Whether the "Relevant to me" filter is active (retains unfollowed items in place across background refreshes). */
  relevant?: boolean;
  view: ArtifactDashboardView;
  status: ArtifactHomeStatusFilter;
  searching: boolean;
  byOpened: boolean;
  /** "Show more" added to the rows: no read again after a settle. */
  extended: boolean;
  read: (keepRows: boolean) => Promise<void>;
  now?: number;
  timeZone?: string | null;
}): ArtifactHomeSettled {
  const intl = useIntl();
  const { formatMessage } = intl;
  const readerId = useArtifactReaderId();
  const effectiveReloadKey = reloadKey ?? `${readerId ?? ""}|${pageServerId ?? serverId ?? ""}|${page === null ? "loading" : "ready"}`;
  const [answers, setAnswers] = useState<OwnAnswers>(() => emptyOwnAnswers(effectiveReloadKey));

  // Refresh the "today" anchor when the tab returns to focus so midnight boundaries stay current.
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (now !== undefined || typeof document === "undefined") return;
    const onVisible = () => {
      if (document.visibilityState === "visible") setFocusTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [now]);

  // The reader's own answers, wherever they were made (the menu here, the viewer over the page).
  const handleOwnSettle = useEffectEvent(({ id, settled }: { id: ArtifactId; settled: ArtifactSettled | null }) => {
    if (page === null) return;
    setAnswers((current) => {
      const sameScope = current.reloadKey === effectiveReloadKey;
      return {
        reloadKey: effectiveReloadKey,
        settled: new Map(sameScope ? current.settled : []).set(id, settled),
        follows: sameScope ? current.follows : new Map(),
        unfollowedIds: sameScope ? current.unfollowedIds : EMPTY_SET,
        retained: sameScope ? current.retained : new Map(),
      };
    });
  });
  useEffect(() => onOwnSettle((act) => handleOwnSettle(act)), []);

  const handleOwnFollow = useEffectEvent(({ id, following }: { id: ArtifactId; following: boolean }) => {
    if (page === null) return;
    setAnswers((current) => {
      const sameScope = current.reloadKey === effectiveReloadKey;
      const nextUnfollowed = new Set(sameScope ? current.unfollowedIds : []);
      const nextRetained = new Map(sameScope ? current.retained : []);
      if (following) {
        nextUnfollowed.delete(id);
      } else {
        nextUnfollowed.add(id);
        const idx = items.findIndex((row) => row.card.id === id);
        if (idx >= 0) {
          const afterId = idx > 0 ? items[idx - 1]!.card.id : null;
          nextRetained.set(id, { item: items[idx]!, afterId });
        }
      }
      return {
        reloadKey: effectiveReloadKey,
        settled: sameScope ? current.settled : new Map(),
        follows: new Map(sameScope ? current.follows : []).set(id, following),
        unfollowedIds: nextUnfollowed,
        retained: nextRetained,
      };
    });
  });
  useEffect(() => onOwnFollow((act) => handleOwnFollow(act)), []);

  const activeAnswers = page !== null && answers.reloadKey === effectiveReloadKey ? answers : null;
  const shown = useMemo(() => {
    if (!activeAnswers) return items;
    const base = relevant
      ? mergeRetainedUnfollowed(items, activeAnswers.retained, activeAnswers.follows, activeAnswers.unfollowedIds)
      : items;
    return withOwnFollows(withOwnSettles(base, activeAnswers.settled), activeAnswers.follows);
  }, [items, activeAnswers, relevant]);

  const pageForServer = page !== null && pageServerId === serverId;
  const rowsLoaded = pageForServer && shown.length > 0;
  const rowHasSettled = rowsLoaded && shown.some((item) => settledShown(item.card));
  const rememberedSettled = useSyncExternalStore(
    subscribeSettledSeen,
    () => readSettledSeen(readerId, serverId),
    () => false,
  );
  useEffect(() => {
    observeSettledSeen(readerId, serverId, rowHasSettled, rowsLoaded);
  }, [readerId, serverId, rowHasSettled, rowsLoaded]);
  const settledEnabled = rowsLoaded ? rowHasSettled : rememberedSettled;

  const labels = useMemo(() => ({
    today: formatMessage({ id: "artifacts.dashboard.group.today" }),
    yesterday: formatMessage({ id: "artifacts.dashboard.group.yesterday" }),
    thisWeek: formatMessage({ id: "artifacts.dashboard.group.thisWeek" }),
    lastWeek: formatMessage({ id: "artifacts.dashboard.group.lastWeek" }),
    earlier: formatMessage({ id: "artifacts.dashboard.group.earlier" }),
  }), [formatMessage]);

  const grouped = useMemo(() => buildArtifactHomeGroups(shown, {
    view,
    status,
    searching,
    byOpened,
    labels,
    locale: intl.locale,
    timeZone,
    now: now ?? (focusTick >= 0 ? currentTimeMs() : currentTimeMs()),
    settledEnabled,
  }), [shown, view, status, searching, byOpened, labels, intl.locale, timeZone, now, focusTick, settledEnabled]);

  // One settle or unsettle at a time per Artifact: a second press waits for the first's answer.
  const asking = useRef(new Set<ArtifactId>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [settleConfirm, setSettleConfirm] = useState<{ card: ArtifactCard; prompt: SettleOpenCommentsPrompt } | null>(null);
  const setSettled = useCallback(async (card: ArtifactCard, settled: boolean) => {
    const source = artifactSource();
    if (!source.setSettled || asking.current.has(card.id)) return;
    asking.current.add(card.id);
    setPending(new Set(asking.current));
    try {
      const answer = await source.setSettled(card.id, settled, settled ? { openComments: "require_none" } : undefined);
      reportOwnSettle(card.id, answer.settled);
      if (!extended) void read(true);
    } catch (error: unknown) {
      if (settled) {
        const openDetails = artifactErrorDetails(error, "OPEN_COMMENTS");
        if (openDetails) {
          setSettleConfirm({
            card,
            prompt: {
              openThreadCount: openDetails.openThreadCount,
              canResolveAll: openDetails.canResolveAll,
              error: null,
            },
          });
          return;
        }
      }
      showToast({ title: formatMessage({ id: settleRefusal(artifactErrorCode(error)) }), type: "error" });
    } finally {
      asking.current.delete(card.id);
      setPending(new Set(asking.current));
    }
  }, [extended, read, formatMessage]);
  const closeSettleConfirm = useCallback(() => {
    setSettleConfirm((current) => (current && asking.current.has(current.card.id) ? current : null));
  }, []);
  const confirmHomeSettle = useCallback(async (resolveAll: boolean) => {
    const target = settleConfirm;
    const source = artifactSource();
    if (!target || !source.setSettled || asking.current.has(target.card.id)) return;
    asking.current.add(target.card.id);
    setPending(new Set(asking.current));
    setSettleConfirm((current) => (current?.card.id === target.card.id ? { ...current, prompt: { ...current.prompt, error: null } } : current));
    try {
      const answer = await source.setSettled(target.card.id, true, { openComments: resolveAll ? "resolve_all" : "ignore" });
      setSettleConfirm(null);
      reportOwnSettle(target.card.id, answer.settled);
      if (!extended) void read(true);
    } catch (error: unknown) {
      const forbidden = artifactErrorDetails(error, "OPEN_COMMENTS_RESOLVE_FORBIDDEN");
      if (forbidden) {
        setSettleConfirm((current) => {
          if (current?.card.id !== target.card.id) return current;
          return {
            card: current.card,
            prompt: {
              openThreadCount: forbidden.openThreadCount,
              canResolveAll: false,
              error: formatMessage(
                { id: "artifacts.settled.openComments.resolveForbidden" },
                { unresolvable: forbidden.unresolvableCount },
              ),
            },
          };
        });
        return;
      }
      const message = formatMessage({ id: settleRefusal(artifactErrorCode(error)) });
      setSettleConfirm((current) => (current?.card.id === target.card.id ? { ...current, prompt: { ...current.prompt, error: message } } : current));
    } finally {
      asking.current.delete(target.card.id);
      setPending(new Set(asking.current));
    }
  }, [settleConfirm, extended, read, formatMessage]);
  const settle = useMemo(() => ({ setSettled, pending }), [setSettled, pending]);
  const settleDialog = useMemo(
    () => ({
      state: settleConfirm,
      busy: settleConfirm !== null && pending.has(settleConfirm.card.id),
      close: closeSettleConfirm,
      confirm: confirmHomeSettle,
    }),
    [settleConfirm, pending, closeSettleConfirm, confirmHomeSettle],
  );

  const followAsking = useRef(new Set<ArtifactId>());
  const unfollowToasts = useRef(new Map<ArtifactId, string>());
  const [followPending, setFollowPending] = useState<ReadonlySet<string>>(() => new Set());
  const applyFollow = useCallback(async (card: ArtifactCard, nextFollowing: boolean): Promise<boolean | null> => {
    if (followAsking.current.has(card.id)) return null;
    if (nextFollowing) {
      closeToast(unfollowToasts.current.get(card.id));
      unfollowToasts.current.delete(card.id);
    }
    followAsking.current.add(card.id);
    setFollowPending(new Set(followAsking.current));
    try {
      const answer = await setArtifactFollowingHere(card.id, nextFollowing);
      return answer.following;
    } catch {
      showToast({ title: formatMessage({ id: "artifacts.follow.failed" }), type: "error" });
      return null;
    } finally {
      followAsking.current.delete(card.id);
      setFollowPending(new Set(followAsking.current));
    }
  }, [formatMessage]);
  const setFollowing = useCallback(async (card: ArtifactCard, nextFollowing: boolean) => {
    const answered = await applyFollow(card, nextFollowing);
    if (answered === false) {
      closeToast(unfollowToasts.current.get(card.id));
      const toastId = showToast({
        title: formatMessage({ id: "artifacts.follow.unfollowed" }),
        actionProps: {
          children: formatMessage({ id: "artifacts.follow.undo" }),
          onClick: () => { void applyFollow(card, true); },
        },
      });
      if (toastId) unfollowToasts.current.set(card.id, toastId);
    }
  }, [applyFollow, formatMessage]);
  const unfollowedIds = activeAnswers ? activeAnswers.unfollowedIds : EMPTY_SET;
  const follow = useMemo<ArtifactHomeFollow>(
    () => ({ setFollowing, pending: followPending, unfollowedIds }),
    [setFollowing, followPending, unfollowedIds],
  );

  return { items: shown, grouped, settledEnabled, settle, settleDialog, follow };
}
