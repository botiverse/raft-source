import { useEffect, useMemo } from "react";
import { MessageListEndFade } from "@botiverse/raft-ui";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { AgentTypingLine, AgentTypingListEnd, END_FADE_UNDER_AGENT_TYPING_LINE_CLASS } from "../src/components/message/AgentTypingLine";
import { COMPOSER_LIST_STRIP_ATTR, END_FADE_ABOVE_COMPOSER, TIMELINE_END_ABOVE_COMPOSER, TIMELINE_ROW_INSET } from "../src/components/message/composerHost";
import MessageTimeline from "../src/components/message/MessageTimeline";
import type { MessageTimelineSource } from "../src/components/message/MessageTimeline";
import { WORKING_ID_SEPARATOR } from "../src/features/channel/chatPanelHelpers";
import { MessageInput } from "../src/features/composer/MessageInput";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useLiveAgentActivityStore } from "../src/store/liveAgentActivityStore";
import type { Message } from "../src/store/messageStore";
import { AGENT_STATUS_CHIPS_FLAG_KEY, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import type { LiveAgentActivityItem } from "../src/utils/liveAgentActivity";
import { primeVisualStores, VISUAL_CHANNEL_ID } from "./VisualTestingCases";
// VisualTestingCases imports this file, so its exports are read at render time, never at module load.

// Hints above the composer float, and while the status row shows the list's end grows by its height
// (scheme A, raft-design working-agents.md "Hints above the composer"): the real timeline
// (MessageTimeline, 40 messages, opened at its end) with the status row (agent_status_chips_v0, two
// agents working) and the real composer. The last message, its reaction included, can always be
// scrolled clear of the row. After Send (the capture clicks it) the out-of-channel mention card sits
// directly on the composer and covers the row (hidden while the card shows); the card is a pure
// float, so the list makes no room for it and it may cover the end of the last message.
// `window.__floatStack.setWorking(on)` starts or stops the agents' work, so a browser check
// (packages/visual-testing/tests/floatStackListEnd.spec.ts) can toggle the row where the reader is.

export const FLOAT_STACK_LIST_END_CASE_IDS = [
  "components.message-list.float-stack-end.phone",
  "components.message-list.float-stack-end.phone.dark",
  "components.message-list.float-stack-end.desktop",
  "components.message-list.float-stack-end.desktop.dark",
] as const;

type FloatStackCaseId = (typeof FLOAT_STACK_LIST_END_CASE_IDS)[number];

export function isFloatStackListEndCase(caseId: string): caseId is FloatStackCaseId {
  return (FLOAT_STACK_LIST_END_CASE_IDS as readonly string[]).includes(caseId);
}

declare global {
  interface Window { __floatStack?: { setWorking: (on: boolean) => void } }
}

const DRAFT = "@Android-Developer-4 take a look";
const WORKING = [fixtureData.agents.cindy, fixtureData.agents.productUx];
const WORKING_KEY = WORKING.map((agent) => agent.id).join(WORKING_ID_SEPARATOR);
const LINES = [
  "Release checklist is up. Ping me if a step is unclear.",
  "The visual diff for the composer is in the artifacts channel.",
  "I moved the phone captures to the shared folder.",
  "Android build 412 is green; iOS is still signing.",
];

function setWorking(on: boolean) {
  const now = Date.now();
  useLiveAgentActivityStore.setState({
    items: on
      ? WORKING.map((agent): LiveAgentActivityItem => ({
          id: `float-stack-${agent.id}`, kind: "message", agentId: agent.id, agentName: agent.displayName, agentAvatarUrl: agent.avatar,
          text: "Reading the thread", context: null, activity: null, createdAt: now, startedAt: now, idleSince: null,
        }))
      : [],
  });
}

function prime(caseId: FloatStackCaseId) {
  primeVisualStores({
    id: caseId,
    visualCaseAttr: caseId,
    draft: DRAFT,
    placeholder: fixtureData.messages.composerPlaceholder,
    pendingMentionActionsAfterSend: true,
  });
  setServerFeatureFlagForTests(fixtureData.server.id, AGENT_STATUS_CHIPS_FLAG_KEY, true);
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useAgentTypingStore.getState().clear();
  setWorking(true);
}

const MESSAGES = Array.from({ length: 40 }, (_, index) => ({ id: `float-stack-${index}` }) as Message);
const noop = () => {};
const SOURCE: MessageTimelineSource = { messages: MESSAGES, hasOlder: false, hasNewer: false, loading: false, loadOlder: noop, loadNewer: noop };

function Row({ index }: { index: number }) {
  const last = index === MESSAGES.length - 1;
  return (
    <div data-float-stack-row={index} className={`${TIMELINE_ROW_INSET} py-1.5`}>
      <div className="px-2 text-body text-foreground">
        <span className="font-semibold">{index % 2 ? "Tao" : "Lin"}</span>
        <p className="m-0">{`${index + 1}. ${LINES[index % LINES.length]}`}</p>
        {last ? (
          <button type="button" data-testid="float-stack-last-reaction" className="mt-1 rounded-full border border-line-frame px-2 text-footnote">
            {"\u{1F44D} 2"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const renderRow = (_message: Message, index: number) => <Row index={index} />;

export function FloatStackListEndCase({ caseId }: { caseId: FloatStackCaseId }) {
  useMemo(() => prime(caseId), [caseId]);
  useEffect(() => {
    window.__floatStack = { setWorking };
    return () => { delete window.__floatStack; };
  }, []);
  const phone = caseId.includes("phone");
  const footer = useMemo(() => (
    <div className={`${TIMELINE_ROW_INSET} ${TIMELINE_END_ABOVE_COMPOSER}`}>
      <AgentTypingListEnd channelId={VISUAL_CHANNEL_ID} parentMessageId={null} workingAgentIdKey={WORKING_KEY} />
    </div>
  ), []);
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div
        data-visual-case={caseId}
        data-visual-case-id={caseId}
        style={{ width: phone ? 390 : 720, height: phone ? 640 : 560, overflow: "hidden", display: "flex", flexDirection: "column" }}
      >
        {/* The list's container as ChatPanel has it: the timeline, the status row, the end fade. */}
        <div className="relative min-h-0 flex-1 overflow-hidden bg-layer-canvas" data-testid="message-content-surface" {...{ [COMPOSER_LIST_STRIP_ATTR]: "" }}>
          <MessageTimeline source={SOURCE} renderItem={renderRow} footer={footer} className="h-full" sparseAnchor="bottom" />
          <AgentTypingLine channelId={VISUAL_CHANNEL_ID} parentMessageId={null} workingAgentIdKey={WORKING_KEY} />
          <MessageListEndFade className={`${END_FADE_ABOVE_COMPOSER} ${END_FADE_UNDER_AGENT_TYPING_LINE_CLASS}`} />
        </div>
        <div className="relative z-chrome flex shrink-0 flex-col">
          <MessageInput channelId={VISUAL_CHANNEL_ID} channelName={fixtureData.channels.design.name} showTaskButton placeholder={fixtureData.messages.composerPlaceholder} />
        </div>
      </div>
    </main>
  );
}
