import type { DesktopWebPreviewRecentBridge, DesktopWebPreviewRecentPage } from "@botiverse/raft-shared";
import { create } from "zustand";

import { browserTabFavicon } from "./browserTabIcons";
import { webPreviewUrl } from "./webPreviewAddress";

/**
 * Mirrors the desktop shell's per-(account, server) recently opened side-browser pages
 * (`raftDesktop.webPreview.tabs.list.recent`, #proj-workspace:#445).
 *
 * - Isolated by `(account, serverId)`: switching Server or signing out clears stale pages immediately;
 * - Monotonic connection guard drops late async responses from an earlier account or Server;
 * - Removing an item updates optimistically and confirms with the shell's returned list;
 * - On shells that predate `list.recent`, stays empty so the New Tab page degrades gracefully.
 */
interface BrowserRecentState {
  serverId: string | null;
  pages: readonly DesktopWebPreviewRecentPage[];
}

export const useBrowserRecentStore = create<BrowserRecentState>(() => ({ serverId: null, pages: [] }));

let shellRecent: DesktopWebPreviewRecentBridge | null = null;
let shellAccount: string | null = null;
let shellServerId: string | null = null;
let unsubscribeRecent: (() => void) | null = null;
let connection = 0;
let pendingRemovals = new Set<string>();

function recentKey(url: string): string {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

function applyRecentPages(serverId: string, raw: unknown): void {
  const sanitized = sanitizeRecentPages(raw);
  const pages = pendingRemovals.size === 0 ? sanitized : sanitized.filter((page) => !pendingRemovals.has(recentKey(page.url)));
  useBrowserRecentStore.setState({ serverId, pages });
}

function sanitizeRecentPages(value: unknown): DesktopWebPreviewRecentPage[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const pages: DesktopWebPreviewRecentPage[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const parsed = typeof item.url === "string" ? webPreviewUrl(item.url) : null;
    if (!parsed) continue;
    const url = recentKey(parsed.href);
    if (seen.has(url)) continue;
    const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0;
    const title = typeof item.title === "string" ? item.title : "";
    const appOrigin = typeof item.appOrigin === "string" && item.appOrigin === parsed.origin ? item.appOrigin : undefined;
    const favicon = appOrigin ? undefined : browserTabFavicon(item.favicon) ?? undefined;
    seen.add(url);
    pages.push({
      url,
      title,
      ...(favicon ? { favicon } : null),
      ...(appOrigin ? { appOrigin } : null),
      at,
    });
  }
  return pages;
}

/**
 * Connects this store to `recent` for `(account, serverId)`. Calling again with the same triple is a no-op;
 * null account, null serverId, or an older shell without `recent` clears the store.
 */
export function mirrorBrowserRecent(
  recent: DesktopWebPreviewRecentBridge | null,
  account: string | null,
  serverId: string | null,
): void {
  const next = recent && account && serverId ? recent : null;
  const nextAccount = next ? account : null;
  const nextServerId = next ? serverId : null;
  if (next === shellRecent && nextAccount === shellAccount && nextServerId === shellServerId) return;
  unsubscribeRecent?.();
  unsubscribeRecent = null;
  connection += 1;
  pendingRemovals = new Set();
  shellRecent = next;
  shellAccount = nextAccount;
  shellServerId = nextServerId;
  useBrowserRecentStore.setState({ serverId: nextServerId, pages: [] });
  if (!next || !nextServerId) return;
  const from = connection;
  unsubscribeRecent = next.onChange((update) => {
    if (from !== connection || !update || update.serverId !== nextServerId) return;
    applyRecentPages(nextServerId, update.pages);
  });
  void next.get(nextServerId).then((pages) => {
    if (from !== connection) return;
    applyRecentPages(nextServerId, pages);
  }, () => {});
}

/** Removes `url` from the current Server's recent list (optimistically, then confirmed by the shell). */
export function removeRecentBrowserPage(url: string): void {
  const key = recentKey(url);
  useBrowserRecentStore.setState((state) => ({
    ...state,
    pages: state.pages.filter((page) => recentKey(page.url) !== key),
  }));
  const recent = shellRecent;
  const serverId = shellServerId;
  if (!recent || !serverId) return;
  const from = connection;
  pendingRemovals.add(key);
  void recent.remove(serverId, key).then((pages) => {
    if (from !== connection) return;
    pendingRemovals.delete(key);
    applyRecentPages(serverId, pages);
  }, () => {
    if (from === connection) pendingRemovals.delete(key);
  });
}

/** Resets all state and subscriptions (for tests). */
export function resetBrowserRecentForTests(): void {
  unsubscribeRecent?.();
  unsubscribeRecent = null;
  connection += 1;
  pendingRemovals = new Set();
  shellRecent = null;
  shellAccount = null;
  shellServerId = null;
  useBrowserRecentStore.setState({ serverId: null, pages: [] });
}
