import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { AGENT_SCREEN_MAX_WINDOWS } from "@botiverse/raft-shared";
import type { AgentScreenWindow, AgentScreenWire } from "@botiverse/raft-shared";
import { Badge, Card, CardContent, CardHeader, CardSubtitle, CardTitle, CardTrailing, ScrollArea, Text } from "@botiverse/raft-ui";
import { Monitor } from "lucide-react";
import Banner from "../ui/Banner";
import EmptyState from "../ui/EmptyState";
import { formatRelativeTime } from "../../utils/relativeTime";
import { useAgentScreen } from "./useAgentScreen";

// The Activity tab's Screen view (docs/contracts/agent-screen.md): the windows
// a Bottega agent saw when it took its latest step, drawn to be read as the
// Bottega desktop app draws them. A bar of what each window costs in the
// prompt against the screen's budget; then one card per window in the order
// the model reads them, named by its app (in the app's hue), its title and
// what it holds, folding from its header, its lines exactly as the model read
// them. What the agent did with them is in the Raw log beside it.

const HUES = ["cyan", "lavender", "orange", "lime", "pink", "yellow", "red", "stone"] as const;
const APP_HUES: Record<string, typeof HUES[number]> = { raft: "cyan", notes: "lavender", editor: "orange", terminal: "lime" };

/** One hue per app, the same on every screen: the bar's segment, the card's edge and its app name. */
function hueOf(app: string): string {
  let hash = 0;
  for (const char of app) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return `var(--palette-${APP_HUES[app] ?? HUES[hash % HUES.length]}-500)`;
}

const windowName = (win: AgentScreenWindow) => (win.title && win.title !== win.app ? `${win.app} · ${win.title}` : win.app);

/** The prompt by window, as one bar: each on-screen window's share, in the order the model reads them, the unspent budget dashed, a tick where the budget ends. */
function ScreenMeter({ screen, onPick }: { screen: AgentScreenWire; onPick: (id: string) => void }) {
  const { formatMessage, formatNumber } = useIntl();
  const costed = screen.windows.filter((win) => win.onScreen && win.tokens > 0);
  const used = costed.reduce((sum, win) => sum + win.tokens, 0);
  const free = Math.max(0, screen.budget - used);
  // One scale end to end: the budget, unless the windows spent past it.
  const scale = Math.max(screen.budget, used, 1);
  return (
    <div role="group" aria-label={formatMessage({ id: "agent.screen.meter" })} className="relative flex h-3 gap-0.5" data-testid="agent-screen-meter">
      {costed.map((win) => {
        const label = formatMessage({ id: "agent.screen.segment" }, { window: windowName(win), tokens: formatNumber(win.tokens) });
        return (
          <button
            type="button"
            key={win.id}
            className="min-w-0.5 cursor-pointer rounded-xs opacity-85 transition-[opacity,transform] hover:scale-y-125 hover:opacity-100"
            style={{ flex: `${win.tokens} 0 0`, background: hueOf(win.app) }}
            title={label}
            aria-label={label}
            onClick={() => onPick(win.id)}
          />
        );
      })}
      {free > 0 ? (
        <div className="min-w-0 rounded-xs border border-dashed border-line-strong" style={{ flex: `${free} 0 0` }} title={formatMessage({ id: "agent.screen.free" }, { tokens: formatNumber(free) })} />
      ) : null}
      {screen.budget > 0 ? (
        <div className="pointer-events-none absolute -inset-y-1 -ml-px w-0.5 rounded-full bg-foreground" style={{ left: `${(screen.budget / scale) * 100}%` }} />
      ) : null}
    </div>
  );
}

/** The block under the title bar, with the mark where lines were cut to keep the screen within its cap. */
function WindowLines({ win }: { win: AgentScreenWindow }) {
  const { formatMessage } = useIntl();
  const at = win.cut ? win.cut.at : win.lines.length;
  const head = win.lines.slice(0, at);
  const tail = win.lines.slice(at);
  const block = (lines: string[]) => (
    <Text.Mono render={<pre />} size="code" className="m-0 whitespace-pre-wrap break-words">{lines.join("\n")}</Text.Mono>
  );
  return (
    <>
      {head.length > 0 ? block(head) : null}
      {win.cut ? (
        <Text.Mono size="meta" variant="note" className="py-1 italic" data-testid="agent-screen-cut">
          {formatMessage({ id: "agent.screen.cut" }, { lines: win.cut.lines })}
        </Text.Mono>
      ) : null}
      {tail.length > 0 ? block(tail) : null}
    </>
  );
}

function WindowCard({ win, step }: { win: AgentScreenWindow; step: number }) {
  const { formatMessage, formatNumber } = useIntl();
  const [shut, setShut] = useState(false);
  const hue = hueOf(win.app);
  // Just repainted: the window whose change the model saw at this step.
  const fresh = win.onScreen && step > 0 && win.changedAt === step;
  const open = win.onScreen && !shut && win.lines.length > 0;
  const edge = useMemo(() => ({ borderColor: `color-mix(in oklch, ${hue} ${fresh ? 70 : 30}%, var(--color-line-hairline))` }), [hue, fresh]);
  const ink = useMemo(() => ({ color: `color-mix(in oklch, ${hue} 70%, var(--color-foreground))` }), [hue]);
  return (
    <Card
      id={`agent-screen-window-${win.id}`}
      data-testid={`agent-screen-window-${win.id}`}
      data-fresh={fresh || undefined}
      data-offscreen={!win.onScreen || undefined}
      className={`shrink-0 scroll-mt-3 ${win.onScreen ? "" : "border-dashed opacity-60"}`}
      style={edge}
    >
      <CardHeader
        render={<button type="button" aria-expanded={win.onScreen && win.lines.length > 0 ? open : undefined} onClick={() => setShut((was) => !was)} />}
        className="cursor-pointer px-3 py-2 text-left has-[+[data-slot=card-content]]:pb-2"
      >
        <CardTitle className="flex min-w-0 items-baseline gap-2">
          <Text.Mono render={<span />} size="meta" className="shrink-0 font-semibold" style={ink}>
            {win.app}
          </Text.Mono>
          {/* A window named after its app is named once. */}
          {win.title && win.title !== win.app ? <Text.Mono render={<span />} size="code" className="min-w-0 truncate">{win.title}</Text.Mono> : null}
        </CardTitle>
        {win.holding && win.holding !== win.title ? (
          <CardSubtitle><Text.Mono render={<span />} size="meta">{win.holding}</Text.Mono></CardSubtitle>
        ) : null}
        <CardTrailing className="gap-1.5">
          {win.focused ? <Badge appearance="soft" variant="information">{formatMessage({ id: "agent.screen.focused" })}</Badge> : null}
          {fresh ? <Badge appearance="soft" variant="accent">{formatMessage({ id: "agent.screen.fresh" })}</Badge> : null}
          {win.collapsed ? <Badge appearance="outline" variant="muted">{formatMessage({ id: "agent.screen.collapsed" })}</Badge> : null}
          {win.onScreen
            ? <Text.Mono render={<span />} size="tabular">{formatMessage({ id: "agent.screen.cost" }, { tokens: formatNumber(win.tokens) })}</Text.Mono>
            : <Badge appearance="outline" variant="muted">{formatMessage({ id: "agent.screen.offScreen" })}</Badge>}
        </CardTrailing>
      </CardHeader>
      {open ? (
        <CardContent className="border-t border-line-hairline px-3 py-2">
          <WindowLines win={win} />
        </CardContent>
      ) : null}
    </Card>
  );
}

function ScreenBody({ screen }: { screen: AgentScreenWire }) {
  const { formatMessage, formatNumber, locale } = useIntl();
  const onScreen = screen.windows.filter((win) => win.onScreen);
  const used = onScreen.reduce((sum, win) => sum + win.tokens, 0);
  const drawn = formatRelativeTime(screen.capturedAt, locale);
  const pick = useCallback((id: string) => document.getElementById(`agent-screen-window-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }), []);
  return (
    <div className="flex flex-col gap-3 px-(--surface-inset) py-3 max-md:px-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1" data-testid="agent-screen-summary">
        <Text.Mono render={<span />} size="meta">
          {formatMessage({ id: "agent.screen.summary" }, { step: screen.step, used: formatNumber(used), budget: formatNumber(screen.budget), windows: onScreen.length })}
        </Text.Mono>
        {screen.windowsLeftOut ? (
          <Text.Mono render={<span />} size="meta" variant="note" data-testid="agent-screen-windows-left-out">
            {formatMessage({ id: "agent.screen.windowsLeftOut" }, { windows: screen.windowsLeftOut, max: AGENT_SCREEN_MAX_WINDOWS })}
          </Text.Mono>
        ) : null}
        {drawn ? (
          <Text.Mono render={<time dateTime={screen.capturedAt} />} size="meta" variant="note">
            {formatMessage({ id: "agent.screen.capturedAt" }, { time: drawn })}
          </Text.Mono>
        ) : null}
      </div>
      <ScreenMeter screen={screen} onPick={pick} />
      {/* In the order the model reads them; windows off the screen (not in this step's prompt) after the rest. */}
      {[...onScreen, ...screen.windows.filter((win) => !win.onScreen)].map((win) => <WindowCard key={win.id} win={win} step={screen.step} />)}
    </div>
  );
}

export function AgentScreenView({ agentId }: { agentId: string }) {
  const { formatMessage } = useIntl();
  const load = useAgentScreen(agentId);

  let body;
  if (load.kind === "error") {
    body = (
      <div className="px-(--surface-inset) py-3 max-md:px-4">
        <Banner intent="warning" density="sm">{formatMessage({ id: "agent.screen.loadFailed" })}</Banner>
      </div>
    );
  } else if (load.kind === "loading") {
    body = null;
  } else if (load.response.status === "none") {
    body = (
      <EmptyState
        className="flex flex-1 flex-col items-center justify-center"
        icon={<Monitor size={36} />}
        title={formatMessage({ id: "agent.screen.none" })}
      />
    );
  } else {
    body = <ScreenBody screen={load.response.screen} />;
  }

  return (
    <ScrollArea
      role="region"
      aria-label={formatMessage({ id: "activity.overview.view.screen" })}
      aria-busy={load.kind === "loading"}
      className="flex-1 bg-layer-canvas"
      contentClassName="flex min-h-full flex-col"
      data-testid="agent-screen-view"
    >
      {body}
    </ScrollArea>
  );
}
