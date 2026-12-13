import type { ComponentProps, Ref } from "react";
import { useIntl } from "react-intl";
import { CheckCheck } from "lucide-react";
import { Button } from "@botiverse/raft-ui";
import Tooltip from "../../components/ui/Tooltip";
import { PaneRow } from "../../components/layout/PaneRow";
import type { ActivityFilterChoice } from "../../store/activityFilterPreference";
import { ACTIVITY_FILTER_LABEL_ID } from "./activityFilterMenu";
import { ActiveFilterChip } from "./ActiveFilterChip";
import { ActivityFilterDropdown } from "./ActivityFilterDropdown";

/**
 * Activity's filter row, under its head: Filter, the active filter's chip and
 * Mark all read. On a desktop the list sits beside the conversation it opens,
 * so the row is a pane row (PaneRow, tests/paneRow.guard.test.ts): the head
 * height from md up, its seam on the conversation's announcement strip's
 * (#triage:#781). On a phone it is the toolbar over a list (raft-ui
 * `list-toolbar`, 49px with its seam) and pins under the bar (`sticky`).
 *
 * Its sides are the list column's margin, 20px at every width: the Filter
 * button, the title above and the rows' leading content start on one line
 * (raft-design patterns/lists.md, One edge). At least 16px between the filter
 * chip and Mark all read: the chip's × tap area reaches 10px past its end
 * (raft-ui 0.73 FilterChip).
 */
export function ActivityFilterRow({ sticky, activeFilter, onFilterChange, onClearFilter, toAnswerOn, toAnswerCount, filterTriggerRef, onMarkAllRead }: {
  sticky: boolean;
  activeFilter: ActivityFilterChoice;
  onFilterChange: ComponentProps<typeof ActivityFilterDropdown>["onChange"];
  onClearFilter: () => void;
  toAnswerOn: boolean;
  /** "To answer"'s count, shown on its chip when it is the filter. */
  toAnswerCount: number;
  filterTriggerRef: Ref<HTMLButtonElement>;
  /** Mark all read, or null when the row has none (nothing unread, or "To answer"). */
  onMarkAllRead: (() => void) | null;
}) {
  const { formatMessage } = useIntl();
  return (
    <PaneRow
      phone="list"
      data-testid="inbox-toolbar"
      className={`@container flex items-center justify-between gap-4 px-(--column-margin) ${sticky ? "sticky top-0 z-chrome" : ""}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ActivityFilterDropdown activeFilter={activeFilter} onChange={onFilterChange} toAnswerOn={toAnswerOn} toAnswerCount={toAnswerCount} triggerRef={filterTriggerRef} />
        {activeFilter !== "all" && (
          <ActiveFilterChip
            choice={activeFilter}
            label={formatMessage({ id: ACTIVITY_FILTER_LABEL_ID[activeFilter] })}
            count={activeFilter === "toAnswer" && toAnswerCount > 0 ? toAnswerCount : undefined}
            clearLabel={formatMessage({ id: "thread.filter.clear" })}
            onClear={onClearFilter}
          />
        )}
      </div>
      {onMarkAllRead && (
        <Tooltip content={formatMessage({ id: "thread.markAllRead.title" })}>
          <Button
            onClick={onMarkAllRead}
            size="md"
            variant="ghost"
            // Frameless at the bar's end: its words end on the margin, the
            // line the rows' times end on, and its padding hangs outward
            // (raft-design foundations/alignment.md); icon only, its icon box.
            // With a mouse on a desktop it is a 28px bar button (r6), as a
            // head's actions; its padding 10px and its icon box 6px in.
            className="-mr-[calc(--spacing(3)+1.5px)] shrink-0 whitespace-nowrap @max-[30rem]:-mr-2 @max-[30rem]:size-8 @max-[30rem]:px-0 md:pointer-fine:h-(--bar-button-size) md:pointer-fine:rounded-(--bar-button-radius) md:pointer-fine:px-2.5 md:pointer-fine:-mr-[calc(--spacing(2.5)+1.5px)] md:pointer-fine:@max-[30rem]:size-(--bar-button-size) md:pointer-fine:@max-[30rem]:px-0 md:pointer-fine:@max-[30rem]:-mr-1.5"
            data-testid="inbox-mark-all-read"
          >
            <CheckCheck aria-hidden className="hidden @max-[30rem]:block" />
            <span className="@max-[30rem]:sr-only">{formatMessage({ id: "thread.markAllRead.label" })}</span>
          </Button>
        </Tooltip>
      )}
    </PaneRow>
  );
}
