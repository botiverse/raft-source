// The log's filters (DS Select › Filters): agents, computers and outcome (ListFilter, a TagFilter), and time. Moved out of
// MigrationLogPage so the page stays within its module-shape budget.
import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { CalendarRange, ChevronDown, CircleCheck } from "lucide-react";
import { ComboboxTagFilter } from "@botiverse/raft-ui/wip";
import {
  Combobox, ComboboxContent, ComboboxItem, ComboboxItemIndicator, ComboboxList, ComboboxTrigger, ComboboxTriggerIndicator,
  PickerTriggerButton,
} from "@botiverse/raft-ui";
import type { LogFilters } from "./model";
import { OUTCOME_LABEL } from "./model";

const OUTCOME_ITEMS: LogFilters["outcomes"] = ["completed", "failed", "canceled"];
const TIME_ITEMS = ["all", "7", "30"] as const;
type TimeItem = (typeof TIME_ITEMS)[number];
const TIME_LABEL = {
  all: "agent.migrationLog.filter.allTime",
  7: "agent.migrationLog.filter.days7",
  30: "agent.migrationLog.filter.days30",
} as const satisfies Record<TimeItem, string>;
const FILTER_COLLISION_AVOIDANCE = { side: "none", align: "shift", fallbackAxisSide: "none" } as const;

/**
 * A filter of several values (DS Select › Filters): a TagFilter. Unset its
 * button says the filter's name; applied, a tag per value with its ×, +N for
 * those that don't fit (the default 320px cap), and a × that clears it. The
 * trigger's name lists every value. A long list (agents, computers) has a
 * search; a few fixed values (outcome) don't.
 */
export function ListFilter({ icon, name, search, ids, labelOf, tagLabelOf, value, onChange, renderItem, popupClassName, testId }: {
  icon: ReactNode;
  name: string;
  /** A search row's name, for a long list. */
  search?: string;
  ids: readonly string[];
  /** The text searched, and shown in a value's tag. */
  labelOf: (id: string) => string;
  /** A shorter text for a value inside its tag alone (a computer's code). */
  tagLabelOf?: (id: string) => string;
  value: string[];
  onChange: (value: string[]) => void;
  renderItem: (id: string) => ReactNode;
  /** The list's width, for long names (a computer by code and name). */
  popupClassName?: string;
  testId: string;
}) {
  const { formatMessage: t } = useIntl();
  // Joined with the list mark, never "and" (Select › Filters): "Agents: Kirby, Atlas, Scout".
  const valueLabel = useCallback(
    (labels: readonly string[]) => t(
      { id: "agent.migrationLog.filter.valueLabel" },
      { filter: name, value: labels.reduce((first, second) => t({ id: "agent.migrationLog.filter.valueList" }, { first, second })) },
    ),
    [name, t],
  );
  const removeLabel = useCallback((label: string) => t({ id: "agent.migrationLog.filter.remove" }, { name: label }), [t]);
  const searchRow = useMemo(
    () => (search ? { label: search, placeholder: t({ id: "agent.migrationLog.filter.searchPlaceholder" }) } : undefined),
    [search, t],
  );
  return (
    <ComboboxTagFilter
      name={name}
      icon={icon}
      items={ids}
      value={value}
      onValueChange={onChange}
      labelOf={labelOf}
      tagLabelOf={tagLabelOf}
      renderItem={renderItem}
      valueLabel={valueLabel}
      search={searchRow}
      emptyLabel={t({ id: "agent.migrationLog.filter.noMatch" })}
      clearLabel={t({ id: "agent.migrationLog.filter.clear" })}
      clearFilterLabel={t({ id: "agent.migrationLog.filter.clearFilter" })}
      removeLabel={removeLabel}
      popupClassName={popupClassName}
      testId={testId}
    />
  );
}

export function OutcomeFilter({ value, onChange }: { value: LogFilters["outcomes"]; onChange: (v: LogFilters["outcomes"]) => void }) {
  const { formatMessage: t } = useIntl();
  const labelOf = useCallback((o: string) => t({ id: OUTCOME_LABEL[o as LogFilters["outcomes"][number]] }), [t]);
  const onValueChange = useCallback((v: string[]) => onChange(v as LogFilters["outcomes"]), [onChange]);
  const renderItem = useCallback((o: string) => <span className="truncate">{labelOf(o)}</span>, [labelOf]);
  return (
    <ListFilter
      icon={<CircleCheck aria-hidden />}
      name={t({ id: "agent.migrationLog.filter.outcome" })}
      ids={OUTCOME_ITEMS}
      labelOf={labelOf}
      value={value}
      onChange={onValueChange}
      renderItem={renderItem}
      testId="migration-log-filter-outcome"
    />
  );
}

/** One of three time ranges: the same trigger, its list marks the current one. */
export function TimeFilter({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  const { formatMessage: t } = useIntl();
  const current: TimeItem = TIME_ITEMS.find((d) => d !== "all" && Number(d) === value) ?? "all";
  const labelOf = useCallback((d: string) => t({ id: TIME_LABEL[d as TimeItem] }), [t]);
  const onValueChange = useCallback((d: TimeItem | null) => { if (d) onChange(d === "all" ? null : Number(d)); }, [onChange]);
  const trigger = useMemo(() => <PickerTriggerButton className="shrink-0" data-testid="migration-log-filter-time" />, []);
  return (
    <Combobox<TimeItem> items={TIME_ITEMS} filter={null} value={current} onValueChange={onValueChange} itemToStringLabel={labelOf}>
      {/* The default range is a value too, so applied is set by hand: only a range other than All Time. */}
      <ComboboxTrigger render={trigger} data-has-value={current !== "all" ? "" : undefined} aria-label={t({ id: "agent.migrationLog.filter.valueLabel" }, { filter: t({ id: "agent.migrationLog.filter.time" }), value: labelOf(current) })}>
        <CalendarRange aria-hidden />
        <span>{labelOf(current)}</span>
        <ComboboxTriggerIndicator><ChevronDown aria-hidden /></ComboboxTriggerIndicator>
      </ComboboxTrigger>
      <ComboboxContent align="start" side="bottom" collisionAvoidance={FILTER_COLLISION_AVOIDANCE} className="w-48">
        <ComboboxList>
          {(d: TimeItem) => (
            <ComboboxItem key={d} value={d}>
              <span className="truncate">{labelOf(d)}</span>
              <ComboboxItemIndicator />
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
