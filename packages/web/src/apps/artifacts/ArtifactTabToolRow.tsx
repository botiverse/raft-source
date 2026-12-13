import {
  PanelActions,
  PanelHeader,
  PanelHeaderContent,
  PanelHeading,
} from "@botiverse/raft-ui";

import { useHeadWidth } from "../../components/layout/appPanelHead";
import { useArtifactFindKeyDown } from "./artifactFind";
import { offersForkInRaft } from "./artifactForkInRaft";
import { useArtifactSurface } from "./ArtifactSurface";
import { ArtifactViewerHeadActions, ArtifactViewerToolRowLead } from "./ArtifactSurfaceHead";
import { useArtifactViewerHeadFold } from "./artifactViewerHeaderFold";

/**
 * The Artifact's second row inside a workspace tab pane (#proj-workspace:#475/#476, behind `workspace_tabs_v0`):
 * directly reuses today's `ArtifactViewer` header bar (`ArtifactViewerToolRowLead` + `ArtifactViewerHeadActions`
 * + `useArtifactViewerHeadFold`), omitting only what the tab pane owns (title, expand/close ×) and legacy
 * multi-column Move Left / Move Right (`hideColumnMoves`).
 */
export function ArtifactTabToolRow({
  maximized = false,
  onHandFocus,
}: {
  maximized?: boolean;
  onHandFocus?: () => void;
} = {}) {
  const { data, phone } = useArtifactSurface();
  const findKeyDown = useArtifactFindKeyDown();
  const [measureHead, headWidth] = useHeadWidth();
  const fold = useArtifactViewerHeadFold({
    width: headWidth,
    headWidth,
    phone,
    fork: offersForkInRaft(data.card),
    alwaysWideShare: maximized,
    expanded: maximized,
  });

  return (
    <PanelHeader ref={measureHead} data-testid="artifact-tab-tool-row" onKeyDown={findKeyDown}>
      <PanelHeaderContent className="@container">
        {/* Progressively hide secondary chips as the row narrows (300px / 240px panes) so left chips never draw under PanelActions:
            "Linked from N" stays in the footer strip, Settled stays in Details, and Version history stays in ⋯. */}
        <PanelHeading className="@max-[220px]:[&_[data-artifact-backlinks-chip]]:hidden @max-[136px]:[&_[data-artifact-settled-tag]]:hidden @max-[68px]:[&>[data-slot=panel-status]]:hidden">
          <ArtifactViewerToolRowLead />
        </PanelHeading>
      </PanelHeaderContent>
      <PanelActions data-testid="artifact-tab-tool-row-actions">
        <ArtifactViewerHeadActions fold={fold} hideColumnMoves onHandFocus={onHandFocus} />
      </PanelActions>
    </PanelHeader>
  );
}
