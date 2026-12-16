import { useMemo } from "react";
import { MessageListEndFade, Text } from "@botiverse/raft-ui";
import { FAILED_TURN_NOTICE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { AgentFailedTurnNoticeWire } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentTypingLine, AgentTypingListEnd, END_FADE_UNDER_AGENT_TYPING_LINE_CLASS } from "../src/components/message/AgentTypingLine";
import { END_FADE_ABOVE_COMPOSER, TIMELINE_END_ABOVE_COMPOSER } from "../src/components/message/composerHost";
import { useConversationFailedTurnStore } from "../src/components/message/conversationFailedTurnState";
import { WORKING_ID_SEPARATOR } from "../src/features/channel/chatPanelHelpers";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { useLiveAgentActivityStore } from "../src/store/liveAgentActivityStore";
import { AGENT_STATUS_CHIPS_FLAG_KEY, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { LiveAgentActivityItem } from "../src/utils/liveAgentActivity";

// The status row above the composer as chips (#proj-mobile:#640 option C, flag agent_status_chips_v0 on):
// the real AgentTypingLine over primed stores and a stubbed `api.get`, above a stand-in composer frame so
// the row's left edge can be checked against it. Each case draws six states: 3 failed + 3 working (artin's
// screenshot), 1 failed + 2 working, working only, failed only (2), failed only (1, Retry), and nothing.
// The row floats over the list's end (its end fade drawn under the row only while it shows), and while it
// shows the list's end grows by its height (scheme A, AgentTypingListEnd): the last message stands above
// the row; with nothing showing, no room is kept. The composer stands at the same height in all six.
// - desktop: 1024px, mouse; phone: 390px, touch; phone-ru: 390px in Russian (the longest copy);
// - each also in dark.

export const AGENT_STATUS_CHIPS_CASE_IDS = [
  "components.agent-status-chips.desktop",
  "components.agent-status-chips.desktop.dark",
  "components.agent-status-chips.phone",
  "components.agent-status-chips.phone.dark",
  "components.agent-status-chips.phone-ru",
  "components.agent-status-chips.phone-ru.dark",
] as const;

export type AgentStatusChipsCaseId = (typeof AGENT_STATUS_CHIPS_CASE_IDS)[number];

export function isAgentStatusChipsCase(caseId: string): caseId is AgentStatusChipsCaseId {
  return (AGENT_STATUS_CHIPS_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER = { id: "11111111-1111-4111-8111-111111111111", slug: "raft", name: "Raft", role: "member" };
const CHANNEL = "22222222-2222-4222-8222-222222222222";
const AGENTS = [
  { id: "33333333-3333-4333-8333-333333333331", name: "niko", displayName: "Niko", avatarUrl: "pixel:robot" },
  { id: "33333333-3333-4333-8333-333333333332", name: "bram", displayName: "Bram", avatarUrl: "pixel:owl" },
  { id: "33333333-3333-4333-8333-333333333333", name: "ivy", displayName: "Ivy", avatarUrl: "pixel:fox" },
  { id: "33333333-3333-4333-8333-333333333334", name: "kirby", displayName: "Kirby", avatarUrl: "pixel:cat" },
  { id: "33333333-3333-4333-8333-333333333335", name: "tenny", displayName: "Tenny", avatarUrl: "pixel:bear" },
  { id: "33333333-3333-4333-8333-333333333336", name: "mira", displayName: "Mira", avatarUrl: "pixel:frog" },
] as const;
const [NIKO, BRAM, IVY, KIRBY, TENNY, MIRA] = AGENTS.map((agent) => agent.id) as [string, string, string, string, string, string];

const FAILURES: readonly Pick<AgentFailedTurnNoticeWire, "agentId" | "failureClass" | "canRetry">[] = [
  { agentId: NIKO, failureClass: "TimeoutError", canRetry: true },
  { agentId: BRAM, failureClass: "ProviderConnectionError", canRetry: true },
  { agentId: IVY, failureClass: "TimeoutError", canRetry: true },
];

interface ChipState {
  key: string;
  label: string;
  failed: number;
  working: readonly string[];
}

const STATES: readonly ChipState[] = [
  { key: "both-3-3", label: "3 failed + 3 working", failed: 3, working: [KIRBY, TENNY, MIRA] },
  { key: "both-1-2", label: "1 failed + 2 working", failed: 1, working: [KIRBY, TENNY] },
  { key: "working-only", label: "Working only (3)", failed: 0, working: [KIRBY, TENNY, MIRA] },
  { key: "failed-only-2", label: "Failed only (2)", failed: 2, working: [] },
  { key: "failed-only-1", label: "Failed only (1, Retry)", failed: 1, working: [] },
  { key: "none", label: "Nothing (no room kept)", failed: 0, working: [] },
];

function notices(state: ChipState, now: number): AgentFailedTurnNoticeWire[] {
  return FAILURES.slice(0, state.failed).map((failure, index) => ({
    turnId: `99999999-9999-4999-8999-${state.key.length.toString().padStart(2, "0")}${index}${"0".repeat(9)}`,
    agentId: failure.agentId,
    serverId: SERVER.id,
    channelId: CHANNEL,
    parentMessageId: `chips-${state.key}`,
    failureClass: failure.failureClass,
    resetsAt: null,
    partialOutput: state.failed === 1,
    canRetry: failure.canRetry,
    canManage: false,
    managerDisplayName: "Tao",
    providerName: "Claude",
    runtimeName: "Claude",
    createdAt: new Date(now - 60_000 - index * 1_000).toISOString(),
  }));
}

function workingItem(agentId: string, now: number): LiveAgentActivityItem {
  const agent = AGENTS.find((item) => item.id === agentId)!;
  return {
    id: `chips-work-${agentId}`, kind: "message", agentId, agentName: agent.displayName, agentAvatarUrl: agent.avatarUrl,
    text: "Reading the thread", context: null, activity: null, createdAt: now, startedAt: now, idleSince: null,
  };
}

function prime() {
  const now = Date.now();
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  setServerFeatureFlagForTests(SERVER.id, AGENT_STATUS_CHIPS_FLAG_KEY, true);
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useAgentStore.setState({
    agents: AGENTS.map((agent) => ({ ...agent, status: "active", runtime: "claude", machineId: "m-1" })),
  } as never);
  useAgentTypingStore.getState().clear();
  useLiveAgentActivityStore.setState({ items: [KIRBY, TENNY, MIRA].map((id) => workingItem(id, now)) });
  useConversationFailedTurnStore.getState().clear();
  const fixtures = new Map(STATES.map((state) => [`chips-${state.key}`, notices(state, now)]));
  const origGet = api.get.bind(api);
  api.get = (async (url: string, config?: { params?: Record<string, string> }) => {
    const path = url.split("?")[0];
    if (path === `/channels/${CHANNEL}/failed-turns`) {
      return { data: { failedTurns: fixtures.get(config?.params?.parentMessageId ?? "") ?? [] } };
    }
    return origGet(url, config as never);
  }) as typeof api.get;
}

/** A conversation's bottom: the last message, the status row floating over the list's end, a composer frame. */
function ChipsPreview({ state, widthClass }: { state: ChipState; widthClass: string }) {
  // Only the state's working agents count as this channel's.
  const workingKey = state.working.length > 0 ? state.working.join(WORKING_ID_SEPARATOR) : undefined;
  return (
    <div className={`flex flex-col gap-1 ${widthClass}`}>
      <Text.Mono size="meta" className="px-3">{state.label}</Text.Mono>
      <div className="flex flex-col overflow-hidden border-y border-line-seam bg-layer-canvas">
        <div className="relative flex h-[112px] flex-col justify-end overflow-hidden">
          <div className={`flex flex-col gap-1 px-(--surface-inset) text-body text-foreground ${TIMELINE_END_ABOVE_COMPOSER}`}>
            <p className="m-0">@Niko @Bram @Ivy split the release checklist and take a third each.</p>
            <AgentTypingListEnd channelId={CHANNEL} parentMessageId={`chips-${state.key}`} workingAgentIdKey={workingKey} />
          </div>
          <AgentTypingLine channelId={CHANNEL} parentMessageId={`chips-${state.key}`} workingAgentIdKey={workingKey} />
          <MessageListEndFade className={`${END_FADE_ABOVE_COMPOSER} ${END_FADE_UNDER_AGENT_TYPING_LINE_CLASS}`} />
        </div>
        <div className="px-(--surface-inset) pt-2 pb-4">
          {/* A stand-in for the composer's frame: only its edge matters here. */}
          <div aria-hidden="true" className="h-[88px] rounded-container border border-line-frame" />
        </div>
      </div>
    </div>
  );
}

export function AgentStatusChipsCase({ caseId }: { caseId: AgentStatusChipsCaseId }) {
  useMemo(() => prime(), []);
  const phone = caseId.includes("phone");
  return (
    <main className={`min-h-dvh bg-layer-canvas font-display text-foreground ${phone ? "p-0" : "p-6"}`}>
      <div data-visual-case={caseId} className={`inline-flex flex-col gap-4 bg-layer-canvas py-3 ${phone ? "w-[390px]" : "w-[720px]"}`}>
        {STATES.map((state) => (
          <ChipsPreview key={state.key} state={state} widthClass="w-full" />
        ))}
      </div>
    </main>
  );
}
