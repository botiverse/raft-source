import { useMemo } from "react";
import type { ReactNode } from "react";
import { Text } from "@botiverse/raft-ui";
import { WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ConversationWorkerState, WorkerTimelineResponse } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentWorkersGroup } from "../src/components/agent/AgentWorkerRows";
import { RecentWorkersGroup, WorkerTimelineDetail } from "../src/components/agent/AgentWorkerTimeline";
import type { AgentWorkersView, RecentWorker } from "../src/components/agent/agentWorkers";
import { AgentTypingLine, AgentTypingListEnd } from "../src/components/message/AgentTypingLine";
import { WorkerEndedRecordRow } from "../src/components/message/WorkerEndedRecordRow";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

// Worker observability, step 4 (docs/contracts/worker-events.md; Kirby's
// layout, Sage's words). The real components over primed stores and a stubbed
// `api.get` (the conversation state read and the timeline read), the flag on:
// - panel: live rows, each mark starting its second line ("In Bash for 12m",
//   not a warning; "Someone waiting 5m" and "No activity for 14m", warnings
//   with their icon), then Recently ended; also in Chinese;
// - line states: the conversation line alone in each state (working, a person
//   waiting 2m+, stalled, in a tool, handed back, 2 Workers merged, the
//   joint/reduced version with someone, a long name cut at "who" only), at
//   desktop width and the 390 phone width; also in Chinese;
// - line popover: the merged line opened (one row per agent);
// - line with typing: while an agent types, the slot shows typing only;
// - timeline: a running Worker's and an ended one's;
// - ended record: collapsed and opened.
// React only, no parity gate.

export const AGENT_WORKER_OBSERVABILITY_CASE_IDS = [
  "components.agent-workers.observability.panel",
  "components.agent-workers.observability.panel.dark",
  "components.agent-workers.observability.panel.zh",
  "components.agent-workers.observability.line-with-typing",
  "components.agent-workers.observability.line-with-typing.dark",
  "components.agent-workers.observability.line-states",
  "components.agent-workers.observability.line-states.dark",
  "components.agent-workers.observability.line-states.phone",
  "components.agent-workers.observability.line-states.phone.dark",
  "components.agent-workers.observability.line-states.zh",
  "components.agent-workers.observability.line-popover",
  "components.agent-workers.observability.line-popover.dark",
  "components.agent-workers.observability.timeline-live",
  "components.agent-workers.observability.timeline-live.dark",
  "components.agent-workers.observability.timeline-ended",
  "components.agent-workers.observability.timeline-ended.phone",
  "components.agent-workers.observability.ended-record",
  "components.agent-workers.observability.ended-record.dark",
] as const;
export type AgentWorkerObservabilityCaseId = (typeof AGENT_WORKER_OBSERVABILITY_CASE_IDS)[number];

export function isAgentWorkerObservabilityCase(caseId: string): caseId is AgentWorkerObservabilityCaseId {
  return (AGENT_WORKER_OBSERVABILITY_CASE_IDS as readonly string[]).includes(caseId);
}

const NOW = Date.parse("2026-11-25T10:12:00.000Z");
const ignore = () => {};

const VIEW: AgentWorkersView = {
  status: "known",
  readAtMs: NOW,
  receivedAtMs: NOW - 5_000,
  stale: false,
  nowMs: NOW,
  omitted: 0,
  markStopped: ignore,
  refresh: async () => {},
  // What the daemon saw (PR 5): w1 and w3 from a daemon that reports it (w3 past its no-output threshold: the
  // warning mark), w2 from one that does not (no line); w1's Output, the Computer and w1's Process in the live timeline's facts.
  computer: { cores: 4, load1: 7.8 },
  workers: [
    { agentId: "visual-wo-kirby", worker: "w1", object: "#eng:#7", objectKind: "task", model: "claude-opus-5-5", since: "2026-11-25T10:00:00.000Z", state: "running", launchId: "worker-w1-visual", doing: "tool", tool: "Bash", lastEventAt: "2026-11-25T10:00:00.000Z", inToolForMs: 12 * 60_000, turnStartedAt: "2026-11-25T09:59:00.000Z", lastOutputAt: "2026-11-25T10:11:00.000Z", outputKind: "commit", noOutputForMs: 60_000, noOutputAfterMs: 20 * 60_000, cpuPct: 95, rssBytes: 1_503_238_554 },
    { agentId: "visual-wo-kirby", worker: "w2", object: "#ops:5be3e1aa", objectKind: "thread", model: "claude-opus-5-5", since: "2026-11-25T09:40:00.000Z", state: "running", launchId: "worker-w2-visual", doing: "model", lastEventAt: "2026-11-25T10:09:00.000Z", oldestWaitingAt: "2026-11-25T10:07:00.000Z", waitingFrom: "alice" },
    { agentId: "visual-wo-kirby", worker: "w3", object: "#eng:#9", objectKind: "task", since: "2026-11-25T09:30:00.000Z", state: "running", launchId: "worker-w3-visual", doing: "model", lastEventAt: "2026-11-25T09:58:00.000Z", stalled: true, turnStartedAt: "2026-11-25T09:35:00.000Z", lastOutputAt: "2026-11-25T09:47:00.000Z", outputKind: "files", noOutputForMs: 25 * 60_000, noOutputAfterMs: 20 * 60_000, cpuPct: 3, steps: [{ tool: "Read", at: "2026-11-25T09:58:00.000Z" }] },
  ],
};

const RECENT: RecentWorker[] = [
  { launchId: "worker-w4-visual", worker: "w4", object: "#eng:#5", objectKind: "task", startedAt: "2026-11-25T08:00:00.000Z", endedAt: "2026-11-25T08:47:00.000Z", reason: "done", handedBack: 1, noteFirstLine: "PR opened, waiting on @warden." },
  { launchId: "worker-w5-visual", worker: "w5", object: "#ops:9a8b7c6d", objectKind: "thread", startedAt: "2026-11-24T08:00:00.000Z", endedAt: "2026-11-24T09:00:00.000Z", reason: "expired", handedBack: 0 },
];

const SERVER = { id: "visual-wo-server", name: "Acme", slug: "acme", role: "member" };
const CHANNEL = "visual-wo-channel";
const LONG_HANDLE = "sage-the-documentation-and-release-notes-agent";

/** The line states, one conversation (thread root) each. Times are from the page's own clock. */
function lineStates(now: number): Record<string, { label: string; states: Array<Partial<ConversationWorkerState> & Pick<ConversationWorkerState, "agentId">> }> {
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  return {
    "visual-wo-working": { label: "working", states: [{ agentId: "visual-wo-sage", worker: "w3", state: "handling", sinceAt: ago(12) }] },
    "visual-wo-waiting": { label: "a person waiting 3m (warning)", states: [{ agentId: "visual-wo-sage", worker: "w3", state: "waiting", sinceAt: ago(12), waitingSinceAt: ago(3), waitingFrom: "alice" }] },
    "visual-wo-stalled": { label: "stalled (warning)", states: [{ agentId: "visual-wo-sage", worker: "w4", state: "stalled", doing: "model", sinceAt: ago(30), quietSinceAt: ago(12) }] },
    "visual-wo-tool": { label: "in a tool (plain)", states: [{ agentId: "visual-wo-sage", worker: "w5", state: "handling", doing: "tool", tool: "Bash", sinceAt: ago(30), quietSinceAt: ago(12) }] },
    "visual-wo-handed": { label: "handed back (warning)", states: [{ agentId: "visual-wo-sage", state: "handed_back", sinceAt: ago(3), waitingSinceAt: ago(3), waitingFrom: "alice" }] },
    "visual-wo-merged": { label: "2 Workers merged", states: [
      { agentId: "visual-wo-sage", worker: "w3", state: "handling", doing: "tool", tool: "Bash", sinceAt: ago(12) },
      { agentId: "visual-wo-kirby", worker: "w1", state: "waiting", sinceAt: ago(5), waitingSinceAt: ago(3), waitingFrom: "alice" },
    ] },
    "visual-wo-joint": { label: "joint / reduced, someone waiting", states: [{ agentId: "visual-wo-sage", state: "waiting", sinceAt: ago(12), waitingSinceAt: ago(3) }] },
    "visual-wo-ghost-stalled": { label: "an agent nobody can name, stalled (warning)", states: [{ agentId: "visual-wo-ghost", state: "stalled", doing: "model", sinceAt: ago(30), quietSinceAt: ago(12) }] },
    "visual-wo-ghost-handed": { label: "an agent nobody can name, handed back (warning)", states: [{ agentId: "visual-wo-ghost", state: "handed_back", sinceAt: ago(3), waitingSinceAt: ago(3) }] },
    "visual-wo-long": { label: "a long name: only the who is cut", states: [{ agentId: "visual-wo-long", worker: "w12", state: "waiting", sinceAt: ago(40), waitingSinceAt: ago(3), waitingFrom: "alice" }] },
  };
}

/** Recently ended, its times moved onto the page's clock (so "2h" and "Yesterday" read as the fixture means). */
let recentRows: RecentWorker[] = RECENT;

function prime() {
  const now = Date.now();
  const shift = (iso: string | null) => (iso ? new Date(now - (NOW - Date.parse(iso))).toISOString() : iso);
  recentRows = RECENT.map((row) => ({ ...row, startedAt: shift(row.startedAt)!, endedAt: shift(row.endedAt) }));
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, WORKER_V1_FEATURE_FLAG_KEY, true);
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useAgentStore.setState({ agents: [
    { id: "visual-wo-kirby", name: "kirby", displayName: "Kirby", avatarUrl: "pixel:robot" },
    { id: "visual-wo-sage", name: "Sage", displayName: "Sage", avatarUrl: "pixel:cat" },
    { id: "visual-wo-long", name: LONG_HANDLE, displayName: "Sage, the documentation agent", avatarUrl: "pixel:owl" },
  ] } as never);
  // Sage types in the line-with-typing thread only.
  useAgentTypingStore.setState({ byChannel: { [CHANNEL]: [{
    agentId: "visual-wo-sage", callId: "visual-call", channelId: CHANNEL, parentMessageId: "visual-wo-typing", startedAt: now, deadline: now + 24 * 60 * 60_000,
  }] } });
  const lines = lineStates(now);
  lines["visual-wo-typing"] = { label: "typing", states: [{ agentId: "visual-wo-kirby", worker: "w3", state: "waiting", sinceAt: new Date(now - 12 * 60_000).toISOString(), waitingSinceAt: new Date(now - 3 * 60_000).toISOString(), waitingFrom: "alice" }] };
  const get = api.get.bind(api);
  api.get = (async (url: string, config?: { params?: Record<string, string> }) => {
    const path = url.split("?")[0];
    if (path === "/conversations/worker-state") {
      const root = config?.params?.parentMessageId ?? "";
      const states = (lines[root]?.states ?? []).map((state) => ({ channelId: CHANNEL, parentMessageId: root, ...state }));
      return { data: { states } };
    }
    if (path === "/agents/visual-wo-kirby/workers/worker-w1-visual/timeline") return { data: TIMELINE_LIVE };
    if (path === "/agents/visual-wo-kirby/workers/worker-w4-visual/timeline") return { data: TIMELINE_ENDED };
    return get(url, config as never);
  }) as typeof api.get;
}

/** Each state's label and conversation, made once (a line's target is a prop; the read gives the times). */
const LINE_LABELS = lineStates(0);
const LINE_TARGETS = Object.fromEntries(Object.keys(lineStates(0)).map((root) => [root, { channelId: CHANNEL, parentMessageId: root }]));

function LineStates({ phone }: { phone: boolean }) {
  return (
    <div className={`flex flex-col gap-2 ${phone ? "w-[390px]" : "w-[640px]"}`}>
      {Object.entries(LINE_LABELS).map(([root, { label }]) => (
        <div key={root} className="flex flex-col">
          <Text.Mono size="meta" className="block px-5 pt-2">{label}</Text.Mono>
          <div className="relative h-8 bg-layer-card">
            <AgentTypingLine channelId={CHANNEL} parentMessageId={root} workerConversation={LINE_TARGETS[root]} />
          </div>
        </div>
      ))}
    </div>
  );
}

function LinePopover() {
  return (
    <div className="relative flex h-[320px] w-[560px] flex-col justify-end bg-layer-card">
      <AgentTypingLine channelId={CHANNEL} parentMessageId="visual-wo-merged" workerConversation={LINE_TARGETS["visual-wo-merged"]} />
    </div>
  );
}

/** While Sage types in Kirby's Worker's thread, the slot shows typing only; the list's end keeps one row. */
const TYPING_TARGET = { channelId: CHANNEL, parentMessageId: "visual-wo-typing" } as const;

function LineWithTyping() {
  const target = TYPING_TARGET;
  return (
    <div className="relative flex h-[200px] w-[560px] flex-col justify-end overflow-hidden bg-layer-card">
      <div className="flex flex-col gap-2 px-5 text-body text-foreground">
        <p className="m-0">@kirby can you check the onboarding copy before the release?</p>
        <p className="m-0">The last message stays whole above the line.</p>
        <AgentTypingListEnd channelId={CHANNEL} parentMessageId={target.parentMessageId} workerConversation={target} />
      </div>
      <AgentTypingLine channelId={CHANNEL} parentMessageId={target.parentMessageId} workerConversation={target} />
    </div>
  );
}

const event = (seq: number, kind: string, at: string, data: object) => ({ seq, kind, data, occurredAt: at }) as WorkerTimelineResponse["events"][number];
const TIMELINE_EVENTS = [
  event(1, "handed_out", "2026-11-25T10:00:00.000Z", { object: "#eng:#7", objectKind: "task", model: "claude-opus-5-5" }),
  event(2, "delivered", "2026-11-25T10:00:01.000Z", { messageId: "visual-msg-1", sender: "human", via: "new_turn" }),
  event(3, "turn_started", "2026-11-25T10:00:02.000Z", { turn: 1, inputs: ["visual-msg-1"] }),
  event(4, "turn_ended", "2026-11-25T10:04:12.000Z", { turn: 1, outcome: "completed", durationMs: 250_000, toolCalls: 18, sent: ["visual-msg-2"], tokens: { input: 18_000, output: 3_400 } }),
  event(5, "reported", "2026-11-25T10:04:30.000Z", { reportKind: "progress", text: "fixing both strings, then the snapshot" }),
  event(6, "delivered", "2026-11-25T10:05:00.000Z", { messageId: "visual-msg-3", sender: "human", via: "steered" }),
  event(7, "human_waiting", "2026-11-25T10:07:00.000Z", { messageId: "visual-msg-3", sinceAt: "2026-11-25T10:05:00.000Z" }),
  event(8, "handed_to_parent", "2026-11-25T10:07:00.000Z", { messageId: "visual-msg-3", reason: "overdue", waitedMs: 120_000 }),
  event(9, "turn_started", "2026-11-25T10:08:00.000Z", { turn: 2, inputs: [] }),
];
const TIMELINE_LIVE: WorkerTimelineResponse = { launchId: "worker-w1-visual", events: [
  ...TIMELINE_EVENTS,
  event(10, "no_output", "2026-11-25T10:11:00.000Z", { sinceAt: "2026-11-25T09:51:00.000Z", lastActionAt: "2026-11-25T10:10:40.000Z", doing: "tool", tool: "Bash" }),
] };
const TIMELINE_ENDED: WorkerTimelineResponse = { launchId: "worker-w4-visual", events: [
  ...TIMELINE_EVENTS.slice(0, 8),
  event(9, "human_settled", "2026-11-25T10:12:00.000Z", { messageId: "visual-msg-3", by: "parent", how: "replied", waitedMs: 420_000 }),
  event(10, "ended", "2026-11-25T10:47:00.000Z", { reason: "done", handedBack: 1, durationMs: 47 * 60_000, note: "Both strings and the step 3 button are fixed; PR #26 is open." }),
] };

const OPEN_ENDED = { launchId: "worker-w4-visual", worker: "w4", object: "#eng:#7" };
const OPEN_LIVE = { launchId: "worker-w1-visual", worker: "w1", object: "#eng:#7" };
const ENDED_ROW: RecentWorker = { ...RECENT[0]!, endedAt: "2026-11-25T10:47:00.000Z", startedAt: "2026-11-25T10:00:00.000Z" };

function Timeline({ ended }: { ended: boolean }) {
  return (
    <div className="flex h-[640px] w-full flex-col bg-layer-canvas">
      {ended ? (
        <WorkerTimelineDetail agentId="visual-wo-kirby" open={OPEN_ENDED} parentHandle="kirby"
          live={null} ended={ENDED_ROW} view={VIEW} canStop={false} computerOffline={false} onBack={ignore} />
      ) : (
        <WorkerTimelineDetail agentId="visual-wo-kirby" open={OPEN_LIVE} parentHandle="kirby"
          live={VIEW.workers[0]!} ended={null} view={VIEW} canStop computerOffline={false} onBack={ignore} />
      )}
    </div>
  );
}

const RECORD = "Worker w3 of @Sage finished (ran 47m): Fixed both onboarding strings and the step 3 button, updated the snapshot; PR #26 is open for review. Still open: the Japanese copy of step 2 needs a translator. · 1 message handed back to @Sage";

/** Two records: the first stays one line; the case opens the second. */
function EndedRecords() {
  return (
    <div className="flex w-[560px] flex-col gap-3 bg-layer-card py-3">
      <WorkerEndedRecordRow id="visual-ended-1" time="14:49" content={RECORD} />
      <div data-visual-expand>
        <WorkerEndedRecordRow id="visual-ended-2" time="14:49" content={RECORD} />
      </div>
    </div>
  );
}

function Panel() {
  return (
    <div className="w-[560px] bg-layer-canvas">
      <AgentWorkersGroup agentId="visual-wo-kirby" parentHandle="kirby" view={VIEW} canStop computerOffline={false} onOpenTimeline={ignore} />
      <RecentWorkersGroup workers={recentRows} parentHandle="kirby" onOpen={ignore} />
    </div>
  );
}

function surfaceOf(caseId: AgentWorkerObservabilityCaseId): ReactNode {
  const base = caseId.replace("components.agent-workers.observability.", "").replace(/\.(dark|zh|phone)/g, "");
  const phone = caseId.includes(".phone");
  switch (base) {
    case "panel": return <Panel />;
    case "line-with-typing": return <LineWithTyping />;
    case "line-states": return <LineStates phone={phone} />;
    case "line-popover": return <LinePopover />;
    case "timeline-live": return <div className={phone ? "w-[390px]" : "w-[560px]"}><Timeline ended={false} /></div>;
    case "timeline-ended": return <div className={phone ? "w-[390px]" : "w-[560px]"}><Timeline ended /></div>;
    case "ended-record": return <EndedRecords />;
    default: return null;
  }
}

export function AgentWorkerObservabilityCase({ caseId }: { caseId: AgentWorkerObservabilityCaseId }) {
  useMemo(() => prime(), []);
  // The phone cases take the whole 390px width.
  const phone = caseId.includes(".phone");
  return (
    <main className={`min-h-dvh bg-layer-canvas font-display text-foreground ${phone ? "p-0" : "p-6"}`}>
      <div data-visual-case={caseId} className="inline-block bg-layer-canvas">
        {surfaceOf(caseId)}
      </div>
    </main>
  );
}
