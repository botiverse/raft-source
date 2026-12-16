import { useCallback, useEffect, useState } from "react";
import { useIntl } from "react-intl";
import { Maximize2, Minimize2 } from "lucide-react";
import { PanelToggleAction } from "@botiverse/raft-ui";

import Tooltip from "../../components/ui/Tooltip";
import { HOST_STATE_EVENT, hostMenuItems, isChromeless, readHostExpanded } from "../../embed";
import { requestArtifactHostAction } from "./artifactPageOpening";

/**
 * Whether the App's split-pane Artifact column can expand and is currently expanded (`hostExpanded=on|off`,
 * read again on its `raft:host-state` event; #proj-mobile:#636): `null` when `hostExpanded` is absent
 * (no sibling column to expand into right now), `false` for `off` (Expand), `true` for `on` (Restore).
 * The page never sets it locally; it asks (`#host=row-expand`) and follows what the App says.
 */
function useHostExpanded(): boolean | null {
  const [expanded, setExpanded] = useState<boolean | null>(() => (
    typeof window !== "undefined" ? readHostExpanded(window.location.search) : null
  ));
  useEffect(() => {
    const follow = () => setExpanded(readHostExpanded(window.location.search));
    window.addEventListener(HOST_STATE_EVENT, follow);
    return () => window.removeEventListener(HOST_STATE_EVENT, follow);
  }, []);
  return expanded;
}

/**
 * Expand / Restore at the end of the embedded Artifact page's bar (`hostMenu` includes `row-expand`
 * AND `hostExpanded=on|off` is present, #proj-mobile:#636): the same window control as RowExpandAction
 * (`Maximize2` / `Minimize2`, `artifacts.viewer.expand` / `artifacts.viewer.restore`, placed after ⋯
 * and never inside ⋯; raft-design panel.md). Shown and hidden live as the App adds or removes
 * `hostExpanded` alongside `raft:host-state` (e.g. when a sibling column appears or collapses).
 */
export function ArtifactHostRowExpand({ onExpand, testId = "artifact-page-host-expand" }: {
  /** Called when tapping Expand (not Restore): the signed-in Artifact page's `maximize` event. */
  onExpand?: () => void;
  testId?: string;
}) {
  if (isChromeless() || !hostMenuItems().includes("row-expand")) return null;
  return <HostRowExpandButton onExpand={onExpand} testId={testId} />;
}

function HostRowExpandButton({ onExpand, testId }: { onExpand?: () => void; testId: string }) {
  const { formatMessage } = useIntl();
  const expanded = useHostExpanded();
  const toggle = useCallback(() => {
    if (expanded === false) onExpand?.();
    requestArtifactHostAction("row-expand");
  }, [expanded, onExpand]);
  if (expanded === null) return null;
  const label = formatMessage({ id: expanded ? "artifacts.viewer.restore" : "artifacts.viewer.expand" });
  return (
    <Tooltip content={label}>
      <PanelToggleAction
        aria-label={label}
        pressed={expanded}
        onPressedChange={toggle}
        data-testid={testId}
        data-row-expand=""
      >
        {expanded ? <Minimize2 /> : <Maximize2 />}
      </PanelToggleAction>
    </Tooltip>
  );
}
