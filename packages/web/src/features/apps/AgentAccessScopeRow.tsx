import { ListRow, ListRowBody, ListRowDescription, ListRowTitle, SegmentedControl, SegmentedControlItem, SegmentedControlLabel } from "@botiverse/raft-ui";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import { useCallback } from "react";
import { useIntl } from "react-intl";

/**
 * "Available to", the head of an installed App's "Who can use it" card (#proj-apps:#102, design 1;
 * #wg-apps-ux:#20): the title and a SegmentedControl (All agents / Selected agents) that applies at
 * once (DS Forms and settings: a standalone choice), under the title where the row is under 32rem
 * (the 400px panel). What the option means is in the summary attached under it
 * (`AgentAccessSummary`), so the row has no sentence of its own. Picking the other option only
 * asks: the caller confirms the change first, so the control keeps showing the installation's range
 * until it changed. `editable` false (anyone but an owner or admin): the range, and that an owner
 * or admin chooses it, in one line. `titleId` names the card: the summary row is a group labelled
 * by it.
 */
export function AgentAccessScopeRow({
  mode,
  editable,
  busy,
  titleId,
  onRequestChange,
}: {
  mode: AppAgentAccessMode;
  editable: boolean;
  busy: boolean;
  titleId: string;
  onRequestChange: (mode: AppAgentAccessMode) => void;
}) {
  const { formatMessage } = useIntl();
  const handleChange = useCallback((next: AppAgentAccessMode) => {
    if (next !== mode) onRequestChange(next);
  }, [mode, onRequestChange]);

  if (!editable) {
    return (
      <ListRow variant="plain" interactive={false} data-testid="agent-access-scope" data-mode={mode}>
        <ListRowBody>
          <ListRowTitle id={titleId}>{formatMessage({ id: "apps.detail.access.availableTo" })}</ListRowTitle>
          <ListRowDescription wrap>{formatMessage({ id: mode === "all" ? "apps.detail.access.readOnly.all" : "apps.detail.access.readOnly.selected" })}</ListRowDescription>
        </ListRowBody>
      </ListRow>
    );
  }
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
