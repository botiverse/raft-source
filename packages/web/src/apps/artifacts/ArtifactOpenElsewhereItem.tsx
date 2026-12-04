import { useCallback, useContext } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight } from "lucide-react";
import { DropdownMenuItem } from "@botiverse/raft-ui";
import { OpenInNewWindowIcon } from "@botiverse/ricons";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { artifactUrl } from "./artifactLinks";
import { ArtifactInPlaceCloseContext, isNewWindowClick, openArtifactInWindow, useArtifactMiniWindows, useArtifactOpenElsewhereShown } from "./artifactWindowOpening";
import { artifactOpenLabelId, openArtifactWindow, opensArtifactWindows } from "./artifactWindow";

/**
 * The viewer's ⋯ first item, the Artifact somewhere else (ArtifactViewerMenu):
 * - in Raft Desktop with the Artifact mini window (artifactWindowOpening.ts), Open in new window, with a window icon:
 *   opens that Artifact's own window (or raises it if already open); its `artifact_opened` is `link`, as the page this
 *   item opened before counted it (focus goes nowhere when it closes: the menu that opened it is gone). It moves the
 *   Artifact (xxchan 11-21, #proj-workspace:#353): once the window shows it, the in-place viewer this ⋯ is in
 *   (beside a conversation, the shell's card, the Artifacts home's or Activity's) closes as its own close button
 *   closes it (ArtifactInPlaceCloseContext), and the window remembers the page it was on for Open in main window;
 *   where no window opens (the new page instead), the viewer stays;
 * - in a browser tab or computer PWA, Open in new page / Open in new window (artifactWindow);
 * - omitted inside an Artifact's object window and in standalone mobile PWAs (#proj-workspace:#399).
 * Addresses are built from the id, never taken from the payload.
 */
export function ArtifactOpenElsewhereItem({ card }: { card: Pick<ArtifactCard, "id" | "pinned" | "version" | "title"> }) {
  const { formatMessage } = useIntl();
  const shown = useArtifactOpenElsewhereShown();
  const miniWindows = useArtifactMiniWindows();
  const closeInPlace = useContext(ArtifactInPlaceCloseContext);
  const version = card.pinned ? card.version : null;
  const open = useCallback((event: MouseEvent<HTMLElement>) => {
    const url = artifactUrl(card.id, version);
    const opened = openArtifactInWindow({ id: card.id, version }, { enabled: miniWindows, source: "link", additional: isNewWindowClick(event), title: card.title, closeInPlace });
    if (!opened) openArtifactWindow(url, card.id);
  }, [card.id, card.title, version, miniWindows, closeInPlace]);
  if (!shown) return null;
  return (
    <DropdownMenuItem onClick={open} data-testid="artifact-viewer-menu-open-in-new-page">
      {miniWindows || opensArtifactWindows() ? <OpenInNewWindowIcon /> : <ArrowUpRight />}
      {formatMessage({ id: miniWindows ? "artifacts.card.openInNewWindow" : artifactOpenLabelId("artifacts.card.openInNewPage") })}
    </DropdownMenuItem>
  );
}
