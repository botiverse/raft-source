// Saving a file the person asked for (#proj-desktop:#55). In Raft Desktop the app saves it itself, into the
// Downloads folder (raftDesktop.downloads, apps/desktop/src/main/appDownloads.ts): an attachment's signed storage URL
// is cross-origin to the app's page, so an `<a download>` of it is a navigation, which the desktop used to hand to the
// system browser. In a browser, the phone app and a desktop that predates the bridge, the `<a download>` stays.
//
// While a download runs, the button that started it shows its loading state (useDownloadInFlight); on desktop that
// lasts until the file is saved. When it ends, DesktopDownloadToasts says so (Kirby's design, #proj-desktop:#55).
import { useSyncExternalStore } from "react";
import type { DesktopDownloadId, DesktopDownloadPhase, DesktopDownloadState, DesktopDownloadsBridge } from "@botiverse/raft-shared";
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

// --- the desktop's downloads, by id ---

interface Waiter {
  settle(phase: DesktopDownloadPhase): void;
  retry: () => void;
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
  if (state.phase === "progressing") return waiters.get(state.id)?.retry ?? null;
  const waiter = waiters.get(state.id);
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
export async function saveUrlInDesktop(url: string, filename: string, retry: () => void): Promise<DesktopDownloadPhase | null> {
  const downloads = desktopDownloads();
  if (!downloads) return null;
  let id: DesktopDownloadId | null;
  try {
    id = await downloads.start({ url, filename });
  } catch {
    return null;
  }
  if (!id) return null;
  const early = endedEarly.get(id);
  if (early) {
    endedEarly.delete(id);
    return early;
  }
  const started = id;
  return new Promise<DesktopDownloadPhase>((resolve) => {
    waiters.set(started, { settle: resolve, retry });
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
export async function saveUrl(href: string, filename: string, retry: () => void): Promise<void> {
  const phase = await saveUrlInDesktop(href, filename, retry);
  if (phase === null) clickDownloadLink(href, filename);
}

/** Tests only. */
export function resetDesktopDownloadsForTest(): void {
  inFlight.clear();
  waiters.clear();
  endedEarly.clear();
  changed();
}
