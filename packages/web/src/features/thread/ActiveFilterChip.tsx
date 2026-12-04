import { FilterChip, FilterChipLabel, FilterChipRemove } from "@botiverse/raft-ui/wip";
import type { ActivityFilterChoice } from "../../store/activityFilterPreference";
import { ACTIVITY_FILTER_ICON } from "./activityFilterMenu";

/**
 * The filter in effect, beside the Filter button, with an × back to All:
 * raft-ui's FilterChip (info-soft, as high as the 32px filter button) and its
 * FilterChipRemove, which owns the × hit target.
 */
export function ActiveFilterChip({ choice, label, count, clearLabel, onClear }: {
  choice: ActivityFilterChoice;
  label: string;
  /** How many the list holds, after the label (To answer's cards). */
  count?: number;
  clearLabel: string;
  onClear: () => void;
}) {
  const Icon = ACTIVITY_FILTER_ICON[choice];
  return (
    <FilterChip data-testid="inbox-filter-chip" data-filter={choice}>
      <Icon aria-hidden />
      <FilterChipLabel>
        {label}
        {count !== undefined ? <span className="ml-1 font-mono" data-testid="inbox-filter-chip-count">{count}</span> : null}
      </FilterChipLabel>
      <FilterChipRemove data-testid="inbox-filter-clear" aria-label={clearLabel} onClick={onClear} />
    </FilterChip>
  );
}
