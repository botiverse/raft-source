import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Search } from "lucide-react";
import { InputGroup, InputGroupAddon, InputGroupInput, Text, TextLink, helperText } from "@botiverse/raft-ui";
import { cn } from "@botiverse/raft-ui/cn";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ChoiceListGroup, ChoiceListItem, ChoiceListMetaLine } from "@botiverse/raft-ui/wip";
import type { RuntimeUsageLine } from "../machine/runtimeUsageText";
import { RuntimeUsageLineText } from "../machine/RuntimeUsageLineText";
import { ThisDeviceBadge } from "../machine/localComputer/ThisDeviceBadge";
import type { MessageId } from "../../i18n/messages";
import { TARGET_GROUPS } from "./targetOrder";
import type { TargetGroup, TargetRuntimeChoice, TargetSort } from "./targetOrder";
import { TargetFilterClear, TargetRuntimeFilter, TargetRuntimeMarks, TargetSortMenu } from "./TargetListControls";

export interface TargetOption {
  value: string;
  label: string;
  /** Which heading the row is listed under (#wg-agent-migration:#33). */
  group: TargetGroup;
  /** The computer Raft Desktop runs on: tagged This device. */
  thisDevice?: boolean;
  /** Whose it is, after the computer's name, muted: someone else's name ("tao-workstation  Tao"), or Public (no owner) for a Computer with none. */
  owner?: string;
  /** The note the computer's owner wrote about it ("xx's MacBook Air, don't use"). */
  description?: string;
  /** What is left of the agent's runtime account on that computer. */
  usage?: RuntimeUsageLine;
  /** The runtimes on the computer, a signed-out one marked: the marks that start its info line. */
  runtimes?: readonly { runtime: string; signedOut: boolean }[];
  /** The computer itself, one fact each: how many agents it has, its memory and disk (or that it is offline). */
  info?: readonly string[];
  /** The computer is low on disk ("Low disk: 1.8 GB free"): a warning after the info, not a reason to disable the row. */
  diskLow?: string;
  /**
   * Why a move here would be refused, as the Server says it ("Offline · last
   * seen 2 hours ago", "Claude Code isn't installed"): the row is under Can't
   * move here, and this line takes the place of its others.
   */
  reason?: string;
  /** What the Server warns of, though the row can be chosen ("Claude Code signed out · Miles can sign in"). */
  warning?: string;
  /** Can't be chosen. */
  disabled?: boolean;
  /** The Server warns about it (`warning`): choosable, but not the default while a ready row is there. */
  warned?: boolean;
}

/** The row's name: the computer's, This device's tag, then whose it is (someone else's), muted. */
function targetLabel(option: TargetOption): ReactNode {
  if (!option.thisDevice && !option.owner) return option.label;
  return (
    <span className="inline-flex max-w-full items-baseline gap-1.5">
      <span className="truncate">{option.label}</span>
      {/* Read as "olive-mbp, This device" and "miles-dev, Miles", not run together. */}
      {option.thisDevice ? <><span className="sr-only">, </span><ThisDeviceBadge className="self-center" testId="agent-migration-target-this-device" /></> : null}
      {option.owner ? <span className="sr-only">, </span> : null}
      {option.owner ? (
        <Text.Sans
          variant="muted"
          render={<span />}
          className="min-w-10 shrink truncate text-subhead font-normal in-data-disabled:text-foreground-disabled"
          data-testid={`agent-migration-target-owner-${option.value}`}
        >
          {helperText(option.owner, { why: "audience", about: "computer" })}
        </Text.Sans>
      ) : null}
    </span>
  );
}

/** A line under the row's name that keeps its own end: it wraps instead of being cut (the description, a reason). */
function wholeLine(key: string, text: string, testId: string, className?: string) {
  return <span key={key} className={cn("block whitespace-normal wrap-anywhere", className)} data-testid={testId}>{text}</span>;
}

/**
 * A reason or a warning, shown whole like the description: its end is who
 * can act ("… · Miles can sign in"). It breaks between its parts, never
 * inside one, so "back in 6 days" stays together.
 */
function reasonLine(key: string, text: string, testId: string, className?: string) {
  const parts = text.split(" · ");
  return (
    <span key={key} className={cn("block whitespace-normal", className)} data-testid={testId}>
      {parts.map((part, index) => (
        <span key={part}>{index > 0 ? " · " : null}<span className="whitespace-nowrap">{part}</span></span>
      ))}
    </span>
  );
}

/** Lines stacked as blocks inside one of ChoiceList's lines, as far apart as ChoiceList's own (gap-0.5). */
function stacked(lines: ReactNode[]): ReactNode {
  return lines.length === 1 ? lines[0] : <span key="stacked" className="grid gap-0.5">{lines}</span>;
}

/**
 * The lines under a row's name. ChoiceList draws two; a row here can have
 * four (the owner's description, a warning, the usage, the computer's
 * facts), so the others stack as blocks inside the first, and the facts keep
 * the second (a raft-ui gap: ChoiceList's two-line cap). A target the Server
 * would refuse says only why. The description and a reason are shown whole
 * (#triage:#620: what matters is often at their end), and so is the usage,
 * whose percentages come last (#proj-mobile:2786f208). The facts are
 * ChoiceList's meta groups (#proj-mobile:#533): the runtime marks, then the
 * info as one group, on one line while both fit; otherwise the whole info
 * wraps under the marks, uncut, and breaks only between its facts when it is
 * wider than the row by itself.
 */
function targetMetaLines(option: TargetOption): ChoiceListMetaLine[] {
  if (option.reason) {
    return [reasonLine("reason", option.reason, `agent-migration-target-reason-${option.value}`)];
  }
  const marks = option.runtimes && option.runtimes.length > 0
    ? <TargetRuntimeMarks runtimes={option.runtimes} testId={`agent-migration-target-runtimes-${option.value}`} />
    : null;
  const info: ReactNode[] = [
    ...(option.info ?? []),
    ...(option.diskLow
      ? [<span key="disk-low" className="font-bold text-warning-strong" data-testid={`agent-migration-target-disk-low-${option.value}`}>{option.diskLow}</span>]
      : []),
  ];
  const others = [
    option.description ? wholeLine("description", option.description, `agent-migration-target-description-${option.value}`) : null,
    option.warning ? reasonLine("warning", option.warning, `agent-migration-target-warning-${option.value}`, "text-warning-strong") : null,
    option.usage ? <span key="usage" className="block whitespace-normal wrap-anywhere"><RuntimeUsageLineText line={option.usage} /></span> : null,
  ].filter((line) => line !== null);
  if (marks || info.length > 0) {
    const facts: ChoiceListMetaLine = { groups: [marks, info] };
    return others.length > 0 ? [stacked(others), facts] : [facts];
  }
  if (others.length <= 2) return others;
  const [first, ...rest] = others;
  return [first, stacked(rest)];
}

const GROUP_LABEL_IDS: Record<TargetGroup, MessageId | null> = {
  mine: "agent.migration.target.group.mine",
  others: "agent.migration.target.group.others",
  // The cloud is one row that names itself: a group of its own, so it keeps
  // its place before Can't move here, under no heading.
  cloud: null,
  cantMove: "agent.migration.target.group.cantMove",
};

/**
 * The target picker is raft-ui's ChoiceList (DS › Choosing a control: when
 * choosing is the dialog's job, an open list at any count). #wg-agent-migration:#33
 * (Artea approved v7): the rows come in groups (Your computers, Other people's
 * computers, the cloud, Can't move here), which make the big order plain;
 * inside a group they follow the person's sort. Over the list, one toolbar
 * row at every count: the search, the sort, the runtime filter and, when the
 * filter isn't the default, its ×; under it, for Recommended only, a caption
 * says what Recommended does. Each computer's info button is the row's action,
 * outside the radio and after the group in Tab order.
 */
export function TargetComputerList({
  options,
  value,
  onValueChange,
  disabled,
  labelledBy,
  renderDetails,
  sort,
  onSortChange,
  runtimeChoices,
  runtimes,
  onRuntimesChange,
  runtimesAreDefault,
  onRuntimesReset,
  onRuntimesShowAll,
  hasTargets,
  hiddenByRuntime,
  agentName,
  agentRuntime,
}: {
  options: TargetOption[];
  value: string;
  onValueChange: (value: string) => void;
  disabled: boolean;
  labelledBy: string;
  /** The info button for a row, or null (the cloud). */
  renderDetails: (option: TargetOption) => ReactNode;
  sort: TargetSort;
  onSortChange: (sort: TargetSort) => void;
  runtimeChoices: readonly TargetRuntimeChoice[];
  runtimes: readonly string[];
  onRuntimesChange: (runtimes: string[]) => void;
  runtimesAreDefault: boolean;
  onRuntimesReset: () => void;
  /** Ticks every runtime: the way out when the default filter leaves nothing to choose. */
  onRuntimesShowAll: () => void;
  /** Whether there is any target at all (else the list says there is no other computer). */
  hasTargets: boolean;
  /** How many computers the runtime filter hides: Show all only when ticking more runtimes would add rows. */
  hiddenByRuntime: number;
  agentName: string;
  agentRuntime: string;
}) {
  const { formatMessage } = useIntl();
  const items = useMemo<ChoiceListItem[]>(() => options.map((option) => ({
    value: option.value,
    label: targetLabel(option),
    searchText: [option.label, option.owner, option.description].filter(Boolean).join(" "),
    group: option.group,
    // Data people compare across computers (usage left, agents, disk), or why it can't be chosen.
    meta: targetMetaLines(option),
    action: renderDetails(option),
    ...(option.disabled ? { disabled: true } : {}),
  })), [options, renderDetails]);
  const groups = useMemo<ChoiceListGroup[]>(() => TARGET_GROUPS.map((group) => {
    const id = GROUP_LABEL_IDS[group];
    return { value: group, label: id ? formatMessage({ id }) : null };
  }), [formatMessage]);

  // A preselected target (Try Again, a drop on the Computers overview, or the
  // dialog's default pick) may sit below the list's fold: bring the checked
  // row into view. The rows load, and re-sort as usage arrives, after the list
  // opens, so this follows them until the person does anything (scrolls,
  // clicks, types, in the list or anywhere in the dialog); after that the list
  // stays where they put it. ChoiceList keeps it in view while filtering, not
  // on open (raft-ui follow-up).
  const rootRef = useRef<HTMLDivElement>(null);
  const touchedRef = useRef(false);
  useEffect(() => {
    const root = rootRef.current?.ownerDocument;
    if (!root) return;
    const touched = () => { touchedRef.current = true; };
    const events = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    for (const event of events) root.addEventListener(event, touched, { capture: true, passive: true });
    return () => {
      for (const event of events) root.removeEventListener(event, touched, { capture: true });
    };
  }, []);
  useLayoutEffect(() => {
    if (touchedRef.current) return;
    const checked = rootRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    checked?.scrollIntoView?.({ block: "center" });
  }, [items, value]);

  const caption = sort === "recommended";
  // The filter left no rows: say so and offer the way out, the filter's reset,
  // or with the default filter every runtime when that would add rows (v7).
  // Rows that can't be chosen say why themselves.
  const offerShowAll = runtimesAreDefault && hiddenByRuntime > 0;
  const empty = hasTargets
    ? (
        <span className="flex flex-wrap items-center gap-x-2" data-testid="agent-migration-target-filter-empty">
          {formatMessage({ id: "agent.migration.target.runtime.empty" })}
          {runtimesAreDefault && !offerShowAll ? null : (
            <TextLink
              render={<button type="button" onClick={offerShowAll ? onRuntimesShowAll : onRuntimesReset} />}
              data-testid={offerShowAll ? "agent-migration-target-runtime-show-all" : "agent-migration-target-runtime-reset"}
            >
              {formatMessage({ id: offerShowAll ? "agent.migration.target.runtime.showAll" : "agent.migration.target.runtime.clear" })}
            </TextLink>
          )}
        </span>
      )
    : <span data-testid="agent-migration-target-empty">{formatMessage({ id: "agent.detail.noOtherAttachedComputer" })}</span>;

  // One wrapping row for the toolbar, the caption and the list: ChoiceList's
  // root lays out as part of it (display: contents), so its search box comes
  // first and fills the line, then the controls, all one height; the caption
  // and the list take lines of their own. The search keeps at least 8rem: where
  // the controls don't fit beside that, they wrap under it, at the line's start,
  // instead of squeezing it (DS › Responsive › When a row runs out of room).
  // raft-ui follow-up: a ChoiceList slot for controls beside its search.
  return (
    <div
      ref={rootRef}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-2",
        "[&_[data-slot=choice-list-search]]:order-1 [&_[data-slot=choice-list-search]]:min-w-32 [&_[data-slot=choice-list-search]]:flex-[1_1_8rem]",
        "[&_[data-slot=choice-list-frame]]:order-4 [&_[data-slot=choice-list-frame]]:basis-full",
      )}
      data-testid="agent-migration-target-list"
    >
      <ChoiceList
        aria-labelledby={labelledBy}
        items={items}
        groups={groups}
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        search="always"
        className="contents"
        searchLabel={formatMessage({ id: "agent.detail.targetComputerSearch" })}
        searchPlaceholder={formatMessage({ id: "agent.detail.targetComputerSearch" })}
        clearSearchLabel={formatMessage({ id: "search.clearSearch" })}
        noMatchLabel={formatMessage({ id: "ui.selectionPopover.emptyLabel" })}
        empty={empty}
      />
      {options.length === 0 ? (
        // ChoiceList draws no search box over no rows; the row keeps its place, the box with nothing to search.
        <InputGroup className="order-1 min-w-32 flex-[1_1_8rem]" data-disabled="">
          <InputGroupAddon>
            <Search aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            disabled
            aria-label={formatMessage({ id: "agent.detail.targetComputerSearch" })}
            placeholder={formatMessage({ id: "agent.detail.targetComputerSearch" })}
          />
        </InputGroup>
      ) : null}
      <div className="order-2 flex shrink-0 items-center gap-2" data-testid="agent-migration-target-controls">
        <TargetSortMenu value={sort} onValueChange={onSortChange} disabled={disabled} />
        <TargetRuntimeFilter
          choices={runtimeChoices}
          value={runtimes}
          onValueChange={onRuntimesChange}
          isDefault={runtimesAreDefault}
          agentName={agentName}
          agentRuntime={agentRuntime}
          disabled={disabled}
        />
        {runtimesAreDefault ? null : <TargetFilterClear onClear={onRuntimesReset} disabled={disabled} />}
      </div>
      {caption ? (
        <Text.Sans
          variant="muted"
          size="caption"
          className="order-3 basis-full text-footnote"
          data-testid="agent-migration-target-order-caption"
        >
          {helperText(formatMessage({ id: "agent.migration.target.sort.caption" }), { why: "consequence", about: "computer" })}
        </Text.Sans>
      ) : null}
    </div>
  );
}
