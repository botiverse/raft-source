import { ListRow, ListRowBody, ListRowTitle, SegmentedControl, SegmentedControlItem, SegmentedControlLabel } from "@botiverse/raft-ui";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import { useCallback } from "react";
import { useIntl } from "react-intl";

/**
 * "Available to", at the head of "Who can use it"'s dialog (#proj-apps:#102, design 1; App detail v6,
 * cindyz 2026-11-30: out of the card, behind its Edit), for an owner or admin: the title and a
 * SegmentedControl (All agents / Selected agents) that applies at once (DS Forms and settings: a
 * standalone choice), under the title where the row is under 32rem. Picking the other option only
 * asks: the caller confirms the change first, so the control keeps showing the installation's range
 * until it changed. `titleId` names the row.
 */
export function AgentAccessScopeRow({
  mode,
  busy,
  titleId,
  onRequestChange,
}: {
  mode: AppAgentAccessMode;
  busy: boolean;
  titleId: string;
  onRequestChange: (mode: AppAgentAccessMode) => void;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((next: AppAgentAccessMode) => {
    if (next !== mode) onRequestChange(next);
  }, [mode, onRequestChange]);

  return (
    <ListRow variant="plain" interactive={false} className="@max-lg:flex-wrap" data-testid="agent-access-scope" data-mode={mode}>
      <ListRowBody>
        <ListRowTitle id={titleId}>{formatMessage({ id: "apps.detail.access.availableTo" })}</ListRowTitle>
      </ListRowBody>
      {/* Where the row is narrow (under 32rem of its own width) the control goes under the title. */}
      <div className="shrink-0 @max-lg:basis-full">
        <SegmentedControl<AppAgentAccessMode>
          value={mode}
          disabled={busy}
          aria-labelledby={titleId}
          onValueChange={handleChange}
        >
          <SegmentedControlItem value="all" data-testid="agent-access-scope-all">
            <SegmentedControlLabel>{formatMessage({ id: "apps.detail.access.mode.all" })}</SegmentedControlLabel>
          </SegmentedControlItem>
          <SegmentedControlItem value="selected" data-testid="agent-access-scope-selected">
            <SegmentedControlLabel>{formatMessage({ id: "apps.detail.access.mode.selected" })}</SegmentedControlLabel>
          </SegmentedControlItem>
        </SegmentedControl>
      </div>
    </ListRow>
  );
}
