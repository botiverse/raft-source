import { useCallback, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { Download } from "lucide-react";
import { Button, Spinner } from "@botiverse/raft-ui";

/**
 * Saves the file shown (ArtifactContent's Download). Settles once the bytes are fetched and handed to the browser
 * (or, on Raft Desktop, to its in-app downloads, whose toast says "Downloaded {file}" with Show in folder); a failure
 * is said in a toast by whoever gives it (fileDownloadFailed), so it never rejects into the button.
 */
export type ArtifactDownloadAction = () => Promise<void> | void;

/**
 * The Download of a file that can't be previewed here (#triage:#745): while its bytes are fetched it shows a spinner
 * and "Downloading…", and a second press does nothing, so one press is one download. It stays focusable meanwhile, so
 * the focus a press left on it is still there when the wait ends.
 */
export function ArtifactDownloadButton({ onDownload, testId }: { onDownload: ArtifactDownloadAction; testId?: string }) {
  const { formatMessage } = useIntl();
  const [busy, setBusy] = useState(false);
  // Set at once, before the render that shows busy: two presses in the same tick still start one download.
  const inFlight = useRef(false);
  const press = useCallback(() => {
    if (inFlight.current) return;
    const running = onDownload();
    if (!running) return;
    inFlight.current = true;
    setBusy(true);
    void running.catch(() => {}).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  }, [onDownload]);
  return (
    <Button
      variant="outline"
      size="md"
      onClick={press}
      disabled={busy}
      focusableWhenDisabled
      aria-busy={busy || undefined}
      data-testid={testId}
    >
      {busy ? <Spinner size="xs" aria-hidden /> : <Download />}
      {formatMessage({ id: busy ? "artifacts.viewer.downloading" : "artifacts.menu.download" })}
    </Button>
  );
}
