import { useSyncExternalStore } from "react";

/**
 * Whether a web link (in a message, on a card, on an App's page, out of an App) opens in Raft or in the system
 * browser, in Raft Desktop (Settings › Appearance › How web links open; asked once, on the first such click:
 * features/webPreview/WebLinkChoiceDialog). Read only through the one link decision's rule (routeShellLink: the
 * decision itself, pageLinkOpener decideWebLinkOpen, and the ↗ that shows its answer, webLinkOpen opensInRaft;
 * #proj-workspace:#506), never by layout. Only where the desktop web preview view is (a shell with
 * raftDesktop.webPreview); a browser tab never reads it. Kept on this device only.
 *
 * - `beside`: in Raft (the stored value keeps its first name: a workspace tab
 *   with workspace tabs on, else beside the conversation).
 * - `browser`: in the system browser, as before.
 * - null: not chosen yet; the first click asks.
 */
export type WebLinkOpenPreference = "beside" | "browser";

export const WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY = "raft_web_link_open_preference";

const listeners = new Set<() => void>();

function parse(value: string | null): WebLinkOpenPreference | null {
  return value === "beside" || value === "browser" ? value : null;
}

export function readWebLinkOpenPreference(): WebLinkOpenPreference | null {
  try {
    return parse(window.localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeWebLinkOpenPreference(preference: WebLinkOpenPreference | null): void {
  try {
    if (preference === null) window.localStorage.removeItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY);
    else window.localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, preference);
  } catch {
    // Storage blocked: nothing is remembered and the next click asks again.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useWebLinkOpenPreference(): WebLinkOpenPreference | null {
  return useSyncExternalStore(subscribe, readWebLinkOpenPreference, () => null);
}
