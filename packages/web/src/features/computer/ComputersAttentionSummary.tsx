import { Button, TextLink } from "@botiverse/raft-ui";
import { Children, useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { READINESS_ATTENTION_UPDATE_AVAILABLE, READINESS_ATTENTION_UPDATE_REQUIRED, currentTimeMs, getRuntimeDisplayName } from "@botiverse/raft-shared";
import type { ReadinessAttentionItem } from "@botiverse/raft-shared";
import { getLocalComputerBridge, useLocalComputerMachineId } from "../../components/machine/localComputer/localComputerStore";
import { useComputersRackFilters } from "../../store/computersRackFilterPreference";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";
import { useProfileStore } from "../../store/profileStore";
import { refusedRecently } from "../../utils/computerVersionTier";
import { formatAttentionItem, formatWaitBackIn, readinessDoLabel } from "../../utils/readinessCopy";
import { SkeletonTextBar } from "../../components/ui/Skeleton";
import Tooltip from "../../components/ui/Tooltip";
import { attentionFirst } from "./computersRackSort";
import { useComputersRackRemembered, useRememberComputersRack } from "./computersRackRemembered";
import { useOrderedMachines } from "./useOrderedMachines";

const SUMMARY_CLASS = "flex flex-col gap-0.5 border-b border-line-hairline px-4 py-2 text-callout text-foreground-muted";
const LINE_CLASS = "flex min-w-0 flex-wrap items-center gap-x-1.5";
// A thing to do: its words take the rest of the line (shortened, whole in a tooltip), its step at the line's end,
// so the steps of all lines line up on the right (as a PanelNotice's actions sit last; Kirby, #triage:#710).
const ITEM_LINE_CLASS = "flex min-w-0 items-center gap-2";
// More things to do than this: one line, "5 computers need attention", that shows them (the Needs attention filter).
// The same for waits: more groups than this are one line, "7 agents waiting on 3 computers".
const MAX_ITEM_LINES = 3;
// The most lines the summary draws: the things to do, then the waits.
const MAX_SUMMARY_LINES = 2 * MAX_ITEM_LINES;

/**
 * #68: the lines above the Computers list, from the server's per-Computer
 * "needs attention" summary. Up to MAX_ITEM_LINES things to do, one line
 * each: what and where ("Update available on oak-linux"), then the step as
 * an outline Button at the line's end (to whoever may see the reason: it opens
 * the Computer), or who acts by name ("Olive can fix it"; by role for a
 * guest: "The computer's owner can fix it") in the same phrase, with how
 * many agents it holds up ("2 agents", or "2 agents can't run" for a viewer
 * who may not see the reason). Never a run of separate things joined by dots
 * (Kirby, #triage:#710). More: one line, "5 computers need attention", a
 * link that applies the Needs attention filter.
 * Waits that clear by themselves follow, one line per Computer and runtime
 * (waitingByRuntime, #triage:#752), in the rack's order, each with its own
 * end: "Codex CLI: 2 agents waiting on elm · back in 6d", or for a wait on
 * the whole Computer (restarting, updating) "1 agent waiting on oak". More
 * than MAX_ITEM_LINES groups: one line, "7 agents waiting on 3 computers ·
 * back in 2h" (the earliest known end). A server that does not group them
 * yet: one line, "4 agents waiting · back in 6d". Nothing without a summary
 * (an older server) or with nothing to say.
 * Each thing to do appears once, where it is acted on (Kirby, #triage:#748):
 * a line here only for what the Computer's own row (list or card) does not
 * already show (rowShowsItem). The header's "N need attention" and the Needs
 * attention filter still count everything, so a Computer whose items are all
 * on its row (an offline one) is still found through them.
 * While the computers load, it keeps the lines it had the last time they
 * loaded on this server (computersRackRemembered), so the list below does not
 * move when they arrive: none, or a bar in each line it had.
 */
export function ComputersAttentionSummary() {
  const { formatMessage } = useIntl();
  const machines = rackOrder(useOrderedMachines(), useLocalComputerMachineId());
  const machinesLoading = useMachineStore((s) => s.loading);
  const machinesLoaded = useMachineStore((s) => s.loadStatus === "loaded" && !s.loading);
  const setFilters = useComputersRackFilters((s) => s.set);
  const showAttention = useCallback(() => setFilters({ status: "attention" }), [setFilters]);
  const summarized = machines.filter((machine): machine is SummarizedMachine => Boolean(machine.attention));
  const flagged = summarized.filter((machine) => machine.attention.count > 0);
  // What the rows do not already show: each flagged Computer's items, less those its row shows.
  const nowMs = currentTimeMs();
  const flaggedItems = flagged.map((machine) => ({ machine, items: machine.attention.items.filter((item) => !rowShowsItem(machine, item, nowMs)) }));
  const flaggedElsewhere = flaggedItems.filter(({ items }) => items.length > 0);
  const itemCount = flaggedElsewhere.reduce((sum, { items }) => sum + items.length, 0);
  const oneLineEach = itemCount > 0 && itemCount <= MAX_ITEM_LINES;
  const waiting = waitingLines(summarized);
  const rememberedLines = useComputersRackRemembered("attentionLines");
  useRememberComputersRack("attentionLines", machinesLoaded ? (oneLineEach ? itemCount : itemCount > 0 ? 1 : 0) + waiting.length : null);
  if (machinesLoading) return rememberedLines ? <AttentionSummarySkeleton lines={rememberedLines} /> : null;
  if (itemCount === 0 && waiting.length === 0) return null;

  // Several things to do are one line each, each with its own step right after it (raft-design status.md;
  // Kirby, #triage:#710): never a run joined by dots. Past a few, one line says how many and shows them.
  const itemLines = oneLineEach
    ? flaggedElsewhere.flatMap(({ machine, items }) => items.map((item, index) => ({ machine, item, key: `${machine.id}:${index}` }))).map(({ machine, item, key }) => {
      const { title, who } = formatAttentionItem(formatMessage, item);
      // A viewer who may not see the reason reads what it means for the agents, in place of the bare
      // "Needs attention" ("2 agents can't run on oak", Kirby #triage:#748); whoever may see it reads the reason.
      const hiddenReasonAgents = !item.code && item.agentCount > 0;
      const what = hiddenReasonAgents
        ? formatMessage({ id: "readiness.attention.agentsCantRunOn" }, { count: item.agentCount, computer: machine.name })
        : formatMessage({ id: "readiness.attention.onComputer" }, { title, computer: machine.name });
      const agents = item.code && item.agentCount > 0 ? formatMessage({ id: "machine.rack.agentCount" }, { count: item.agentCount }) : null;
      // Whoever may see the reason gets the step (on the Computer's page) as a Button; anyone else reads who acts
      // within the same phrase ("2 agents can't run on oak · Olive can fix it"), no Button.
      const phrase = [agents, item.code ? null : who].reduce<string>(
        (text, part) => (part ? formatMessage({ id: "readiness.attention.itemWithWho" }, { title: text, who: part }) : text),
        what,
      );
      return (
        <div key={key} className={ITEM_LINE_CLASS} data-testid="computers-attention-line">
          <Tooltip content={phrase}>
            <span className="min-w-0 flex-1 truncate" data-testid="computers-attention-what">{phrase}</span>
          </Tooltip>
          {item.code ? (
            <OpenComputerButton machineId={machine.id}>{readinessDoLabel(formatMessage, item.action)}</OpenComputerButton>
          ) : null}
        </div>
      );
    })
    : null;

  return (
    <div className={SUMMARY_CLASS} data-testid="computers-attention-summary">
      {itemLines}
      {itemCount > 0 && !itemLines ? (
        <div className={LINE_CLASS} data-testid="computers-attention-line">
          <TextLink variant="strong" onClick={showAttention} data-testid="computers-attention-filter">
            {formatMessage({ id: "readiness.attention.computers" }, { count: flagged.length })}
          </TextLink>
        </div>
      ) : null}
      {waiting.map((line) => {
        const backIn = formatWaitBackIn(formatMessage, line.waitingUntil, nowMs);
        return (
          <Dotted key={line.key} testId="computers-waiting-line">
            <span key="waiting">{waitingText(formatMessage, line)}</span>
            {backIn ? <span key="back">{backIn}</span> : null}
          </Dotted>
        );
      })}
    </div>
  );
}

/**
 * The rack's order with no sort or grouping chosen (ComputersRackList): this
 * device (pinned only where the shell can drive it, as the list pins it), the
 * online Computers (the viewer's own, the rest; those needing attention
 * first), then the offline section.
 */
function rackOrder(machines: readonly Machine[], localMachineId: string | null): Machine[] {
  const ordered = attentionFirst(machines, localMachineId);
  const thisDeviceId = getLocalComputerBridge()?.hostCapable === true ? localMachineId : null;
  const leads = (machine: Machine) => machine.id === thisDeviceId || machine.status === "online";
  return [...ordered.filter(leads), ...ordered.filter((machine) => !leads(machine))];
}

type SummarizedMachine = Machine & { attention: NonNullable<Machine["attention"]> };

/**
 * A line of waiting agents (`waitingUntil`: the earliest known end):
 * - `group`: one runtime's on a Computer, or the whole Computer's (no `runtime`: restarting, updating);
 * - `computers`: all of them, on `computers` Computers (more than MAX_ITEM_LINES groups);
 * - `total`: all of them, from a server that does not group them yet.
 */
type WaitingLine = { key: string; agentCount: number; waitingUntil?: number } & (
  | { kind: "group"; computer: string; runtime?: string }
  | { kind: "computers"; computers: number }
  | { kind: "total" }
);

/** The summary's waiting lines: Computers in the order given, each one's groups in the server's order. */
function waitingLines(machines: readonly SummarizedMachine[]): WaitingLine[] {
  const waiting = machines.filter((machine) => machine.attention.waitingAgents > 0);
  if (waiting.length === 0) return [];
  const agentCount = waiting.reduce((sum, machine) => sum + machine.attention.waitingAgents, 0);
  const waitingUntil = waiting.reduce<number | undefined>((earliest, machine) => {
    const until = machine.attention.waitingUntil;
    return until !== undefined && (earliest === undefined || until < earliest) ? until : earliest;
  }, undefined);
  if (!waiting.some((machine) => machine.attention.waitingByRuntime)) return [{ kind: "total", key: "total", agentCount, waitingUntil }];
  // A Computer without groups beside some with them: its total, as a wait on the whole Computer.
  const groups = waiting.flatMap((machine) => (machine.attention.waitingByRuntime ?? [{ agentCount: machine.attention.waitingAgents, waitingUntil: machine.attention.waitingUntil }])
    .map((group, index): WaitingLine => ({ ...group, kind: "group", key: `${machine.id}:${index}`, computer: machine.name })));
  return groups.length > MAX_ITEM_LINES ? [{ kind: "computers", key: "computers", agentCount, waitingUntil, computers: waiting.length }] : groups;
}

function waitingText(formatMessage: IntlShape["formatMessage"], line: WaitingLine): string {
  const count = line.agentCount;
  switch (line.kind) {
    case "total":
      return formatMessage({ id: "readiness.attention.waiting" }, { count });
    case "computers":
      return formatMessage({ id: "readiness.attention.waitingOnComputers" }, { count, computers: line.computers });
    case "group":
      return line.runtime === undefined
        ? formatMessage({ id: "readiness.attention.waitingOnComputer" }, { count, computer: line.computer })
        : formatMessage({ id: "readiness.attention.waitingOnRuntime" }, { count, computer: line.computer, runtime: getRuntimeDisplayName(line.runtime) });
  }
}

/**
 * Whether the Computer's own row (list or card) already shows `item`, with its
 * step or with whoever acts on it (#triage:#748, Kirby 13c0d710):
 * - Offline: the row says "Offline · last seen …" with whose it is and, for
 *   whoever may manage it, the restart command: the offline block and an
 *   update (which waits until it is back) are left to it. Anything else (a
 *   login's block while it is only reconnecting) stays.
 *   Not one the server refused at connect for its version (recently): the row
 *   shows "Update required" but not its step (a reinstall), so that stays here.
 * - Online, an update available or required but not enforced yet: the row's
 *   "→ v…" or "Update required" (its deadline in the tooltip), with Upgrade
 *   for whoever may manage it, the owner line for anyone else. A viewer who may
 *   not see the reason gets the item without its code: an update step on an
 *   online Computer whose floor is not enforced is that update.
 * Everything else stays: too old (enforced), a login to verify (the usage card
 * opened from a shared login's cell has the portal link but no Verify account
 * button), a missing runtime, an unavailable model, an unknown code, and what
 * a viewer who may not see the reason reads otherwise.
 */
/** What an offline Computer's row says for it: Offline (with the restart step), and an update that waits until it is back. */
const OFFLINE_ROW_CODES: ReadonlySet<string> = new Set(["computer_offline", READINESS_ATTENTION_UPDATE_AVAILABLE, READINESS_ATTENTION_UPDATE_REQUIRED]);

function rowShowsItem(machine: Machine, item: ReadinessAttentionItem, nowMs: number): boolean {
  if (machine.status !== "online") {
    if (refusedRecently(machine.versionRefusedAt, nowMs)) return false;
    // Without a code (a viewer who may not see the reason), the row's Offline and whose it is say it.
    return item.code === undefined || OFFLINE_ROW_CODES.has(item.code);
  }
  if (machine.isComputer !== true) return false;
  if (item.code === READINESS_ATTENTION_UPDATE_AVAILABLE || item.code === READINESS_ATTENTION_UPDATE_REQUIRED) return true;
  return item.code === undefined && item.action === "update_computer" && machine.versionGate?.enforced !== true;
}

/** The summary's lines while the computers load: a bar in each, in the line's own type, so each is the loaded line's height. */
function AttentionSummarySkeleton({ lines }: { lines: number }) {
  return (
    <div className={SUMMARY_CLASS} aria-hidden="true" data-testid="computers-attention-summary-loading">
      {Array.from({ length: Math.min(lines, MAX_SUMMARY_LINES) }, (_, index) => (
        <div key={index} className={LINE_CLASS}><span><SkeletonTextBar className={index === 0 ? "w-56" : "w-40"} /></span></div>
      ))}
    </div>
  );
}

/** The step, on the Computer's page (for whoever may see the reason): the status row's chip-height outline Button. */
function OpenComputerButton({ machineId, children }: { machineId: string; children: ReactNode }) {
  const openProfile = useProfileStore((s) => s.openProfile);
  const open = useCallback(() => openProfile("computer", machineId), [openProfile, machineId]);
  return (
    <Button variant="outline" size="compact" className="shrink-0" onClick={open} data-testid="computers-attention-action">
      {children}
    </Button>
  );
}

/** Parts on one line, joined by a middle dot (empty children are left out). */
function Dotted({ children, testId }: { children: ReactNode; testId: string }) {
  const parts = Children.toArray(children);
  return (
    <div className={LINE_CLASS} data-testid={testId}>
      {parts.map((part, index) => (
        <span key={index} className="contents">
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          {part}
        </span>
      ))}
    </div>
  );
}
