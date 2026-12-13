import { memo, useCallback, useId, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PickerTriggerButton,
  SidebarItem,
  SidebarItemContent,
  SidebarItemMeta,
  SidebarItemSubtitle,
  SidebarItemTitle,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { ArrowDownRight, ArrowDownWideNarrow, ArrowUpNarrowWide, ArrowUpRight, ChevronDown } from "lucide-react";
import { MoreMenuChoices } from "../../components/ui/ListToolbarParts";
import type { MessageId } from "../../i18n/messages/en";
import { useUsageFormat } from "../agent/agentUsageHooks";
import { SidebarCellList } from "../sidebar/rows/SidebarCellList";
import { MemberEntryAppTag, MemberEntryAvatar, MemberEntryRoleWord } from "./MemberEntryParts";
import { MemberMenuTrigger } from "./MemberMenuTrigger";
import { DEFAULT_USAGE_SORT, USAGE_NOTE, firstUsageSort, usageGroups } from "./membersAgentUsageModel";
import type { AgentUsageListRow, MembersAgentUsage, UsageSort, UsageSortKey } from "./membersAgentUsageModel";
import type { MembersAgentUsageState } from "./useMembersAgentUsage";
import type { MemberEntry, MemberGroup } from "./membersPageModel";

// Members › Agents › Usage on a phone (#proj-o11y:#63, the phone app's
// layout, relayed by Lagoon): under the summary card the agents, most tokens
// first, each a phone row (the sidebar row Members uses on a phone) with its
// tokens, a bar of its share of the total and its change; the sort in a menu,
// not in column headings. A row opens the agent at its Usage tab.

/**
 * What the phone's sort offers, as the app's does (Lagoon, #proj-o11y:#63):
 * the desktop's sortable columns but Share (it sorts as Tokens) and Context.
 */
const PHONE_SORT_KEYS = ["tokens", "perTurn", "change", "name"] as const satisfies readonly UsageSortKey[];

/** Every key's name, for the trigger too when the desktop's headings picked one the menu doesn't offer. */
const SORT_KEY_LABEL: Record<UsageSortKey, MessageId> = {
  tokens: "members.usage.column.tokens",
  change: "members.usage.sort.change",
  name: "members.usage.sort.name",
  share: "members.usage.column.share",
  perTurn: "agent.usage.perTurn",
  context: "agent.usage.context",
};

function directionLabel(key: UsageSortKey, direction: UsageSort["direction"]): MessageId {
  if (key === "name") return direction === "ascending" ? "members.usage.sort.nameAsc" : "members.usage.sort.nameDesc";
  return direction === "descending" ? "members.usage.sort.highFirst" : "members.usage.sort.lowFirst";
}

/**
 * The sort: a filter button that shows its value (Raft DS › Select ›
 * Filters), filled once it is off its default, opening a menu with the key
 * and, in its own group, the order (as Computers' sort). A new key starts at
 * its own first order, as a column heading's first click does on a desktop.
 */
function MembersUsageSortMenu({ sort, onSort }: { sort: UsageSort; onSort: (sort: UsageSort) => void }) {
  const { formatMessage } = useIntl();
  const keyOptions = useMemo(
    () => PHONE_SORT_KEYS.map((value) => ({ value, label: formatMessage({ id: SORT_KEY_LABEL[value] }) })),
    [formatMessage],
  );
  const directions = useMemo<readonly UsageSort["direction"][]>(
    () => (sort.key === "name" ? ["ascending", "descending"] : ["descending", "ascending"]),
    [sort.key],
  );
  const directionOptions = useMemo(
    () => directions.map((value) => ({ value, label: formatMessage({ id: directionLabel(sort.key, value) }) })),
    [directions, formatMessage, sort.key],
  );
  const chooseKey = useCallback((key: UsageSortKey) => {
    if (key !== sort.key) onSort({ key, direction: firstUsageSort(key) });
  }, [onSort, sort.key]);
  const chooseDirection = useCallback((direction: UsageSort["direction"]) => onSort({ key: sort.key, direction }), [onSort, sort.key]);
  const keyLabel = formatMessage({ id: SORT_KEY_LABEL[sort.key] });
  const applied = sort.key !== DEFAULT_USAGE_SORT.key || sort.direction !== DEFAULT_USAGE_SORT.direction;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<PickerTriggerButton data-has-value={applied ? "" : undefined} />}
        aria-label={formatMessage({ id: "members.usage.sort.label" }, { sort: keyLabel, order: formatMessage({ id: directionLabel(sort.key, sort.direction) }) })}
        data-testid="members-usage-sort"
      >
        {/* The order at a glance: wide to narrow is highest (or Z) first. */}
        {sort.direction === "descending"
          ? <ArrowDownWideNarrow aria-hidden className="size-3.5" data-order="descending" />
          : <ArrowUpNarrowWide aria-hidden className="size-3.5" data-order="ascending" />}
        <span>{keyLabel}</span>
        <span data-picker-trigger-indicator=""><ChevronDown aria-hidden className="size-3" /></span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="members-usage-sort-menu">
        <MoreMenuChoices
          heading={formatMessage({ id: "ui.listToolbar.sort" })}
          value={sort.key}
          options={keyOptions}
          onValueChange={chooseKey}
          testId="members-usage-sort-key"
        />
        <DropdownMenuSeparator />
        <MoreMenuChoices
          heading={null}
          label={formatMessage({ id: "ui.listToolbar.order" })}
          value={sort.direction}
          options={directionOptions}
          onValueChange={chooseDirection}
          testId="members-usage-sort-order"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * An agent's share of all the listed agents' tokens, as a bar. Hand-drawn:
 * raft-ui's Meter is an allowance (it turns orange from 80% and when full),
 * which a share is not; this takes Meter's track and its sticker fill
 * (`fill-medium`, the 1.5px ink edge, `info`), 6px as its `sm` size. The
 * row's words say the share for a screen reader.
 */
function ShareBar({ share }: { share: number | null }) {
  return (
    <span aria-hidden="true" className="relative block h-1.5 min-w-0 flex-1 overflow-hidden rounded-sticker bg-fill-medium" data-testid="members-usage-share-bar">
      {share !== null && share > 0 ? (
        <span
          className="block h-full min-w-1.5 rounded-[inherit] bg-info inset-ring-[1.5px] inset-ring-sticker-ink"
          style={{ width: `${Math.min(100, share * 100)}%` }}
          data-share={share}
        />
      ) : null}
    </span>
  );
}

const UsagePhoneRow = memo(function UsagePhoneRow({ entry, row, changeLabel, onOpen }: {
  entry: MemberEntry;
  row: AgentUsageListRow;
  /** "vs prior period" or "vs week earlier", the change's name. */
  changeLabel: string;
  onOpen: (entry: MemberEntry) => void;
}) {
  const { formatMessage } = useIntl();
  const format = useUsageFormat();
  const id = useId();
  const handleClick = useCallback(() => onOpen(entry), [entry, onOpen]);
  const note = row.noUsage === null ? null : USAGE_NOTE[row.noUsage];
  return (
    <MemberMenuTrigger
      entry={entry}
      render={<SidebarItem type="button" wrap />}
      onClick={handleClick}
      aria-label={formatMessage({ id: "members.page.openProfile" }, { name: entry.name })}
      aria-describedby={`${id}-meta ${id}-tokens ${id}-second`}
      data-testid={`members-usage-row-${entry.id}`}
      data-member-entry-id={entry.id}
      data-slot="sidebar-item"
      className="w-full"
    >
      <MemberEntryAvatar entry={entry} context="sidebar-list" />
      <SidebarItemContent stacked>
        <span className="flex min-w-0 items-baseline gap-1">
          <SidebarItemTitle data-testid="member-entry-name">{entry.name}</SidebarItemTitle>
          <span id={`${id}-meta`} className="contents">
            <MemberEntryRoleWord entry={entry} className="shrink-0 text-caption font-medium text-foreground-hint" />
            <MemberEntryAppTag entry={entry} className="self-center" />
          </span>
          <SidebarItemMeta id={`${id}-tokens`} className="pl-2 text-foreground" data-testid="members-usage-tokens">
            <span className="sr-only">{formatMessage({ id: "members.usage.column.tokens" })}</span>
            {row.tokens === null ? format.dash : format.tokens(row.tokens)}
          </SidebarItemMeta>
        </span>
        {note ? (
          // Why there are no figures, as the desktop's row says it.
          <SidebarItemSubtitle id={`${id}-second`} data-testid={note.testId}>{formatMessage({ id: note.labelId })}</SidebarItemSubtitle>
        ) : (
          <span id={`${id}-second`} className="flex h-lh min-w-0 items-center gap-3 text-footnote">
            {/* The share in words for a screen reader, label then value, as the desktop's cells say it. */}
            <span className="sr-only">{formatMessage({ id: "members.usage.column.share" })}</span>
            <span className="sr-only">{row.share === null ? format.dash : format.percent(row.share)}</span>
            <ShareBar share={row.share} />
            <span className="flex w-[72px] shrink-0 items-center justify-end gap-1" data-testid="members-usage-change-cell">
              <span className="sr-only">{changeLabel}</span>
              {row.change === null ? null : row.change >= 0
                ? <ArrowUpRight className="size-3 shrink-0 text-foreground-muted" aria-hidden="true" />
                : <ArrowDownRight className="size-3 shrink-0 text-foreground-muted" aria-hidden="true" />}
              <span className="font-mono text-mono-meta text-foreground tabular-nums">{row.change === null ? format.dash : format.change(row.change)}</span>
            </span>
          </span>
        )}
      </SidebarItemContent>
    </MemberMenuTrigger>
  );
});

/**
 * The phone's list under the summary: a line with the agents' count and the
 * sort, then the page's groups (one, ungrouped, by default) of the agents the
 * server answered for, each sorted, and the desktop's footnote on Share.
 */
export function MembersAgentUsagePhoneList({ usage, figures, groups, heading, onOpen }: {
  usage: MembersAgentUsageState;
  figures: MembersAgentUsage;
  groups: readonly MemberGroup[];
  heading: (group: MemberGroup) => ReactNode;
  onOpen: (entry: MemberEntry) => void;
}) {
  const { formatMessage, locale } = useIntl();
  const { view, sort, setSort, selected } = usage;
  const shown = useMemo(() => usageGroups(groups, figures.rows, selected, sort, locale), [figures.rows, groups, locale, selected, sort]);
  const listed = useMemo<MemberGroup>(
    () => ({ key: "usage", label: { id: "layout.sidebar.agents" }, entries: shown.flatMap((group) => group.entries) }),
    [shown],
  );
  const changeLabel = formatMessage({ id: view.day ? "members.usage.column.vsDay" : "members.usage.column.vsPrior" });
  return (
    <section data-testid="members-usage-phone-list">
      <div className="flex min-w-0 items-center justify-between gap-3 px-5 pt-4" data-testid="members-usage-list-head">
        {/* The page's group heading: what the rows are, and how many. */}
        <div className="min-w-0">{heading(listed)}</div>
        <MembersUsageSortMenu sort={sort} onSort={setSort} />
      </div>
      {shown.map((group) => (
        <section key={group.key} data-testid={`members-usage-group-${group.key}`}>
          {group.label ? <div className="px-5 pt-3">{heading(group)}</div> : null}
          <SidebarCellList data-testid="members-usage-phone-rows">
            {group.entries.map((entry) => (
              <UsagePhoneRow
                key={entry.id}
                entry={entry}
                row={figures.rows.get(entry.id)!}
                changeLabel={changeLabel}
                onOpen={onOpen}
              />
            ))}
          </SidebarCellList>
        </section>
      ))}
      <Text.Mono size="meta" variant="muted" className="mx-5 mt-1" data-testid="members-usage-footnote">
        {helperText(formatMessage({ id: "members.usage.footnote" }, { count: figures.visible }), { why: "audience", about: "usage share" })}
      </Text.Mono>
    </section>
  );
}
