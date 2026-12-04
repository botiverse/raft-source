import { useEffect } from "react";
import { useIntl } from "react-intl";
import type { DesktopDownloadId, DesktopDownloadState } from "@botiverse/raft-shared";

import { desktopDownloadToast } from "../src/components/DesktopDownloadToasts";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { closeToast, showToast } from "../src/components/toastBridge";

// In-app downloads (#proj-desktop:#55, Kirby's design): the toasts Raft Desktop shows when a download ends, from the
// states main reports. `design-notes.zip` already sits in Downloads twice, so this one is held as
// `design-notes (2).zip`: done says that name; failed says the name it was asked under, since nothing was saved.
// The toast stays up (no timeout) and the case waits past its fade-in, so it is shot settled.

export const DESKTOP_DOWNLOAD_TOAST_CASE_IDS = [
  "components.desktop.download-toast.failed",
  "components.desktop.download-toast.done",
  // A built-in browser page's download (#proj-desktop:#58): running (size known / unknown), its results, a refusal.
  "components.desktop.download-toast.browser-running",
  "components.desktop.download-toast.browser-running-unknown",
  "components.desktop.download-toast.browser-done",
  "components.desktop.download-toast.browser-failed",
  "components.desktop.download-toast.browser-cancelled",
  "components.desktop.download-toast.browser-too-soon",
  "components.desktop.download-toast.browser-too-soon-blob",
] as const;
type CaseId = (typeof DESKTOP_DOWNLOAD_TOAST_CASE_IDS)[number];

const id = "visual-download" as DesktopDownloadId;
const STATES: Record<CaseId, DesktopDownloadState> = {
  "components.desktop.download-toast.failed": { id, filename: "design-notes.zip", phase: "failed", receivedBytes: 0, totalBytes: 0, openable: true },
  "components.desktop.download-toast.done": { id, filename: "design-notes (2).zip", phase: "completed", receivedBytes: 48_213, totalBytes: 48_213, openable: true },
  "components.desktop.download-toast.browser-running": { id, filename: "ubuntu-24.04-desktop.iso", phase: "progressing", receivedBytes: 3.2 * 1024 * 1024, totalBytes: 10 * 1024 * 1024, openable: false, source: "browser" },
  "components.desktop.download-toast.browser-running-unknown": { id, filename: "export.csv", phase: "progressing", receivedBytes: 734_003, totalBytes: 0, openable: true, source: "browser" },
  "components.desktop.download-toast.browser-done": { id, filename: "report (1).pdf", phase: "completed", receivedBytes: 10 * 1024 * 1024, totalBytes: 10 * 1024 * 1024, openable: true, source: "browser" },
  "components.desktop.download-toast.browser-failed": { id, filename: "report.pdf", phase: "failed", receivedBytes: 0, totalBytes: 0, openable: true, source: "browser" },
  "components.desktop.download-toast.browser-cancelled": { id, filename: "ubuntu-24.04-desktop.iso", phase: "cancelled", receivedBytes: 0, totalBytes: 0, openable: false, source: "browser" },
  "components.desktop.download-toast.browser-too-soon": { id, filename: "invoice-2026-11.pdf", phase: "failed", receivedBytes: 0, totalBytes: 0, openable: false, source: "browser", reason: "rate", inBrowser: true },
  "components.desktop.download-toast.browser-too-soon-blob": { id, filename: "export.csv", phase: "failed", receivedBytes: 0, totalBytes: 0, openable: false, source: "browser", reason: "rate" },
};

const noop = () => {};

function ShowDownloadToast({ caseId }: { caseId: CaseId }) {
  const { formatMessage, formatNumber } = useIntl();
  useEffect(() => {
    const toast = desktopDownloadToast(STATES[caseId], {
      platform: "darwin",
      formatMessage,
      formatNumber,
      downloads: { open: async () => true, showInFolder: noop, cancel: noop, openInBrowser: noop },
      // The web's own download has Try again; a browser page's has none.
      retry: STATES[caseId].source === "browser" ? null : noop,
      close: noop,
    });
    const shown = toast ? showToast({ ...toast, timeout: 0 }) : null;
    return () => closeToast(shown);
  }, [caseId, formatMessage, formatNumber]);
  return null;
}

export function DesktopDownloadToastCase({ caseId }: { caseId: CaseId }) {
  return (
    <LocalizedToastProvider>
      <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground" data-visual-case={caseId}>
        <ShowDownloadToast caseId={caseId} />
      </main>
    </LocalizedToastProvider>
  );
}
