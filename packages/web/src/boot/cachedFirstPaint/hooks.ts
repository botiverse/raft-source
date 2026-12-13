// The cached first paint's entry points for the stores (#proj-desktop:#72): a leaf module, so messageStore and the
// local tables' persistence can call it without importing the auth, server and channel stores (an import cycle).
// index.ts registers the page's instance at boot (startCachedFirstPaint); before that, or in a browser:
// - a landed page is not noted (nothing is written: safe);
// - a forget still deletes the person's rows and destroys their key, without the instance.

import { getDesktopBridge } from "../../utils/desktopBridge";
import { clientPlatformHint } from "../../utils/clientPlatformHint";
import { RUNTIME_API_BASE } from "../../runtimeEndpoints";
import type { CachedFirstPaint } from "./shadow";
import { indexedDbCachedFirstPaintStore } from "./store";

type PageSink = (channelId: string, rows: readonly unknown[], hasMore: boolean, historyLimited: boolean) => void;

let registered: CachedFirstPaint | null = null;
let pageSink: PageSink | null = null;

export function cachedFirstPaintOnDesktop(): boolean {
  return clientPlatformHint() === "desktop_app";
}

/** The environment a key and its rows belong to: the API's origin. */
export function cachedFirstPaintEnvironmentId(): string {
  try {
    return new URL(RUNTIME_API_BASE, globalThis.location?.href).origin;
  } catch {
    return String(RUNTIME_API_BASE);
  }
}

/** index.ts, at boot. */
export function registerCachedFirstPaint(instance: CachedFirstPaint, sink: PageSink): void {
  registered = instance;
  pageSink = sink;
}

/**
 * messageStore's latest-page loader, with the rows exactly as the server answered them, before it writes the
 * store: the only way rows reach the cache.
 */
export function noteCachedFirstPaintPage(channelId: string, rows: readonly unknown[], hasMore: boolean, historyLimited: boolean): void {
  try {
    pageSink?.(channelId, rows, hasMore, historyLimited);
  } catch {
    // The cache must never affect the page.
  }
}

/** forgetLocalUser: sign-out, 401, refresh refused, another person. Deletes the person's rows and destroys the key. */
export function forgetCachedFirstPaint(userId: string): void {
  if (!cachedFirstPaintOnDesktop()) return;
  const bridge = getDesktopBridge()?.cachedFirstPaint;
  if (!bridge) return;
  if (registered) {
    void registered.forget(userId).catch(() => {});
    return;
  }
  const store = indexedDbCachedFirstPaintStore();
  void store
    .exists()
    .then((exists) => (exists ? store.deletePrincipal(userId) : undefined))
    .catch(() => {})
    .then(() => bridge.destroyKey(cachedFirstPaintEnvironmentId(), userId))
    .catch(() => {});
}

/** Test seam. */
export function __resetCachedFirstPaintHooksForTest(): void {
  registered = null;
  pageSink = null;
}
