// Saving a file the person asked for (#proj-desktop:#55). In Raft Desktop the app saves it itself, into the
// Downloads folder (raftDesktop.downloads, apps/desktop/src/main/appDownloads.ts): an attachment's signed storage URL
// is cross-origin to the app's page, so an `<a download>` of it is a navigation, which the desktop used to hand to the
// system browser. In a browser, the phone app and a desktop that predates the bridge, the `<a download>` stays.
//
// While a download runs, the button that started it shows its loading state (useDownloadInFlight); on desktop that
// lasts until the file is saved. When it ends, DesktopDownloadToasts says so (Kirby's design, #proj-desktop:#55).
//
// The download center (#triage:#786): on a desktop that tells its progress, the button shows how far it has got
// (useDownloadProgress: a ring with its percentage) and a press cancels it (cancelDownload). Once saved, and while
// the file is still where main saved it, the card offers Open / Show in folder instead of Download
// (useSavedDownload: main finds it by the key the web named it with and checks the file; the web never sees a path).
import { useEffect, useSyncExternalStore } from "react";
import { createIntl, createIntlCache } from "react-intl";
import type { DesktopDownloadId, DesktopDownloadKey, DesktopDownloadPhase, DesktopDownloadState, DesktopDownloadsBridge, DesktopSavedDownload } from "@botiverse/raft-shared";
import { DEFAULT_LOCALE } from "../i18n/locale";
import { shownLocaleMessages } from "../i18n/messages";
import { showToast } from "../components/toastBridge";
import { getDesktopBridge } from "./desktopBridge";

/** The desktop app's in-app downloads, or null (a browser, the phone app, a desktop that predates them). */
export function desktopDownloads(): DesktopDownloadsBridge | null {
  const downloads = getDesktopBridge()?.downloads;
  return downloads && typeof downloads.start === "function" && typeof downloads.onState === "function" ? downloads : null;
}

// --- which downloads are running, by the key of what they save (`attachment:<id>`) ---

const inFlight = new Set<string>();
const inFlightListeners = new Set<() => void>();
const subscribeInFlight = (listener: () => void) => {
  inFlightListeners.add(listener);
  return () => inFlightListeners.delete(listener);
};
const changed = () => {
  for (const listener of inFlightListeners) listener();
};

/** Whether the download of `key` is running: its button shows its loading state meanwhile. */
export function useDownloadInFlight(key: string | null): boolean {
  return useSyncExternalStore(subscribeInFlight, () => (key !== null && inFlight.has(key)), () => false);
}

export function isDownloadInFlight(key: string): boolean {
  return inFlight.has(key);
}

/**
 * Runs the download of `key` unless it is running already (a second press while the first runs does nothing):
 * marked in flight until `run` settles.
 */
export async function runDownload(key: string, run: () => Promise<void>): Promise<void> {
  if (inFlight.has(key)) return;
  inFlight.add(key);
  changed();
  try {
    await run();
  } finally {
    inFlight.delete(key);
    changed();
  }
}

// --- how far the desktop's downloads of a key have got, and the ones saved (#triage:#786) ---

/**
 * A running desktop download of a key: its `fraction` (0–1) once its size is known; `cancellable` once main has told
 * its first progress (main holds a record to cancel only once the download began, not when start() answered).
 */
export interface DownloadProgress {
  fraction: number | null;
  cancellable: boolean;
}

interface Running {
  id: DesktopDownloadId;
  progress: DownloadProgress;
}

const running = new Map<string, Running>();
/** Per key: what main found saved (null: nothing there); absent: not asked yet, or to ask again. */
const saved = new Map<string, DesktopSavedDownload | null>();
const asking = new Set<string>();
const watchers = new Map<DesktopDownloadKey, number>();
const keyListeners = new Set<() => void>();
const subscribeKeys = (listener: () => void) => {
  keyListeners.add(listener);
  return () => keyListeners.delete(listener);
};
const keysChanged = () => {
  for (const listener of keyListeners) listener();
};

function progressOf(state: DesktopDownloadState, cancellable: boolean): DownloadProgress {
  const fraction = state.totalBytes > 0 ? Math.min(1, Math.max(0, state.receivedBytes / state.totalBytes)) : null;
  return { fraction, cancellable };
}

/** How far the desktop's download of `key` has got, or null when none runs there (or the shell doesn't say). */
export function downloadProgressOf(key: string | null): DownloadProgress | null {
  return key === null ? null : running.get(key)?.progress ?? null;
}

export function useDownloadProgress(key: string | null): DownloadProgress | null {
  return useSyncExternalStore(subscribeKeys, () => downloadProgressOf(key), () => null);
}

/** Cancels the desktop's running download of `key` (main removes what it wrote). False when it can't. */
export function cancelDownload(key: string): boolean {
  const entry = running.get(key);
  const cancel = desktopDownloads()?.cancel;
  if (!entry?.progress.cancellable || typeof cancel !== "function") return false;
  cancel(entry.id);
  return true;
}

function askSaved(key: DesktopDownloadKey): void {
  const findSaved = desktopDownloads()?.findSaved;
  if (typeof findSaved !== "function" || asking.has(key)) return;
  asking.add(key);
  void findSaved(key).then(
    (found) => found ?? null,
    () => null,
  ).then((found) => {
    asking.delete(key);
    saved.set(key, found && typeof found.id === "string" ? found : null);
    keysChanged();
  });
}

/** Every saved file the cards show is checked again: the person may have moved or deleted it meanwhile. */
function recheckSaved(): void {
  for (const key of watchers.keys()) askSaved(key);
}

let focusListening = false;
function listenForFocus(): void {
  if (focusListening || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  focusListening = true;
  window.addEventListener("focus", recheckSaved);
}

/**
 * The finished download of `key` whose file is still on this machine, or null: the card then offers Open / Show in
 * folder. Asked of main once per key while a card shows it, and again when the window comes back to the front.
 */
export function useSavedDownload(key: DesktopDownloadKey | null): DesktopSavedDownload | null {
  useEffect(() => {
    if (key === null || typeof desktopDownloads()?.findSaved !== "function") return;
    listenForFocus();
    watchers.set(key, (watchers.get(key) ?? 0) + 1);
    if (!saved.has(key)) askSaved(key);
    return () => {
      const count = (watchers.get(key) ?? 1) - 1;
      if (count > 0) {
        watchers.set(key, count);
        return;
      }
      // No card shows it: forgotten, so the next one to show it asks main again (the file may have gone meanwhile).
      watchers.delete(key);
      saved.delete(key);
    };
  }, [key]);
  return useSyncExternalStore(subscribeKeys, () => savedDownloadOf(key), () => null);
}

/** What main last said is saved for `key` (useSavedDownload), or null. */
export function savedDownloadOf(key: string | null): DesktopSavedDownload | null {
  return key === null ? null : saved.get(key) ?? null;
}

/** Asks main again whether `key` is saved (the hook does this itself on mount and when the window comes back). */
export function refreshSavedDownload(key: DesktopDownloadKey): void {
  askSaved(key);
}

/** Opens the saved file of `key`; when main won't (it is gone), the card goes back to Download. */
export async function openSavedDownload(key: DesktopDownloadKey): Promise<void> {
  const found = saved.get(key);
  const downloads = desktopDownloads();
  if (!found || !downloads) return;
  let opened = false;
  try {
    opened = await downloads.open(found.id);
  } catch {
    opened = false;
  }
  if (!opened) askSaved(key);
}

// --- Show in folder (#customer-support:#294) ---

const revealIntlCache = createIntlCache();

/**
 * Every Show in folder / Show in Finder (the Downloads panel, a download's toast, a card's saved file): main shows the
 * file (on macOS Finder comes to the front), and when it can't, the click is not silent: "This file was moved or
 * deleted" (a warning toast), or "Couldn't show this file" (an error toast). A shell that predates `reveal` doesn't
 * answer: its showInFolder, saying nothing, as before.
 */
export async function revealDownload(downloads: Pick<DesktopDownloadsBridge, "showInFolder" | "reveal">, id: DesktopDownloadId): Promise<void> {
  if (typeof downloads.reveal !== "function") {
    downloads.showInFolder(id);
    return;
  }
  let result: string;
  try {
    result = await downloads.reveal(id);
  } catch {
    result = "failed";
  }
  if (result === "shown") return;
  const { locale, messages } = shownLocaleMessages();
  const intl = createIntl({ locale, defaultLocale: DEFAULT_LOCALE, messages }, revealIntlCache);
  const missing = result === "missing";
  showToast({
    type: missing ? "warning" : "error",
    title: intl.formatMessage({ id: missing ? "desktop.download.revealMissing" : "desktop.download.revealFailed" }),
  });
}

/** Shows the saved file of `key` in its folder (main checks it is still there; when it isn't, the card goes back to Download). */
export async function showSavedDownloadInFolder(key: DesktopDownloadKey): Promise<void> {
  const found = saved.get(key);
  const downloads = desktopDownloads();
  if (!found || !downloads) return;
  await revealDownload(downloads, found.id);
  askSaved(key);
}

// --- the desktop's downloads, by id ---

interface Waiter {
  settle(phase: DesktopDownloadPhase): void;
  retry: () => void;
  key: DesktopDownloadKey | null;
}

const waiters = new Map<DesktopDownloadId, Waiter>();
/** Downloads that ended before their start() answered (kept briefly, so the waiter still settles). */
const endedEarly = new Map<DesktopDownloadId, DesktopDownloadPhase>();
const ENDED_EARLY_LIMIT = 50;

/**
 * Called with each state main reports (DesktopDownloadToasts): an ended download settles whoever waits for it.
 * Answers how to try it again, when the web started it (a blob an Artifact saved has none).
 */
export function noteDesktopDownloadState(state: DesktopDownloadState): (() => void) | null {
  if (state.phase === "progressing") {
    const waiter = waiters.get(state.id);
    if (waiter?.key) {
      running.set(waiter.key, { id: state.id, progress: progressOf(state, typeof desktopDownloads()?.cancel === "function") });
      keysChanged();
    }
    return waiter?.retry ?? null;
  }
  const waiter = waiters.get(state.id);
  if (waiter?.key) {
    if (running.get(waiter.key)?.id === state.id) running.delete(waiter.key);
    if (state.phase === "completed") saved.set(waiter.key, { id: state.id, filename: state.filename, openable: state.openable });
    keysChanged();
  }
  if (!waiter) {
    endedEarly.set(state.id, state.phase);
    if (endedEarly.size > ENDED_EARLY_LIMIT) endedEarly.delete(endedEarly.keys().next().value!);
    return null;
  }
  waiters.delete(state.id);
  waiter.settle(state.phase);
  return waiter.retry;
}

/**
 * Has the desktop app save `url` (a Raft file's address) into the Downloads folder. Resolves with how it ended, or
 * null when there is no desktop to do it or it refused the address: the caller then saves it the browser's way.
 * `retry` is what the failed toast's Try again does.
 */
export async function saveUrlInDesktop(url: string, filename: string, retry: () => void, key: DesktopDownloadKey | null = null): Promise<DesktopDownloadPhase | null> {
  const downloads = desktopDownloads();
  if (!downloads) return null;
  let id: DesktopDownloadId | null;
  try {
    // `key` names what it saves, for main to find it again (findSaved); a shell that predates it ignores it.
    id = await downloads.start(key === null ? { url, filename } : { url, filename, key });
  } catch {
    return null;
  }
  if (!id) return null;
  const early = endedEarly.get(id);
  if (early) {
    endedEarly.delete(id);
    if (key !== null && early === "completed") askSaved(key);
    return early;
  }
  const started = id;
  if (key !== null) {
    // Main took it: the spinner shows until main tells its progress, which also makes a press cancel it.
    running.set(key, { id: started, progress: { fraction: null, cancellable: false } });
    keysChanged();
  }
  return new Promise<DesktopDownloadPhase>((resolve) => {
    waiters.set(started, { settle: resolve, retry, key });
  });
}

/** The browser's way: an `<a download>` of `href` (cross-origin: the browser decides whether to save or show it). */
export function clickDownloadLink(href: string, filename: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Saves the file at `href` as `filename`: in-app on desktop (resolves once it is saved, or failed: the toast says
 * which), otherwise the browser's `<a download>`.
 */
export async function saveUrl(href: string, filename: string, retry: () => void, key: DesktopDownloadKey | null = null): Promise<void> {
  const phase = await saveUrlInDesktop(href, filename, retry, key);
  if (phase === null) clickDownloadLink(href, filename);
}

/** Tests only. */
export function resetDesktopDownloadsForTest(): void {
  inFlight.clear();
  waiters.clear();
  endedEarly.clear();
  running.clear();
  saved.clear();
  asking.clear();
  watchers.clear();
  changed();
  keysChanged();
}
