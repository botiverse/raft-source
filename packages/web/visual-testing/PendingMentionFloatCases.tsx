import { useMemo } from "react";
import { useIntl } from "react-intl";
import { ArrowDown } from "lucide-react";
import { MessageListEndFade } from "@botiverse/raft-ui";
import { MessageListJumpPill } from "@botiverse/raft-ui/wip";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { AgentTypingLine, END_FADE_UNDER_AGENT_TYPING_LINE_CLASS } from "../src/components/message/AgentTypingLine";
import { BottomJumpControls } from "../src/components/message/BottomJumpControls";
import { COMPOSER_LIST_STRIP_ATTR, END_FADE_ABOVE_COMPOSER, TIMELINE_END_ABOVE_COMPOSER } from "../src/components/message/composerHost";
import { MessageInput } from "../src/features/composer/MessageInput";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { primeVisualStores, VISUAL_CHANNEL_ID } from "./VisualTestingCases";
// VisualTestingCases imports this file, so its exports are read at render time, never at module load.

// The out-of-channel mention card floats over the list's end above the composer (hints above the
// composer never move the composer, raft-design working-agents.md): after Send (the capture clicks
// it), the card lies over a stand-in list's end, directly on the composer, with the float elevation.
// It is a pure float (the list makes no room for it); the stand-in has no timeline footer anyway,
// the real timeline's end is in FloatStackListEndCases.tsx.
// - pending-mention-actions: the original 342px case, now with a list to float over;
// - pending-mention-float.{phone,desktop}(.dark): 390px and 720px;
// - pending-mention-float.with-status.*: someone is typing (the real AgentTypingLine on the
//   composer's edge) when the card comes: the card covers the line (one hint at a time, the line is
//   hidden while the card shows), and Back to bottom (shown) sits above the card.

type FloatCase = { width: number; height: number; withStatus: boolean };

const CASES = {
  "components.thread.composer.pending-mention-actions": { width: 342, height: 290, withStatus: false },
  "components.thread.composer.pending-mention-float.phone": { width: 390, height: 460, withStatus: false },
  "components.thread.composer.pending-mention-float.phone.dark": { width: 390, height: 460, withStatus: false },
  "components.thread.composer.pending-mention-float.desktop": { width: 720, height: 460, withStatus: false },
  "components.thread.composer.pending-mention-float.desktop.dark": { width: 720, height: 460, withStatus: false },
  "components.thread.composer.pending-mention-float.with-status.phone": { width: 390, height: 520, withStatus: true },
  "components.thread.composer.pending-mention-float.with-status.phone.dark": { width: 390, height: 520, withStatus: true },
  "components.thread.composer.pending-mention-float.with-status.desktop": { width: 720, height: 520, withStatus: true },
} satisfies Record<string, FloatCase>;

export type PendingMentionFloatCaseId = keyof typeof CASES;

export function isPendingMentionFloatCase(caseId: string): caseId is PendingMentionFloatCaseId {
  return Object.hasOwn(CASES, caseId);
}

const DRAFT = "@Android-Developer-4 please review the visual diff";

function prime(caseId: PendingMentionFloatCaseId, withStatus: boolean) {
  primeVisualStores({
    id: caseId,
    visualCaseAttr: caseId,
    draft: DRAFT,
    placeholder: fixtureData.messages.composerPlaceholder,
    pendingMentionActionsAfterSend: true,
  });
  useAgentTypingStore.getState().clear();
  if (!withStatus) return;
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  const now = Date.now();
  useAgentTypingStore.setState({
    byChannel: {
      [VISUAL_CHANNEL_ID]: [{
        agentId: fixtureData.agents.cindy.id,
        callId: "visual-typing-cindy",
        channelId: VISUAL_CHANNEL_ID,
        parentMessageId: null,
        startedAt: now,
        deadline: now + 24 * 60 * 60 * 1000,
      }],
    },
  });
}

export function PendingMentionFloatCase({ caseId }: { caseId: PendingMentionFloatCaseId }) {
  const { width, height, withStatus } = CASES[caseId];
  useMemo(() => prime(caseId, withStatus), [caseId, withStatus]);
  const { formatMessage } = useIntl();
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div
        data-visual-case={caseId}
        data-visual-case-id={caseId}
        style={{ width, height, overflow: "hidden", boxSizing: "border-box", display: "flex", flexDirection: "column" }}
      >
        {/* The list's container as a conversation panel has it: the timeline's end, the status line, the end fade, Back to bottom. */}
        <div className="relative flex min-h-0 flex-1 flex-col justify-end overflow-hidden bg-layer-canvas" {...{ [COMPOSER_LIST_STRIP_ATTR]: "" }}>
          <div className={`flex flex-col gap-3 px-(--surface-inset) text-body text-foreground ${TIMELINE_END_ABOVE_COMPOSER}`}>
            <p className="m-0">Release checklist is up. Ping me if a step is unclear.</p>
            <p className="m-0">The visual diff for the composer is in the artifacts channel.</p>
            <p className="m-0">{DRAFT}</p>
          </div>
          {withStatus ? <AgentTypingLine channelId={VISUAL_CHANNEL_ID} parentMessageId={null} /> : null}
          <MessageListEndFade className={`${END_FADE_ABOVE_COMPOSER} ${END_FADE_UNDER_AGENT_TYPING_LINE_CLASS}`} />
          {withStatus ? (
            <BottomJumpControls hidden={false}>
              <MessageListJumpPill>
                <ArrowDown aria-hidden />
                {formatMessage({ id: "message.chatPanel.backToBottom" })}
              </MessageListJumpPill>
            </BottomJumpControls>
          ) : null}
        </div>
        {/* The composer's host, one layer above the list (composerHostClassName). */}
        <div className="relative z-chrome flex shrink-0 flex-col">
          <MessageInput channelId={VISUAL_CHANNEL_ID} channelName={fixtureData.channels.design.name} showTaskButton placeholder={fixtureData.messages.composerPlaceholder} />
        </div>
      </div>
    </main>
  );
}
