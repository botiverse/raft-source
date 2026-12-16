import type { HelperText } from "@botiverse/raft-ui";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Clock, FileX, LogIn, RefreshCw, ShieldOff, WifiOff } from "lucide-react";
import { Button, helperText } from "@botiverse/raft-ui";

import EmptyState from "../../components/ui/EmptyState";
import { ArtifactDownloadButton } from "./ArtifactDownloadButton";
import type { ArtifactDownloadAction } from "./ArtifactDownloadButton";
import type { ViewState } from "./ArtifactFrame";

/**
 * A state ArtifactFrame shows in place of the page: icon, title, and a helper line only where it names a way
 * out (raft-ui 0.103 Writing › Helper text): on a passing failure (rate limited, the content briefly
 * unavailable), "Try again later." The lines that said why it can't open (#proj-workspace:#250) named no
 * consequence, audience or recovery, so the title says it alone.
 */
export function FrameState({ testId, icon, title, description, action }: { testId: string; icon: ReactNode; title: string; description?: HelperText; action?: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6" data-testid={testId}>
      <EmptyState icon={icon} title={title} description={description} action={action} />
    </div>
  );
}

/** Fallback / error view rendered by ArtifactFrame when the frame is not locating or ready. */
export function ArtifactFrameFallback({ state, retry, onDownload, onOpenInRaft }: {
  state: Exclude<ViewState, { status: "locating" | "ready" }>;
  retry: () => void;
  onDownload?: ArtifactDownloadAction;
  onOpenInRaft?: () => void;
}) {
  const { formatMessage } = useIntl();
  const action = (label: string, icon: ReactNode, onClick: () => void, testId: string) => (
    <Button variant="outline" size="md" onClick={onClick} data-testid={testId}>
      {icon}
      {label}
    </Button>
  );
  const retryAction = action(formatMessage({ id: "artifacts.frame.retry" }), <RefreshCw />, retry, "artifact-frame-retry");
  if (state.status === "fallback") {
    switch (state.kind) {
      case "needs-tab":
        // Porthole's `framing`: the frame loaded but its page never spoke (a network or a proxy
        // answered in its place). A new tab doesn't help there, and Raft Desktop would open it in
        // the app again (#customer-support:#354): a retry asks for a new frame from the start.
        return (
          <FrameState
            testId="artifact-frame-needs-tab"
            icon={<WifiOff size={36} />}
            title={formatMessage({ id: "artifacts.frame.blockedTitle" })}
            description={helperText(formatMessage({ id: "artifacts.frame.blockedHelp" }), { why: "recovery", about: "artifact preview" })}
            action={retryAction}
          />
        );
      case "denied":
        return (
          <FrameState
            testId="artifact-frame-denied"
            icon={<ShieldOff size={36} />}
            title={formatMessage({ id: "artifacts.frame.deniedTitle" })}
          />
        );
      case "expired":
        return (
          <FrameState
            testId="artifact-frame-expired"
            icon={<Clock size={36} />}
            title={formatMessage({ id: "artifacts.frame.expiredTitle" })}
            action={retryAction}
          />
        );
      default:
        return (
          <FrameState
            testId="artifact-frame-failed"
            icon={<FileX size={36} />}
            title={formatMessage({ id: "artifacts.frame.failedTitle" })}
            action={retryAction}
          />
        );
    }
  }
  switch (state.code) {
    case "NOT_VISIBLE":
      // The viewer's one "can't open" state: nothing about why.
      return (
        <FrameState
          testId="artifact-viewer-unavailable"
          icon={<FileX size={36} />}
          title={formatMessage({ id: "artifacts.viewer.unavailableTitle" })}
        />
      );
    case "VERSION_NOT_FOUND":
      return (
        <FrameState
          testId="artifact-frame-version-gone"
          icon={<FileX size={36} />}
          title={formatMessage({ id: "artifacts.frame.versionGoneTitle" })}
        />
      );
    case "NOT_FRAMED":
      return (
        <FrameState
          testId="artifact-viewer-no-preview"
          icon={<FileX size={36} />}
          title={formatMessage({ id: "artifacts.viewer.noPreview" })}
          action={onDownload
            ? <ArtifactDownloadButton onDownload={onDownload} testId="artifact-frame-download" />
            : onOpenInRaft ? action(formatMessage({ id: "artifacts.public.openInRaft" }), <LogIn />, onOpenInRaft, "artifact-frame-open-in-raft") : undefined}
        />
      );
    case "RATE_LIMITED":
      // No retry loop: the person tries again when they want to.
      return (
        <FrameState
          testId="artifact-frame-rate-limited"
          icon={<Clock size={36} />}
          title={formatMessage({ id: "artifacts.frame.rateLimitedTitle" })}
          description={helperText(formatMessage({ id: "artifacts.frame.tryLater" }), { why: "recovery", about: "artifact preview" })}
          action={retryAction}
        />
      );
    case "CONTENT_UNAVAILABLE":
      return (
        <FrameState
          testId="artifact-frame-content-unavailable"
          icon={<FileX size={36} />}
          title={formatMessage({ id: "artifacts.frame.contentUnavailableTitle" })}
          description={helperText(formatMessage({ id: "artifacts.frame.tryLater" }), { why: "recovery", about: "artifact preview" })}
          action={retryAction}
        />
      );
    default:
      // INVALID_REQUEST and anything unexpected.
      return (
        <FrameState
          testId="artifact-frame-failed"
          icon={<FileX size={36} />}
          title={formatMessage({ id: "artifacts.frame.failedTitle" })}
          action={retryAction}
        />
      );
  }
}
