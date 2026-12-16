// The app's cached first paint (shadow.ts; #proj-desktop:#72): one instance per page, wired to the stores.
// Raft Desktop only: in a browser every entry point returns at once and IndexedDB is never opened.

import { getDesktopBridge } from "../../utils/desktopBridge";
import { accessTokenSubject, isAccessTokenExpired } from "../../utils/hostAccessTokenSync";
import { serverSlugOfPath } from "../../utils/serverSlugOfPath";
import { useAuthStore } from "../../store/authStore";
import { useServerStore, isCurrentServerConfirmed } from "../../store/serverStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { recallRootConversation } from "../../store/rootConversation";
import { serversTable, userGeneration } from "../../store/localTables";
import { BOOT_FETCHES_GLOBAL, BOOT_WINDOW_SKIP_KEY } from "../bootPrefetch";
import { emitBootCachedPaintLate, setBootCachedPaintProvider } from "../bootTiming";
import { LATEST_PAGE_QUERY } from "../../store/channelPageQuery";
import { indexedDbCachedFirstPaintStore } from "./store";
import { createCachedFirstPaint } from "./shadow";
import type { CachedBootLanding, CachedBootTarget, CachedFirstPaint } from "./shadow";
import { cachedScopeKindOf } from "./rows";
import { cachedFirstPaintEnvironmentId, cachedFirstPaintOnDesktop, registerCachedFirstPaint } from "./hooks";

let instance: CachedFirstPaint | null = null;

function cachedFirstPaint(): CachedFirstPaint {
  instance ??= createCachedFirstPaint({
    store: indexedDbCachedFirstPaintStore(),
    bridge: () => getDesktopBridge()?.cachedFirstPaint ?? null,
    environmentId: cachedFirstPaintEnvironmentId,
    now: () => Date.now(),
    sinceNavigation: () => Math.round(performance.now()),
    userGeneration,
    confirmedPerson: () => useAuthStore.getState().user?.id ?? null,
    serverConfirmed: (serverId) => {
      const servers = useServerStore.getState();
      if (servers.current?.id === serverId) return isCurrentServerConfirmed();
      return servers.servers.some((server) => server.id === serverId);
    },
    reportLate: emitBootCachedPaintLate,
  });
  return instance;
}

const CONVERSATION_PATH = /^\/s\/[^/]+\/(?:channel|dm)\/([^/?#]+)\/?$/;
const SERVER_ROOT_PATH = /^\/s\/[^/]+\/?$/;
const LATEST_PAGE_URL = /\/messages\/channel\/([^/?#]+)(\?[^#]*)$/;

interface BootList {
  conversationId: string | null;
  serverId: string | null;
  skip: string | null;
}

/** What Raft Desktop's boot script read (bootPrefetchScript.ts): the latest page it sent, or why it sent none. */
function bootListNow(): BootList {
  const list = (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL] as (Array<{ u?: unknown; h?: Record<string, unknown> }> & Record<string, unknown>) | undefined;
  if (!Array.isArray(list)) return { conversationId: null, serverId: null, skip: null };
  const skip = typeof list[BOOT_WINDOW_SKIP_KEY] === "string" ? (list[BOOT_WINDOW_SKIP_KEY] as string) : null;
  for (const entry of list) {
    const match = typeof entry?.u === "string" ? LATEST_PAGE_URL.exec(entry.u) : null;
    if (!match || match[2] !== LATEST_PAGE_QUERY) continue;
    const serverId = entry.h?.["X-Server-Id"];
    return { conversationId: match[1]!, serverId: typeof serverId === "string" ? serverId : null, skip };
  }
  return { conversationId: null, serverId: null, skip };
}

function landingOf(location: Pick<Location, "pathname" | "search">, list: BootList): CachedBootLanding {
  if (list.skip === "skipped_msg" || list.skip === "skipped_scroll") return "link";
  if (CONVERSATION_PATH.test(location.pathname)) {
    const params = new URLSearchParams(location.search);
    if (params.has("thread") || params.has("msg")) return "link";
    return "conversation";
  }
  if (list.conversationId || SERVER_ROOT_PATH.test(location.pathname) || location.pathname === "/") return "conversation";
  return "other";
}

/**
 * At boot (appBoot.ts startSessionBoot), beside the local tables: reads and decrypts the boot conversation's kept
 * page once the device's tables are back (they name the server). Reports only (boot timing).
 */
export function startCachedFirstPaint(location: Pick<Location, "pathname" | "search">, tablesHydrated: Promise<unknown>): void {
  if (!cachedFirstPaintOnDesktop()) return;
  const shadow = cachedFirstPaint();
  registerCachedFirstPaint(shadow, notePage);
  setBootCachedPaintProvider((windowKind) => shadow.bootAttrs(windowKind));
  // The boot script's list now, before the app takes its entries.
  const early = bootListNow();
  const target = async (): Promise<CachedBootTarget> => {
    await tablesHydrated.catch(() => {});
    const token = localStorage.getItem("slock_access_token");
    const principalId = accessTokenSubject(token);
    const list = early.conversationId ? early : bootListNow();
    let serverId = list.serverId;
    if (!serverId && principalId) {
      const slug = serverSlugOfPath(location.pathname);
      serverId = (slug ? serversTable.list({ userId: principalId }).find((row) => row.slug === slug)?.id : null) ?? null;
    }
    let conversationId = list.conversationId ?? CONVERSATION_PATH.exec(location.pathname)?.[1] ?? null;
    if (!conversationId && principalId && serverId && SERVER_ROOT_PATH.test(location.pathname)) conversationId = recallRootConversation(principalId, serverId);
    return { principalId, tokenExpired: !!token && isAccessTokenExpired(token, Date.now()), serverId, conversationId };
  };
  void shadow.boot(landingOf(location, early), target);
  // When /auth/me (or a sign-in) confirms the person: the 7-day limit starts again, and a page waiting is written.
  const noteAuth = (userId: string | null | undefined) => {
    if (userId) void shadow.authChecked(userId);
  };
  noteAuth(useAuthStore.getState().user?.id);
  useAuthStore.subscribe((state, previous) => {
    if (state.user && state.user !== previous.user) noteAuth(state.user.id);
  });
  window.addEventListener("pagehide", () => void shadow.flush());
}

/** The page hook's sink (hooks.ts noteCachedFirstPaintPage): the person, server and conversation kind. */
function notePage(channelId: string, rows: readonly unknown[], hasMore: boolean, historyLimited: boolean): void {
  if (!getDesktopBridge()?.cachedFirstPaint?.enabled) return;
  const principalId = useAuthStore.getState().user?.id ?? accessTokenSubject(localStorage.getItem("slock_access_token"));
  const serverId = useServerStore.getState().current?.id;
  if (!principalId || !serverId) return;
  const scopeKind = cachedScopeKindOf(findStoredChannel(useChannelStore.getState(), channelId)?.type);
  cachedFirstPaint().pageLanded({ serverId, principalId, scopeKind, scopeId: channelId, rows, hasMore, historyLimited });
}
