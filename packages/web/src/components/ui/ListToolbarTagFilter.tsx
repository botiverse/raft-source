import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ComboboxTagFilter } from "@botiverse/raft-ui/wip";
import type { ComboboxTagFilterGroup } from "@botiverse/raft-ui/wip";
import { LIST_TOOLBAR_STEP } from "./listToolbar";

type Values<Value extends string> =
  | { items: readonly Value[]; groups?: never }
  | { groups: readonly ComboboxTagFilterGroup<Value>[]; items?: never };

export type ListToolbarTagFilterProps<Value extends string> = Values<Value> & {
  /** The filter's name, as a noun: Status, Assignee. */
  name: string;
  /** Its 14px icon: what stays once its name gives way (`labelOrder`). */
  icon: ReactNode;
  value: readonly Value[];
  onValueChange: (value: Value[]) => void;
  labelOf: (value: Value) => string;
  /** What the search matches for a value (a person's name and @handle); its name by default. */
  searchTextOf?: (value: Value) => string;
  /** Its values are still loading: it can't be opened yet. */
  disabled?: boolean;
  tagLabelOf?: (value: Value) => string;
  renderItem?: (value: Value) => ReactNode;
  /**
   * A search row, for a list that can hold many values (people, places); none for a few fixed ones. Named by the
   * filter, or by the text given.
   */
  searchable?: boolean | string;
  /** The page keeps one filter's list open at a time. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** When its name gives way to its icon; the toolbar's `filterLabels` step by default. Null: it never does. */
  labelOrder?: number | null;
  popupClassName?: string;
  testId: string;
};

/**
 * A list toolbar's filter of several values (Raft DS › TagFilter): unset its
 * button says the filter's name; applied, a tag per value with its ×, +N for
 * those that don't fit (the 320px cap) and a × that clears it. In the
 * toolbar's `filterLabels` step its tags fold to the first one and +N, and
 * then its name gives way to its icon, together with the other filters (at
 * the same number `tags` comes first). The trigger's name lists every value
 * with the catalog's list mark, never "and" ("Assignee: Kirby, Tenny").
 */
export function ListToolbarTagFilter<Value extends string>({
  name, icon, value, onValueChange, labelOf, searchTextOf, disabled, tagLabelOf, renderItem, searchable = false, open, onOpenChange,
  labelOrder = LIST_TOOLBAR_STEP.filterLabels, popupClassName, testId, ...values
}: ListToolbarTagFilterProps<Value>) {
  const { formatMessage } = useIntl();
  const valueLabel = useCallback(
    (labels: readonly string[]) => formatMessage(
      { id: "ui.tagFilter.value" },
      { filter: name, value: labels.reduce((first, second) => formatMessage({ id: "ui.tagFilter.list" }, { first, second })) },
    ),
    [formatMessage, name],
  );
  const removeLabel = useCallback((label: string) => formatMessage({ id: "ui.tagFilter.remove" }, { name: label }), [formatMessage]);
  const search = useMemo(
    () => (searchable ? { label: typeof searchable === "string" ? searchable : name, placeholder: formatMessage({ id: "ui.tagFilter.searchPlaceholder" }) } : undefined),
    [formatMessage, name, searchable],
  );
  const chosen = useMemo(() => [...value], [value]);
  return (
    <ComboboxTagFilter<Value>
      {...values}
      name={name}
      icon={icon}
      value={chosen}
      onValueChange={onValueChange}
      labelOf={labelOf}
      searchTextOf={searchTextOf}
      disabled={disabled}
      tagLabelOf={tagLabelOf}
      renderItem={renderItem}
      valueLabel={valueLabel}
      search={search}
      emptyLabel={formatMessage({ id: "ui.tagFilter.noMatch" })}
      clearLabel={formatMessage({ id: "ui.tagFilter.clear" })}
      clearFilterLabel={formatMessage({ id: "ui.tagFilter.clearNamed" }, { filter: name })}
      removeLabel={removeLabel}
      open={open}
      onOpenChange={onOpenChange}
      tagsOrder={LIST_TOOLBAR_STEP.filterLabels}
      labelOrder={labelOrder ?? undefined}
      popupClassName={popupClassName}
      testId={testId}
    />
  );
}
