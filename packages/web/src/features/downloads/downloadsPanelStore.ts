// The Downloads panel's state (#triage:#786): whether it is open, and its rows while it is. Raft Desktop keeps the
// downloads (main/appDownloads.ts, kept across restarts); the panel asks for them when it opens (list) and follows
// their changes while open (onEntries). On a desktop that predates the panel (no list), nothing opens it.
import { useSyncExternalStore } from "react";
import type { DesktopDownloadEntriesChange, DesktopDownloadEntry, DesktopDownloadKey, DesktopDownloadSettingsBridge } from "@botiverse/raft-shared";
import { desktopDownloads } from "../../utils/desktopDownloads";

/** Whether this desktop has a Downloads panel (raftDesktop.downloads.list and onEntries). */
export function downloadsPanelAvailable(): boolean {
  const downloads = desktopDownloads();
  return typeof downloads?.list === "function" && typeof downloads.onEntries === "function";
}

/** Settings › Downloads' bridge, or null (a browser, the phone app, a desktop that predates it). */
export function downloadSettingsBridge(): DesktopDownloadSettingsBridge | null {
  const settings = desktopDownloads()?.settings;
  return settings && typeof settings.get === "function" && typeof settings.chooseFolder === "function" ? settings : null;
}

interface PanelState {
  open: boolean;
  /** Newest first; null until the first list answers. */
  entries: readonly DesktopDownloadEntry[] | null;
}

let state: PanelState = { open: false, entries: null };
const listeners = new Set<() => void>();
const set = (next: PanelState) => {
  state = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useDownloadsPanel(): PanelState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

let unsubscribe: (() => void) | null = null;

/** `entries` with `change` applied: a changed row in its place, a new one first, removed ones gone. */
export function applyEntriesChange(entries: readonly DesktopDownloadEntry[], change: DesktopDownloadEntriesChange): DesktopDownloadEntry[] {
  const removed = new Set(change.removed ?? []);
  let next = entries.filter((entry) => !removed.has(entry.id));
  for (const entry of change.entries ?? []) {
    const at = next.findIndex((each) => each.id === entry.id);
    if (at >= 0) next = [...next.slice(0, at), entry, ...next.slice(at + 1)];
    else next = [entry, ...next];
  }
  return next;
}

/** Opens the panel (View › Downloads, ⌘⇧J, the Downloaded toast, the quit prompt's Wait for Downloads). */
export function openDownloadsPanel(): void {
  const downloads = desktopDownloads();
  if (!downloads?.list || !downloads.onEntries) return;
  if (state.open) return;
  set({ open: true, entries: null });
  // A change that comes before the list answered is older than the list (main answers in order on one channel), so
  // the list has it already: only later ones are applied.
  unsubscribe = downloads.onEntries((change) => {
    if (!state.open || state.entries === null) return;
    set({ ...state, entries: applyEntriesChange(state.entries, change) });
  });
  void downloads.list().then(
    (entries) => (Array.isArray(entries) ? entries : []),
    () => [],
  ).then((entries) => {
    if (!state.open) return;
    set({ ...state, entries });
  });
}

export function closeDownloadsPanel(): void {
  unsubscribe?.();
  unsubscribe = null;
  if (state.open) set({ open: false, entries: null });
}

/** The attachment a download saved, from its key (`attachment:<id>`): Retry downloads it again. */
export function attachmentIdOfKey(key: DesktopDownloadKey | undefined): string | null {
  if (!key?.startsWith("attachment:")) return null;
  const id = key.slice("attachment:".length);
  return id ? id : null;
}

/** Tests only. */
export function resetDownloadsPanelForTest(): void {
  closeDownloadsPanel();
  set({ open: false, entries: null });
}
