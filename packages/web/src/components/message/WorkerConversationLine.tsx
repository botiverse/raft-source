import { useCallback, useMemo, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { TriangleAlert } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger, ScrollArea, Text } from "@botiverse/raft-ui";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useAgentStore } from "../../store/agentStore";
import { useAppearanceStore } from "../../store/appearanceStore";
import AvatarSlot from "../ui/AvatarSlot";
import { WorkingFaces } from "../layout/WorkingNowSummary";
import { combineWorkerLines, formatConversationWorkerLine } from "../agent/workerObservabilityText";
import type { WorkerLineParts } from "../agent/workerObservabilityText";
import { useConversationWorkerStates } from "./conversationWorkerState";
import type { WorkerConversationTarget } from "./conversationWorkerState";

/** An agent as the conversation names it: the channel's member list (another server's agents in a joint channel too), else this server's agents. */
export interface WorkerLineAgent {
  name?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
}

/**
 * Worker v1 (docs/contracts/worker-events.md, the conversation's line; Kirby,
 * Sage, Tenny 2026-11-25): at the typing line's spot, in its ink, who handles
 * this conversation through a Worker. One agent: its line; several: ONE line,
 * "2 Workers are handling this", the longest time or the most urgent warning.
 * Either way the line is a button, named by its sentence, that opens a
 * popover with one row per agent; a row opens that agent's page (as Working
 * now's rows do). An agent is named as message rows name it (`agentById`, the
 * channel's members); one that can't be named is "A Worker" (Sage), never a
 * generic handle. With Live agent activity off the line stays, reduced (no
 * tool). Only the "who" part is cut when the line is too long.
 */
export function WorkerConversationLine({
  target,
  typingAgentIds,
  agentById,
  inkClassName,
  hidden = false,
}: {
  target: WorkerConversationTarget | null | undefined;
  typingAgentIds: ReadonlySet<string>;
  agentById?: ReadonlyMap<string, WorkerLineAgent>;
  /** The typing line's ink (text size and colour), so the two read the same in one slot. */
  inkClassName: string;
  /** Someone types here: the typing line has the slot (still reading and listening, drawing nothing). */
  hidden?: boolean;
}) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const reduced = !useAppearanceStore((state) => state.showLiveAgentActivityBar);
  const { states, nowMs } = useConversationWorkerStates(target);
  const agents = useAgentStore((state) => state.agents);
  const rows = useMemo(() => states.flatMap((held) => {
    const { agentId } = held.state;
    if (typingAgentIds.has(agentId)) return [];
    const agent: WorkerLineAgent | undefined = agentById?.get(agentId) ?? agents.find((item) => item.id === agentId);
    const handle = agent?.name || null;
    const parts = formatConversationWorkerLine(formatMessage, held, handle, nowMs, reduced);
    if (!parts) return [];
    return [{
      agentId,
      // An agent that can't be named: "A Worker of an agent here" (Sage); its row opens nothing.
      agentName: handle ? agent?.displayName || handle : formatMessage({ id: "conversation.worker.unknownAgentRow" }),
      named: handle !== null,
      agentAvatarUrl: agent?.avatarUrl ?? null,
      worker: handle ? held.state.worker ?? null : null,
      parts,
    }];
  }), [agentById, agents, formatMessage, nowMs, reduced, states, typingAgentIds]);
  const [open, setOpen] = useState(false);
  const openAgent = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const agentId = event.currentTarget.dataset.agentId;
    if (!agentId) return;
    setOpen(false);
    nav.toAgent(agentId);
  }, [nav]);
  if (hidden || rows.length === 0) return null;
  const line = rows.length === 1 ? rows[0]!.parts : combineWorkerLines(formatMessage, rows.map((row) => row.parts));
  const label = `${line.who} · ${line.tail}`;
  return (
    <div data-testid="worker-conversation-line" data-tone={line.tone} data-count={rows.length} className="flex h-6 min-w-0 items-center px-5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-testid="worker-conversation-trigger"
          aria-label={label}
          className="group pointer-events-auto -mx-1 flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-control px-1 text-left outline-none focus-visible:shadow-focus open-popup:bg-fill-medium"
        >
          <WorkingFaces items={rows} still testId="worker-conversation-faces" />
          <LineText parts={line} inkClassName={inkClassName} hoverUnderline />
        </PopoverTrigger>
        {open ? (
          <PopoverContent side="top" align="start" role="dialog" aria-label={formatMessage({ id: "conversation.worker.popoverTitle" })} className="w-[300px] p-0" data-testid="worker-conversation-popover">
            <div className="flex min-h-11 items-center border-b border-line-seam px-4 py-2.5 text-headline">
              {formatMessage({ id: "conversation.worker.popoverTitle" })}
            </div>
            {/* Every named row is a button that takes focus, so the area is no tab stop. */}
            <ScrollArea tabIndex={-1} className="max-h-[min(60vh,420px)]">
              <ul className="m-0 flex list-none flex-col p-0 py-1.5">
                {rows.map((row) => {
                  const content = (
                    <>
                      <AvatarSlot context="compact-row" type="agent" agentAvatarUrl={row.agentAvatarUrl} presence="busy" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex items-baseline gap-1.5">
                          <span className="truncate text-callout font-bold text-foreground">{row.agentName}</span>
                          {row.worker ? <Text.Mono size="meta">{row.worker}</Text.Mono> : null}
                        </span>
                        <span className="line-clamp-2 text-footnote"><LineText parts={row.parts} inkClassName={inkClassName} wrap /></span>
                      </span>
                    </>
                  );
                  return (
                    <li key={row.agentId} data-testid="worker-conversation-popover-row" data-agent-id={row.agentId}>
                      {row.named ? (
                        <button
                          type="button"
                          data-agent-id={row.agentId}
                          onClick={openAgent}
                          className="flex w-full items-start gap-3 px-4 py-2 text-left outline-none hover:bg-brand-soft focus-visible:bg-brand-soft"
                        >
                          {content}
                        </button>
                      ) : (
                        <div className="flex w-full items-start gap-3 px-4 py-2">{content}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </ScrollArea>
          </PopoverContent>
        ) : null}
      </Popover>
    </div>
  );
}

/** `who · tail`: the who part cut first; the tail (time, who waits, the warning with its icon, semibold) whole. */
function LineText({ parts, inkClassName, wrap = false, hoverUnderline = false }: { parts: WorkerLineParts; inkClassName: string; wrap?: boolean; hoverUnderline?: boolean }) {
  const warnAll = parts.tone === "warning" && parts.scope === "all";
  const warnTail = parts.tone === "warning";
  const hover = hoverUnderline ? "decoration-[1.5px] underline-offset-[3px] group-hover:underline" : "";
  const who = warnAll
    ? <span className={`text-footnote font-semibold text-warning-strong ${wrap ? "" : "min-w-0 truncate"} ${hover}`} data-testid="worker-line-who">{parts.who}</span>
    : <span className={`${inkClassName} ${wrap ? "" : "min-w-0 truncate"} ${hover}`} data-testid="worker-line-who">{parts.who}</span>;
  const tail = warnTail ? (
    <span className={`text-footnote font-semibold text-warning-strong ${wrap ? "" : "shrink-0 whitespace-nowrap"}`} data-testid="worker-line-tail">
      <TriangleAlert aria-hidden className="me-0.5 inline size-3.5 align-[-2px]" />
      {parts.tail}
    </span>
  ) : (
    <span className={`${inkClassName} ${wrap ? "" : "shrink-0 whitespace-nowrap"}`} data-testid="worker-line-tail">{parts.tail}</span>
  );
  return (
    <span className={wrap ? "min-w-0" : "flex min-w-0 items-center"}>
      {who}
      <span className={`${inkClassName} shrink-0 whitespace-pre`}>{" · "}</span>
      {tail}
    </span>
  );
}
