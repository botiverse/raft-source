import {
  Button,
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxList,
  ComboboxSeparator,
} from "@botiverse/raft-ui";
import type { ComboboxProps } from "@botiverse/raft-ui";
import { ChevronDown } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import StableField from "./StableField";
import type { RuntimeOption } from "./RuntimeConfigFields";
import { shownOptionId } from "./runtimeChoiceOptionId";

/** Item value of the "use what I typed" row (custom value fields only). */
const CUSTOM_ITEM_PREFIX = "__runtime_form_v2_custom__:";

/**
 * Case-insensitive match on what a person may remember: the name, the stored
 * id, or the group (provider). Each space-separated word must appear somewhere,
 * so "gpt sol" finds "GPT 6.1 Sol".
 */
export function runtimeChoiceMatches(option: RuntimeOption, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const fields = [option.label, option.value, option.group ?? "", option.description ?? ""]
    .map((text) => text.toLowerCase());
  return words.every((word) => fields.some((text) => text.includes(word)));
}

/** Manual refresh row pinned to the bottom of a live-source combobox popup. */
export interface RuntimeChoiceRefreshAction {
  label: string;
  runningLabel: string;
  refreshing: boolean;
  onRefresh: () => void;
  testId?: string;
}

function preventComboboxBlur(event: MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

type RuntimeChoiceComboboxProps = {
  options: readonly RuntimeOption[];
  value: string;
  /** `custom` is true when the value is the typed text rather than a listed choice. */
  onValueChange: (next: string, custom: boolean) => void;
  /** The "runtime default" choice of an optional field; stored as "". */
  emptyOption?: RuntimeOption;
  /**
   * Shown after the listed options, never selectable (disabled rows, their own
   * group): models this Computer cannot use now. Not part of the list, so a
   * stored value among them still reads as not listed.
   */
  unavailableOptions?: readonly RuntimeOption[];
  /** Manual refresh row at the bottom of the dropdown (v5 unified refresh UX). */
  refreshAction?: RuntimeChoiceRefreshAction;
  allowCustom: boolean;
  /** The value is one the person typed on purpose (not a listed choice that went away). */
  customValue?: boolean;
  placeholder: string;
  testId: string;
  /** Set by StableField on its adopted control; forwarded to the input, as RuntimeSelectControl does. */
  "data-invalid"?: string;
  "aria-describedby"?: string;
  "aria-required"?: "true";
};

/**
 * The runtime form v2 select with a live option list (e.g. models), as a field.
 */
export function RuntimeFormV2ChoiceCombobox({
  common,
  belowControl,
  ...props
}: RuntimeChoiceComboboxProps & {
  common: { label: string; hint?: ReactNode; required: boolean; error?: string; labelAccessory?: ReactNode; reserveMessage?: boolean };
  belowControl?: ReactNode;
}) {
  return (
    <StableField {...common} belowControl={belowControl}>
      <RuntimeChoiceCombobox {...props} />
    </StableField>
  );
}

/**
 * A searchable choice control. The stored value is always the option's value
 * (the model id); the label is only what is shown. A stored value that is not
 * in the list stays selected and visible, marked as such. With `allowCustom`, a
 * typed value that matches nothing can be used as is.
 */
export function RuntimeChoiceCombobox({
  options,
  value,
  onValueChange,
  emptyOption,
  unavailableOptions,
  refreshAction,
  allowCustom,
  customValue = false,
  placeholder,
  testId,
  "data-invalid": dataInvalid,
  "aria-describedby": ariaDescribedBy,
  "aria-required": ariaRequired,
}: RuntimeChoiceComboboxProps) {
  const { formatMessage } = useIntl();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const controlRef = useRef<HTMLDivElement | null>(null);
  const listed = useMemo(() => options.some((option) => option.value === value), [options, value]);
  const unlisted = value !== "" && !listed;
  const byValue = useMemo(() => {
    const map = new Map<string, RuntimeOption>();
    if (emptyOption) map.set(emptyOption.value, emptyOption);
    for (const option of options) map.set(option.value, option);
    return map;
  }, [options, emptyOption]);
  const notListedLabel = formatMessage({ id: customValue ? "agent.runtimeConfig.custom" : "agent.runtimeFormV2.notInList" });
  // The current value is an unavailable entry (a disabled model, or on v3 a
  // bound saved connection): shown selected, by its own label and reason.
  const unavailableSelected = useMemo(
    () => (unlisted ? (unavailableOptions ?? []).find((option) => option.value === value) : undefined),
    [unlisted, unavailableOptions, value],
  );
  const filtered = useMemo(() => {
    const matches = options.filter((option) => runtimeChoiceMatches(option, query));
    const unavailable = (unavailableOptions ?? []).filter((option) =>
      option.value !== value && !byValue.has(option.value) && runtimeChoiceMatches(option, query));
    return [
      ...(emptyOption && runtimeChoiceMatches(emptyOption, query) ? [emptyOption] : []),
      ...(unlisted && runtimeChoiceMatches({ value, label: unavailableSelected?.label ?? value }, query)
        ? [{
            value,
            label: unavailableSelected?.label ?? value,
            description: unavailableSelected?.description ?? notListedLabel,
            ...(unavailableSelected?.icon ? { icon: unavailableSelected.icon } : {}),
          }]
        : []),
      ...matches,
      ...unavailable.map((option) => ({ ...option, disabled: true })),
    ];
  }, [options, query, emptyOption, unlisted, value, notListedLabel, unavailableOptions, byValue, unavailableSelected]);
  const typed = query.trim();
  const offerCustom = allowCustom && typed !== "" && !byValue.has(typed) && typed !== value;
  const items = useMemo(
    () => [...filtered.map((option) => option.value), ...(offerCustom ? [`${CUSTOM_ITEM_PREFIX}${typed}`] : [])],
    [filtered, offerCustom, typed],
  );
  // "" is the runtime default: the client's own Default row (v2 derived), else a
  // listed "" option (v3: the server-sent Default), else nothing chosen yet.
  const selectedValue = value === "" ? (emptyOption?.value ?? (listed ? "" : null)) : value;
  const selectedOption = selectedValue === null ? undefined : (byValue.get(selectedValue) ?? unavailableSelected);
  const selectedLabel = selectedValue === null ? "" : (selectedOption?.label ?? selectedValue);
  const selectedIcon = selectedOption?.icon ?? null;
  const itemLabel = useCallback(
    (item: string) => (item.startsWith(CUSTOM_ITEM_PREFIX) ? item.slice(CUSTOM_ITEM_PREFIX.length) : byValue.get(item)?.label ?? (item === unavailableSelected?.value ? unavailableSelected.label : item)),
    [byValue, unavailableSelected],
  );
  const handleInputChange: NonNullable<ComboboxProps<string>["onInputValueChange"]> = useCallback((next, details) => {
    // Only typing filters; the combobox also rewrites the input itself (to the
    // selected item's label, or empty), which must not become the query.
    if (details.reason === "input-change" || details.reason === "input-clear") {
      setQuery(next);
      setOpen(true);
    }
  }, []);
  const handleValueChange = useCallback((next: string | null) => {
    setQuery("");
    if (next === null) return;
    if (next.startsWith(CUSTOM_ITEM_PREFIX)) onValueChange(next.slice(CUSTOM_ITEM_PREFIX.length), true);
    else if (emptyOption && next === emptyOption.value) onValueChange("", false);
    // Re-picking a custom value from its own row keeps it custom.
    else onValueChange(next, customValue && next === value && !byValue.has(next));
  }, [onValueChange, emptyOption, customValue, value, byValue]);
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    setQuery("");
  }, []);
  const groups = useMemo(() => groupOptions(filtered), [filtered]);
  return (
    <>
      <Combobox<string>
        autoHighlight
        items={items}
        value={selectedValue}
        itemToStringLabel={itemLabel}
        filter={null}
        onInputValueChange={handleInputChange}
        onValueChange={handleValueChange}
        open={open}
        onOpenChange={handleOpenChange}
        // Typing shows the query; otherwise the field reads as the selected choice.
        inputValue={open ? query : selectedLabel}
      >
        {/* The raft-ui control draws the DS field (44px, 1.5px ink line) like the
            select fields beside it (RuntimeSelectControl's chrome="field"); only
            the width is the page's. */}
        <ComboboxControl ref={controlRef} className="w-full">
          {!open && selectedIcon}
          <ComboboxInput
            className="text-field font-field"
            placeholder={open && selectedLabel ? selectedLabel : placeholder}
            data-testid={testId}
            data-invalid={dataInvalid}
            aria-describedby={ariaDescribedBy}
            aria-required={ariaRequired}
            suppressPasswordManager
          />
          <ChevronDown aria-hidden />
        </ComboboxControl>
        {/* The popup is as wide as the whole field, not just its text input.
            raft-ui's popup is already a capped column (flex-col, overflow-hidden),
            so with a bottom refresh action the list shrinks and scrolls and the
            footer action stays reachable. */}
        <ComboboxContent align="start" anchor={controlRef} className="w-(--anchor-width)">
          <ComboboxList>
            {groups.map((group) => group.label ? (
              <ComboboxGroup key={group.label}>
                <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
                {group.options.map(renderOption)}
              </ComboboxGroup>
            ) : group.options.map(renderOption))}
            {offerCustom && (
              <ComboboxItem key="custom" value={`${CUSTOM_ITEM_PREFIX}${typed}`} data-testid={`${testId}-use-custom`}>
                <span className="truncate">{formatMessage({ id: "agent.runtimeFormV2.useCustomValue" }, { value: typed })}</span>
              </ComboboxItem>
            )}
          </ComboboxList>
          <ComboboxEmpty>{formatMessage({ id: "ui.selectionPopover.emptyLabel" })}</ComboboxEmpty>
          {refreshAction && (
            <>
              <ComboboxSeparator />
              <div className="shrink-0 p-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  className="w-full justify-start"
                  loading={refreshAction.refreshing}
                  loadingLabel={refreshAction.runningLabel}
                  onMouseDown={preventComboboxBlur}
                  onClick={refreshAction.onRefresh}
                  data-testid={refreshAction.testId}
                >
                  {refreshAction.refreshing ? refreshAction.runningLabel : refreshAction.label}
                </Button>
              </div>
            </>
          )}
        </ComboboxContent>
      </Combobox>
      {unlisted && !customValue && (
        <p className="mt-1 text-caption text-foreground-hint" data-testid={`${testId}-unlisted`}>
          {formatMessage({ id: "agent.runtimeFormV2.savedValueNotInList" }, { value })}
        </p>
      )}
    </>
  );
}

function renderOption(option: RuntimeOption) {
  const id = shownOptionId(option.value, option.label);
  const text = (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{option.label}</span>
      {/* A description (e.g. "Not in the current list") is part of the
          option's name; the id line is visual help only. A disabled
          option's description is why it can't be picked (the runtime's
          reason), so it wraps instead of truncating. */}
      {option.description
        ? <span className={`${option.disabled ? "" : "truncate "}text-caption font-normal text-foreground-hint`}>{option.description}</span>
        : id && <span aria-hidden className="truncate font-mono text-mono-meta font-normal text-foreground-hint">{id}</span>}
    </span>
  );
  return (
    <ComboboxItem key={option.value} value={option.value} disabled={option.disabled}>
      {option.icon ? (
        <span className="flex min-w-0 items-center gap-2">
          {option.icon}
          {text}
        </span>
      ) : text}
      <ComboboxItemIndicator />
    </ComboboxItem>
  );
}

function groupOptions(options: readonly RuntimeOption[]): Array<{ label: string; options: RuntimeOption[] }> {
  const groups: Array<{ label: string; options: RuntimeOption[] }> = [];
  for (const option of options) {
    const label = option.group ?? "";
    const tail = groups.at(-1);
    if (!tail || tail.label !== label) groups.push({ label, options: [option] });
    else tail.options.push(option);
  }
  return groups;
}
