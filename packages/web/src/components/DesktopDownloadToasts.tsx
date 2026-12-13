import { useEffect } from "react";
import type { IntlShape } from "react-intl";
import { useIntl } from "react-intl";
import type { MessageId } from "../i18n/messages/en";
import type { DesktopDownloadId, DesktopDownloadState, DesktopDownloadsBridge } from "@botiverse/raft-shared";
import { getDesktopBridge } from "../utils/desktopBridge";
import { desktopDownloads, noteDesktopDownloadState } from "../utils/desktopDownloads";
import { closeToast, isOtherToastShowing, showToast, updateToast } from "./toastBridge";
import { downloadsPanelAvailable, openDownloadsPanel } from "../features/downloads/downloadsPanelStore";

// How Raft Desktop says what happens to a download it saves itself.
//
// The app's own (Kirby's design, #proj-desktop:#55): no toast while it runs (the button that started it shows its
// loading state, the Dock its progress). Done: "Downloaded {file}" with one action, Show in Finder (Show in folder
// elsewhere), and the file's name opens it. Failed: "Couldn't download {file}" with Try again when the web started it.
// Cancelled: nothing.
//
// A built-in browser page's (`source: "browser"`, #proj-desktop:#58, Kirby's and Tenny's review): no Raft button
// started it, and a site may stream a file of any size, so its toast shows while it runs and never times out then:
// "Downloading {file}" with Cancel, "3.2 MB / 10 MB" and a bar when its size is known, an indeterminate bar alone
// when not. When it ends, that same toast becomes its result (done, failed, or "Cancelled" for 2 s), never a second
// one. One refused for coming too soon says why, with Download in browser for an http(s) address. Several at once
// are one toast each, under the provider's rule (one shows at a time, a newer one replaces): a running one replaced
// comes back once nothing else shows, so its Cancel stays in reach. Another download's result doesn't cover a running
// one's toast: it waits until that toast is gone (its own result closed, or the person closed it).

type ShownToast = Parameters<typeof showToast>[0];

/** How long "Cancelled" stays (Kirby's design, #proj-desktop:#58). */
export const DOWNLOAD_CANCELLED_TOAST_MS = 2_000;

/** The Show in Finder action's message by platform (raftDesktop.platform). */
export function showInFolderMessageId(platform: string | undefined): MessageId {
  if (platform === "darwin") return "desktop.download.showInFinder";
  if (platform === "win32") return "desktop.download.showInExplorer";
  return "desktop.download.showInFolder";
}

/** A download's size as people read it: `512 B`, `3.2 MB`, `10 MB` (1024-based, at most one decimal). */
export function downloadSizeText(bytes: number, formatMessage: IntlShape["formatMessage"], formatNumber: IntlShape["formatNumber"]): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return formatMessage({ id: "common.fileSize.zeroBytes" });
  if (bytes < 1024) return formatMessage({ id: "common.fileSize.bytes" }, { value: formatNumber(bytes) });
  const units: MessageId[] = ["common.fileSize.kb", "common.fileSize.mb", "common.fileSize.gb"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return formatMessage({ id: units[unit]! }, { value: formatNumber(value, { maximumFractionDigits: 1 }) });
}

/** The toast for a download's state, or null (the app's own still running; cancelled, unless its toast shows). */
export function desktopDownloadToast(
  state: DesktopDownloadState,
  options: {
    platform: string | undefined;
    formatMessage: IntlShape["formatMessage"];
    /** For the running size, in the app's locale. */
    formatNumber: IntlShape["formatNumber"];
    downloads: Pick<DesktopDownloadsBridge, "open" | "showInFolder" | "cancel" | "openInBrowser">;
    retry: (() => void) | null;
    /** Closes this toast (its action or its file link was pressed). */
    close: () => void;
  },
): ShownToast | null {
  const { formatMessage, formatNumber, downloads, close } = options;
  const file = state.filename;
  const browser = state.source === "browser";
  if (state.phase === "progressing") {
    if (!browser) return null;
    const title = formatMessage({ id: "desktop.download.downloading" }, { file });
    const known = state.totalBytes > 0;
    const value = known ? Math.min(100, Math.max(0, (state.receivedBytes / state.totalBytes) * 100)) : null;
    const cancel = downloads.cancel;
    return {
      type: "info",
      title,
      ...(known ? {
        description: formatMessage({ id: "desktop.download.progress" }, {
          received: downloadSizeText(Math.min(state.receivedBytes, state.totalBytes), formatMessage, formatNumber),
          total: downloadSizeText(state.totalBytes, formatMessage, formatNumber),
        }),
      } : {}),
      // Never closes by itself while it runs: a site's endless file stays in sight, with its Cancel.
      timeout: 0,
      data: { intent: "download", progress: { value, label: title } },
      // Main ends it and says so (cancelled), which this toast then shows.
      ...(cancel ? { actionProps: { children: formatMessage({ id: "desktop.download.cancel" }), onClick: () => cancel(state.id) } } : {}),
    };
  }
  if (state.phase === "completed") {
    const open = state.openable ? () => {
      close();
      void downloads.open(state.id);
    } : undefined;
    // The Downloads panel (#triage:#786), where every download is: a link under the text, on a desktop that has it.
    const moreLink = downloadsPanelAvailable() ? {
      label: formatMessage({ id: "desktop.download.viewAll" }),
      onClick: () => {
        close();
        openDownloadsPanel();
      },
    } : undefined;
    return {
      type: "success",
      title: formatMessage({ id: "desktop.download.done" }, { file }),
      data: { fileTitle: { messageId: "desktop.download.done", file, ...(open ? { open } : {}) }, ...(moreLink ? { moreLink } : {}) },
      actionProps: {
        children: formatMessage({ id: showInFolderMessageId(options.platform) }),
        onClick: () => {
          close();
          downloads.showInFolder(state.id);
        },
      },
    };
  }
  if (state.phase === "failed" && state.reason === "rate") {
    const openInBrowser = state.inBrowser ? downloads.openInBrowser : undefined;
    return {
      type: "warning",
      title: formatMessage({ id: "desktop.download.tooFrequent" }, { file }),
      ...(openInBrowser ? {
        actionProps: {
          children: formatMessage({ id: "desktop.download.inBrowser" }),
          onClick: () => {
            close();
            openInBrowser(state.id);
          },
        },
      } : {}),
    };
  }
  if (state.phase === "failed") {
    const retry = options.retry;
    return {
      type: "error",
      title: formatMessage({ id: "desktop.download.failed" }, { file }),
      ...(retry ? { actionProps: { children: formatMessage({ id: "desktop.download.retry" }), onClick: () => { close(); retry(); } } } : {}),
    };
  }
  if (state.phase === "cancelled" && browser) {
    return { type: "info", title: formatMessage({ id: "desktop.download.cancelled" }, { file }), timeout: DOWNLOAD_CANCELLED_TOAST_MS };
  }
  return null;
}

interface DownloadToast {
  toastId: string | null;
  /** Its toast shows now (not closed by its timeout, a swipe, Esc, an action, or a newer toast). */
  open: boolean;
  /** Its toast was closed by a newer one, not by the person: it comes back once nothing else shows. */
  replaced: boolean;
  /** Marks it `replaced`; one function per entry, so a change in place keeps the same callback. */
  onReplaced: () => void;
}

/**
 * Shows each state main reports as its download's toast: one toast per download, changed in place as it runs and
 * ends (DesktopDownloadToasts; tests drive it directly).
 */
export function createDesktopDownloadToaster(options: {
  platform: string | undefined;
  formatMessage: IntlShape["formatMessage"];
  formatNumber: IntlShape["formatNumber"];
  downloads: Pick<DesktopDownloadsBridge, "open" | "showInFolder" | "cancel" | "openInBrowser">;
}): (state: DesktopDownloadState) => void {
  const shown = new Map<DesktopDownloadId, DownloadToast>();
  /** Results waiting for a running download's toast to go, oldest first (each with its own toast's entry). */
  const held: Array<{ entry: DownloadToast; toast: ShownToast }> = [];
  const runningToastShows = () => [...shown.values()].some((each) => each.open);
  /**
   * `toast` with its entry's `onReplaced` in its data. Every show and every change in place carries it: updateToast
   * replaces the whole `data`, and a toast whose data lost it could no longer learn it was replaced, so its `onClose`
   * would read a newer toast as the person closing it and keep a running download's Cancel away (Tenny's review).
   */
  const withReplaced = (entry: DownloadToast, toast: ShownToast): ShownToast => ({
    ...toast,
    data: { ...toast.data, onReplaced: entry.onReplaced },
  });
  const present = (entry: DownloadToast, toast: ShownToast, onShownClose?: () => void) => {
    entry.replaced = false;
    entry.toastId = showToast({
      ...withReplaced(entry, toast),
      onClose: () => {
        entry.open = false;
        // Replaced by a newer toast: that one shows now; a held result waits for the next state.
        if (!entry.replaced) onShownClose?.();
      },
    });
    entry.open = entry.toastId !== null;
  };
  /** Shows the oldest held result once no running download's toast and nothing else shows (`closing`: ours, now going). */
  const showHeld = (closing: string | null) => {
    if (held.length === 0 || runningToastShows() || isOtherToastShowing(closing)) return;
    const next = held.shift()!;
    present(next.entry, next.toast, () => showHeld(next.entry.toastId));
  };
  const newEntry = (): DownloadToast => {
    const entry: DownloadToast = { toastId: null, open: false, replaced: false, onReplaced: () => { entry.replaced = true; } };
    return entry;
  };
  return (state) => {
    const retry = noteDesktopDownloadState(state);
    const known = shown.get(state.id);
    const entry: DownloadToast = known ?? newEntry();
    const running = state.phase === "progressing";
    if (!running) shown.delete(state.id);
    const toast = desktopDownloadToast(state, { ...options, retry, close: () => closeToast(entry.toastId) });
    if (!toast) return;
    if (entry.open) {
      updateToast(entry.toastId, withReplaced(entry, toast));
      return;
    }
    if (known && running) {
      // Closed while it runs: by the person (swipe, Esc), it stays closed until it ends; by a newer toast, it comes
      // back once that one is gone.
      if (!entry.replaced || isOtherToastShowing(null)) {
        showHeld(null);
        return;
      }
    }
    // Cancelled with no toast of its own showing: nothing to say (the person didn't press its Cancel here).
    if (state.phase === "cancelled") return;
    if (!running && runningToastShows()) {
      // Another download's result never covers a running one's toast (and its Cancel, Tenny's review): it shows once
      // that toast is gone (its own result closed, or the person closed it).
      held.push({ entry, toast });
      return;
    }
    present(entry, toast, () => showHeld(entry.toastId));
    if (running) shown.set(state.id, entry);
  };
}

/** Listens for the desktop's downloads while the app runs (AppProviders); renders nothing. */
export function DesktopDownloadToasts() {
  const { formatMessage, formatNumber } = useIntl();
  useEffect(() => {
    const downloads = desktopDownloads();
    if (!downloads) return;
    const platform = getDesktopBridge()?.platform;
    return downloads.onState(createDesktopDownloadToaster({ platform, formatMessage, formatNumber, downloads }));
  }, [formatMessage, formatNumber]);
  return null;
}
