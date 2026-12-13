// The web half of one page per server in Raft Desktop's main window
// (DesktopServerViewsBridge, #proj-desktop:#35).
//
// Absent (`null`) everywhere else — browsers, the phone app, older Desktop
// builds, and Desktop launches it is off for (the person's
// desktop_server_views_v0 at the last launch, serverViewsFlag.ts) — so every
// caller keeps its existing single-page behaviour unchanged when absent.
//
// When present:
// - `serverId === null` is the window's own ("root") page: it adopts its first
//   server in place, reports its current server via `reportRootServer` at boot
//   (`null` until known) and on every change, and calls `signedOut()` whenever
//   the person logs out or switches accounts so main closes every secondary
//   server page and its small windows.
// - `serverId === "<id>"` is a secondary server page laid over the window: it
//   is permanently fixed to `<id>` from its first frame and never overwrites
//   `slock_last_server_slug` from background hydrations.
// - Switching to another server calls `activate(serverId, route?)`: omitting
//   `route` on pure workspace switches leaves an already-mounted server page on
//   whatever conversation, thread or side card it has open; passing `route` on
//   deep links, notifications and cross-server links navigates the target page
//   through `onNavigate`.

import type { DesktopServerViewsBridge, DesktopServerViewsFlagBridge } from "@botiverse/raft-shared";
import { placeFor } from "../hooks/placeMemory";
import { serverPersistence } from "../store/serverPersistenceRegistry";
import { getDesktopBridge } from "../utils/desktopBridge";

export interface ServerViewTarget {
  id: string;
  slug: string;
}

export function getServerViewsBridge(): DesktopServerViewsBridge | null {
  return getDesktopBridge()?.serverViews ?? null;
}

/**
 * The server id this page is permanently fixed to, or `null` on the root page
 * and when `serverViews` is off.
 */
export function getPinnedServerViewId(): string | null {
  const id = getServerViewsBridge()?.serverId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** True on an overlay server page (`serverViews.serverId !== null`). */
export function isSecondaryServerView(): boolean {
  return getPinnedServerViewId() !== null;
}

/** True on the window's own root page while `serverViews` is active. */
export function isRootServerView(): boolean {
  const views = getServerViewsBridge();
  return views !== null && views.serverId === null;
}

/**
 * Whether opening `targetServerId` should delegate to `serverViews.activate`
 * instead of switching this page's `current` server in place:
 * - Secondary page: fixed to `pinnedId`, so any other server delegates.
 * - Root page: adopts its initial server in place while `currentServerId` is
 *   `null`, and delegates once it already hosts another server.
 */
export function shouldActivateServerView(
  targetServerId: string,
  currentServerId: string | null,
): boolean {
  const views = getServerViewsBridge();
  if (!views) return false;
  const pinnedId = getPinnedServerViewId();
  if (pinnedId !== null) return targetServerId !== pinnedId;
  return currentServerId !== null && currentServerId !== targetServerId;
}

const SERVER_VIEW_MRU_STORAGE_KEY = "raft:server-views:mru:v1";
const PREWARM_INTENT_COOLDOWN_MS = 1_500;
const MAX_SERVER_VIEW_MRU = 12;
const prewarmAttemptedAt = new Map<string, number>();

export function __resetServerViewPrewarmForTest(): void {
  prewarmAttemptedAt.clear();
}

export function readServerViewMru(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SERVER_VIEW_MRU_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

export function recordServerViewVisit(serverId: string | null | undefined): void {
  if (!serverId || typeof localStorage === "undefined") return;
  try {
    const next = [serverId, ...readServerViewMru().filter((id) => id !== serverId)].slice(0, MAX_SERVER_VIEW_MRU);
    localStorage.setItem(SERVER_VIEW_MRU_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: MRU ordering falls back to the server list order.
  }
}

/**
 * Ask the desktop shell to bring `server`'s page to the front (creating it if
 * needed) and optionally navigate it to `route`. `initialRoute` applies only
 * when creating a cold view so an existing warm view keeps its route. Records
 * `server.slug` as the last-active workspace when handled so the next cold
 * launch starts there.
 */
export async function activateServerView(
  server: ServerViewTarget,
  route?: string,
  initialRoute?: string,
): Promise<boolean> {
  const views = getServerViewsBridge();
  if (!views) return false;
  try {
    const handled = initialRoute !== undefined
      ? await views.activate(server.id, route, initialRoute)
      : await views.activate(server.id, route);
    if (handled) {
      serverPersistence.writeLastServerSlug(server.slug);
      recordServerViewVisit(server.id);
    }
    return handled;
  } catch {
    return false;
  }
}

/**
 * Speculatively warm `server`'s desktop page behind the active view before a
 * click completes or shortly after startup. Never warms this page's own
 * server, and throttles repeated hover intents per server.
 */
export function prewarmServerView(
  server: ServerViewTarget,
  currentServerId: string | null,
  initialRoute?: string,
  kind: "intent" | "startup" = "intent",
): void {
  if (!shouldActivateServerView(server.id, currentServerId)) return;
  const views = getServerViewsBridge();
  if (!views?.prewarm) return;
  if (kind === "intent") {
    const now = Date.now();
    const last = prewarmAttemptedAt.get(server.id) ?? -Infinity;
    if (now - last < PREWARM_INTENT_COOLDOWN_MS) return;
    prewarmAttemptedAt.set(server.id, now);
  }
  try {
    views.prewarm(server.id, initialRoute ?? placeFor(server.slug), kind);
  } catch {
    // Speculative prewarm failures must not affect navigation.
  }
}

/**
 * The server this page currently owns (or is permanently pinned to on a
 * secondary server view), resolved against `servers` when available.
 */
export function resolveViewOwnServer<T extends ServerViewTarget>(
  servers: readonly T[],
  current: T | null,
): T | null {
  const pinnedId = getPinnedServerViewId();
  if (pinnedId !== null) return servers.find((s) => s.id === pinnedId) ?? null;
  return current ? (servers.find((s) => s.id === current.id) ?? current) : null;
}

/**
 * Switch to `server` via `serverViews.activate` when another page owns (or
 * should own) it, falling back to `navigateInPlace` when `serverViews` is off,
 * when `server` belongs to this page, or when the root page's `activate`
 * resolves `false`. A secondary page never falls back to mutating its own
 * server to a different server.
 */
export function switchOrNavigateServer({
  server,
  currentServerId,
  route,
  initialRoute,
  navigateInPlace,
  onDelegated,
}: {
  server: ServerViewTarget;
  currentServerId: string | null;
  route?: string;
  initialRoute?: string;
  navigateInPlace: () => void;
  onDelegated?: () => void;
}): void {
  if (!shouldActivateServerView(server.id, currentServerId)) {
    navigateInPlace();
    return;
  }
  void activateServerView(server, route, initialRoute).then((handled) => {
    if (handled) {
      onDelegated?.();
      return;
    }
    if (getPinnedServerViewId() === null) {
      navigateInPlace();
    } else {
      onDelegated?.();
    }
  });
}

/**
 * Enter `server` from a landing/dialog flow: activates `server`'s desktop view
 * (and returns this view to its own server when applicable), or switches
 * `current` and navigates in place when `server` belongs to this page.
 */
export function enterOrActivateServer({
  server,
  servers,
  current,
  route,
  replace = false,
  onEnterInPlace,
  navigate,
}: {
  server: ServerViewTarget;
  servers: readonly ServerViewTarget[];
  current: ServerViewTarget | null;
  route?: string;
  replace?: boolean;
  onEnterInPlace: () => void;
  navigate: (path: string, options?: { replace?: boolean }) => void;
}): void {
  const own = resolveViewOwnServer(servers, current);
  const targetPath = route ?? `/s/${encodeURIComponent(server.slug)}`;
  switchOrNavigateServer({
    server,
    currentServerId: own?.id ?? null,
    route: targetPath,
    navigateInPlace: () => {
      onEnterInPlace();
      navigate(targetPath, replace ? { replace: true } : undefined);
    },
    onDelegated: () => {
      if (own) navigate(placeFor(own.slug), { replace: true });
    },
  });
}

export function enterServerInState<T extends ServerViewTarget>(
  state: { servers: readonly T[]; current: T | null; setCurrent: (server: T) => void },
  server: T,
  navigate: (path: string, options?: { replace?: boolean }) => void,
  options?: { route?: string; replace?: boolean; afterSetCurrent?: () => void },
): void {
  enterOrActivateServer({
    server,
    servers: state.servers,
    current: state.current,
    route: options?.route,
    replace: options?.replace,
    onEnterInPlace: () => {
      state.setCurrent(server);
      options?.afterSetCurrent?.();
    },
    navigate,
  });
}

/**
 * The per-person switch for one page per server (serverViewsFlag.ts), present
 * on every page of a Desktop that reads it, whether or not this launch is on.
 */
export function getServerViewsFlagBridge(): DesktopServerViewsFlagBridge | null {
  const bridge = getDesktopBridge()?.serverViewsFlag;
  return bridge && typeof bridge.report === "function" && typeof bridge.clear === "function" ? bridge : null;
}

/**
 * The person signed out or switched account: the shell forgets their
 * desktop_server_views_v0 answer, so it never applies to whoever signs in
 * next. Any app page may send it. Safe no-op everywhere else.
 */
let serverViewsFlagClears = 0;
/** Counts clears, so an evaluation started before one never reports after it (serverViewsFlag.ts). */
export function serverViewsFlagClearCount(): number {
  return serverViewsFlagClears;
}

export function clearDesktopServerViewsFlag(): void {
  serverViewsFlagClears += 1;
  try {
    getServerViewsFlagBridge()?.clear();
  } catch {
    // The shell went away: nothing to clear.
  }
}

/**
 * Tell the desktop shell that the person signed out or switched accounts: the
 * kept desktop_server_views_v0 answer is forgotten (any page), and from the
 * root page every secondary server page (and its small windows) closes. Safe
 * no-op everywhere else.
 */
export function notifyRootServerSignedOut(): void {
  clearDesktopServerViewsFlag();
  const views = getServerViewsBridge();
  if (!views || views.serverId !== null) return;
  views.signedOut();
}
