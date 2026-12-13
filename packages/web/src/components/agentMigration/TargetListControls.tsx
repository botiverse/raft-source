import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowDownAZ, Gauge, Sparkles, X } from "lucide-react";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItemCount,
  DropdownMenuItemLabel,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  PickerTriggerButton,
} from "@botiverse/raft-ui";
import { cn } from "@botiverse/raft-ui/cn";
import { RackRuntimeMark } from "../machine/rack/RackRuntimeUsage";
import { rackRuntimeMarkKey } from "../machine/rack/runtimeMarks";
import Tooltip from "../ui/Tooltip";
import { useDeferredTooltip } from "../ui/DeferredTooltip";
import type { MessageId } from "../../i18n/messages";
import { PixelAgentIcon } from "./PixelAgentIcon";
import { TARGET_SORTS } from "./targetOrder";
import type { TargetRuntimeChoice, TargetSort } from "./targetOrder";

/*
 * The Move dialog's list toolbar (#wg-agent-migration:#33 v7): one row while
 * the search keeps its room (else the controls wrap under it, #37), every
 * control as tall as the search box beside it (34px with a mouse, 44px by
 * touch), the sort and the runtime filter icon-only, each filled info-soft
 * once it differs from its default (DS › Select › Filters), the filter's ×
 * only then. raft-ui has no slot for controls beside ChoiceList's search, so
 * TargetComputerList lays them in its row (a raft-ui follow-up).
 */

/** A PickerTriggerButton as tall and as wide as the search box is tall. */
const SQUARE = "h-control w-control px-0 text-foreground";

const SORT_LABEL_IDS: Record<TargetSort, MessageId> = {
  recommended: "agent.migration.target.sort.recommended",
  usage: "agent.migration.target.sort.usage",
  agents: "agent.migration.target.sort.agents",
  name: "machine.rack.sort.name",
};

/** Each sort's icon (Lucide, and the pixel face for agents), on its button and in its menu. */
export function TargetSortIcon({ sort, size }: { sort: TargetSort; size: "button" | "menu" }) {
  const className = size === "button" ? "size-[18px] pointer-coarse:size-5" : "size-4";
  if (sort === "agents") {
    // Whole pixels at each size: 18px on the button with a mouse, 20px by touch, 16px in the menu.
    if (size === "menu") return <PixelAgentIcon size={16} className="size-4" />;
    return (
      <>
        <PixelAgentIcon size={18} className="size-[18px] pointer-coarse:hidden" />
        <PixelAgentIcon size={20} className="hidden size-5 pointer-coarse:block" />
      </>
    );
  }
  const Icon = sort === "recommended" ? Sparkles : sort === "usage" ? Gauge : ArrowDownAZ;
  return <Icon aria-hidden className={className} data-sort-icon={sort} />;
}

/** The sort: its icon alone on the button ("Sort: Recommended" its name), the choices in a menu headed "Show first". */
export function TargetSortMenu({ value, onValueChange, disabled }: {
  value: TargetSort;
  onValueChange: (value: TargetSort) => void;
  disabled: boolean;
}) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: "machine.rack.sort.label" }, { sort: formatMessage({ id: SORT_LABEL_IDS[value] }) });
  const change = useCallback((next: unknown) => {
    const picked = TARGET_SORTS.find((sort) => sort === next);
    if (picked) onValueChange(picked);
  }, [onValueChange]);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={<PickerTriggerButton data-has-value={value === "recommended" ? undefined : ""} className={SQUARE} />}
        disabled={disabled}
        aria-label={label}
        title={label}
        data-testid="agent-migration-target-sort"
      >
        <TargetSortIcon sort={value} size="button" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={label} data-testid="agent-migration-target-sort-menu">
        <DropdownMenuLabel>{formatMessage({ id: "agent.migration.target.sort.heading" })}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={change}>
          {TARGET_SORTS.map((sort) => (
            <DropdownMenuRadioItem key={sort} value={sort} data-testid={`agent-migration-target-sort-${sort}`}>
              <TargetSortIcon sort={sort} size="menu" />
              <DropdownMenuItemLabel>{formatMessage({ id: SORT_LABEL_IDS[sort] })}</DropdownMenuItemLabel>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RuntimeFilterItem({ choice, checked, last, agentName, agentRuntime, onToggle }: {
  choice: TargetRuntimeChoice;
  checked: boolean;
  /** The one runtime still chosen: it can't be unticked. */
  last: boolean;
  agentName: string;
  agentRuntime: string;
  onToggle: (runtime: string, checked: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  const change = useCallback((next: boolean) => onToggle(choice.runtime, next), [onToggle, choice.runtime]);
  return (
    <DropdownMenuCheckboxItem
      checked={checked}
      onCheckedChange={change}
      disabled={last}
      title={last ? formatMessage({ id: "agent.migration.target.runtime.keepOne" }) : undefined}
      data-testid={`agent-migration-target-runtime-${choice.runtime}`}
    >
      <RackRuntimeMark runtimeId={choice.runtime} className="size-4" />
      <DropdownMenuItemLabel>{getRuntimeDisplayName(choice.runtime)}</DropdownMenuItemLabel>
      {/* Read as "Claude Code, Kirby uses, 9". The agent's runtime may be any id under the entry's name (pi-sdk under Pi). */}
      {choice.runtimes.includes(agentRuntime) ? (
        <>
          <span className="sr-only">, </span>
          <Badge appearance="soft" variant="muted" className="shrink-0">
            {formatMessage({ id: "agent.migration.target.runtime.agentUses" }, { agent: agentName })}
          </Badge>
        </>
      ) : null}
      <span className="sr-only">, </span>
      <DropdownMenuItemCount>{choice.count}</DropdownMenuItemCount>
    </DropdownMenuCheckboxItem>
  );
}

/** The most runtime marks the filter's button shows; past them, "+N" (#wg-agent-migration:#37). */
const MAX_FILTER_MARKS = 2;

/**
 * The runtime filter ("Only computers with"): the chosen runtimes' marks on
 * the button, at most two and then "+N", so the button never takes the search
 * box's room (at 390px six marks cut the box to "Searcl"); its name lists
 * every chosen runtime. Each runtime is a checkbox in its menu with how many
 * computers have it; at least one stays chosen. The default is the agent's
 * own runtime.
 */
export function TargetRuntimeFilter({ choices, value, onValueChange, isDefault, agentName, agentRuntime, disabled }: {
  choices: readonly TargetRuntimeChoice[];
  value: readonly string[];
  onValueChange: (value: string[]) => void;
  isDefault: boolean;
  agentName: string;
  agentRuntime: string;
  disabled: boolean;
}) {
  const { formatMessage, formatList } = useIntl();
  const runtimes = formatList(value.map((runtime) => getRuntimeDisplayName(runtime)), { type: "conjunction" });
  const label = formatMessage({ id: "agent.migration.target.runtime.label" }, { runtimes });
  // The menu is named by its heading: the button's name lists every chosen runtime.
  const heading = formatMessage({ id: "agent.migration.target.runtime.heading" });
  const marks = value.slice(0, MAX_FILTER_MARKS);
  const more = value.length - marks.length;
  const toggle = useCallback((runtime: string, checked: boolean) => {
    const next = choices.map((choice) => choice.runtime).filter((id) => (id === runtime ? checked : value.includes(id)));
    if (next.length > 0) onValueChange(next);
  }, [choices, value, onValueChange]);
  const one = value.length === 1;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={<PickerTriggerButton data-has-value={isDefault ? undefined : ""} className={cn(SQUARE, !one && "w-auto gap-1 px-2")} />}
        disabled={disabled}
        aria-label={label}
        title={label}
        data-testid="agent-migration-target-runtime-filter"
      >
        {marks.map((runtime) => (
          <RackRuntimeMark
            key={runtime}
            runtimeId={runtime}
            className={one ? "size-[18px] pointer-coarse:size-[22px]" : "size-[15px] pointer-coarse:size-[18px]"}
          />
        ))}
        {more > 0 ? (
          <span aria-hidden className="text-footnote font-medium tabular-nums" data-testid="agent-migration-target-runtime-more">
            +{more}
          </span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={heading} data-testid="agent-migration-target-runtime-menu">
        <DropdownMenuLabel>{heading}</DropdownMenuLabel>
        {choices.map((choice) => (
          <RuntimeFilterItem
            key={choice.runtime}
            choice={choice}
            checked={value.includes(choice.runtime)}
            last={one && value[0] === choice.runtime}
            agentName={agentName}
            agentRuntime={agentRuntime}
            onToggle={toggle}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The filter's ×, only while the filter isn't the default: back to the agent's runtime. */
export function TargetFilterClear({ onClear, disabled }: { onClear: () => void; disabled: boolean }) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: "agent.migration.target.runtime.clear" });
  return (
    <Button
      variant="ghost"
      size="icon-lg"
      type="button"
      onClick={onClear}
      disabled={disabled}
      aria-label={label}
      title={label}
      data-testid="agent-migration-target-runtime-clear"
    >
      <X aria-hidden className="size-4 pointer-coarse:size-5" />
    </Button>
  );
}

/** A computer's runtimes as their marks, a signed-out one struck through; named in words for a screen reader. */
export function TargetRuntimeMarks({ runtimes, testId }: {
  runtimes: readonly { runtime: string; signedOut: boolean }[];
  testId?: string;
}): ReactNode {
  const { formatMessage } = useIntl();
  // Dozens of rows: the tooltip mounts only once a row's marks are hovered (as the rack's).
  const { engaged, defaultOpen, onOpenChange, triggerRef, idleProps } = useDeferredTooltip();
  if (runtimes.length === 0) return null;
  const names = runtimes.map(({ runtime, signedOut }) => (signedOut
    ? formatMessage({ id: "agent.migration.target.runtime.signedOut" }, { runtime: getRuntimeDisplayName(runtime) })
    : getRuntimeDisplayName(runtime)));
  // One mark per product: pi, pi-sdk and builtin share Pi's, kimi and kimi-sdk
  // Kimi's; a runtime with no mark keeps its own terminal. The slash shows only
  // when none of a mark's runtimes can run now.
  const marks: { runtime: string; signedOut: boolean }[] = [];
  const byKey = new Map<string, { runtime: string; signedOut: boolean }>();
  for (const { runtime, signedOut } of runtimes) {
    const key = rackRuntimeMarkKey(runtime);
    const seen = byKey.get(key);
    if (seen) {
      seen.signedOut = seen.signedOut && signedOut;
      continue;
    }
    const mark = { runtime, signedOut };
    byKey.set(key, mark);
    marks.push(mark);
  }
  const label = names.join(", ");
  // Every mark is drawn, wrapping only between two marks (#proj-mobile:2786f208,
  // Jasper/Kirby, overriding #533's five then "+N"): a phone has no hover to
  // show the rest, and the runtimes are what a target is judged by.
  const trigger = (
    <span ref={triggerRef} {...(engaged ? undefined : idleProps)} role="img" aria-label={label} className="inline-flex flex-wrap items-center gap-1.5 align-[-2px]" data-testid={testId}>
      {marks.map(({ runtime, signedOut }) => (
        <span key={runtime} className="relative inline-flex" data-signed-out={signedOut ? "" : undefined}>
          <RackRuntimeMark runtimeId={runtime} className="size-3.5 pointer-coarse:size-4" />
          {signedOut ? (
            // The slash across a mark that can't run now: the line's own colour, as the mark is.
            <span aria-hidden className="absolute top-1/2 left-1/2 h-[1.5px] w-[130%] -translate-1/2 -rotate-45 rounded-full bg-current shadow-[0_0_0_1px_var(--color-layer-card)]" />
          ) : null}
        </span>
      ))}
    </span>
  );
  return engaged ? <Tooltip defaultOpen={defaultOpen} onOpenChange={onOpenChange} content={label}>{trigger}</Tooltip> : trigger;
}
