// Raft voice calls (#wg-runtime-form:#22; #wg-live:#75): what the call window
// shows, from the call's state and the time alone (AgentVoiceCallCard places it
// and wires it to the store; the visual case renders it from fixtures). A
// raft-ui Card: the agent (a ring while it speaks), how the call is going, a
// bounded scrollable live-caption pane that follows the newest text without
// line-clamping, a warning when the microphone is lost mid-call, and Mute and
// Sound (raft-ui PanelToggleAction: the pressed sticker) and Hang up, straight
// under the text; once over, how long it lasted and Close.
import { useCallback, useState } from "react";
import type { ChangeEvent, MouseEvent, Ref } from "react";
import { useIntl } from "react-intl";
import { ArrowDown, Mic, MicOff, PhoneOff, ThumbsDown, ThumbsUp, Volume2, VolumeOff } from "lucide-react";
import { AGENT_VOICE_CALL_MAX_MINUTES, CODEX_REALTIME_CALL_MAX_MINUTES, VOICE_FEEDBACK_NOTE_MAX_CHARS } from "@botiverse/raft-shared";
import type { AgentVoiceCallFeedbackRequest, VoiceFeedbackRating, VoiceFeedbackTag } from "@botiverse/raft-shared";
import { Button, Card, CardContent, CardHeader, CardLeading, CardSubtitle, CardTitle, Input, PanelAction, PanelToggleAction, ScrollArea, Text, helperText } from "@botiverse/raft-ui";
import { useFollowNewest } from "../../components/agent/useFollowNewest";
import AvatarSlot from "../../components/ui/AvatarSlot";
import Banner from "../../components/ui/Banner";
import Tooltip from "../../components/ui/Tooltip";
import type { MessageId } from "../../i18n/messages/en";
import { formatCallClock } from "./agentVoiceCallStore";
import type { AgentVoiceCall, AgentVoiceCaption } from "./agentVoiceCallStore";
import type { AgentVoiceCallProblem } from "./agentVoiceCallClient";

/** Every way a call can fail to start or connect, in plain words. */
/** The problems whose line says what to do next (helper text, recovery); the others only say what happened. */
const PROBLEM_RECOVERS: Record<AgentVoiceCallProblem, boolean> = {
  not_allowed: false,
  agent_offline: true,
  unavailable: true,
  unsupported_runtime: false,
  rate_limited: true,
  failed: true,
  mic_permission: true,
  mic_busy: true,
  mic_none: true,
};

const PROBLEM_TEXT: Record<AgentVoiceCallProblem, MessageId> = {
  not_allowed: "agent.voice.call.problem.notAllowed",
  agent_offline: "agent.voice.call.problem.agentOffline",
  unavailable: "agent.voice.call.problem.unavailable",
  unsupported_runtime: "agent.voice.call.problem.unsupportedRuntime",
  rate_limited: "agent.voice.call.problem.rateLimited",
  failed: "agent.voice.call.problem.failed",
  mic_permission: "agent.voice.call.mic.permission",
  mic_busy: "agent.voice.call.mic.busy",
  mic_none: "agent.voice.call.mic.none",
};

/** The microphone stopped sending during a call that goes on (at the join, PROBLEM_TEXT's mic_* end the call). */
const MIC_LIVE_TEXT = {
  permission: "agent.voice.call.micLive.permission",
  busy: "agent.voice.call.micLive.busy",
  none: "agent.voice.call.micLive.none",
} as const satisfies Record<string, MessageId>;

/** A server close this close to the longest call is the limit, not a fault. */
const LIMIT_MARGIN_MS = 60_000;

const CALL_FEEDBACK_TAGS: ReadonlyArray<{ id: VoiceFeedbackTag; labelId: MessageId }> = [
  { id: "wrong_word", labelId: "agent.voice.call.feedback.tag.wrongWord" },
  { id: "too_slow", labelId: "agent.voice.call.feedback.tag.tooSlow" },
  { id: "wrong_answer", labelId: "agent.voice.call.feedback.tag.wrongAnswer" },
  { id: "cut_off", labelId: "agent.voice.call.feedback.tag.cutOff" },
  { id: "interrupted", labelId: "agent.voice.call.feedback.tag.interrupted" },
  { id: "other", labelId: "agent.voice.call.feedback.tag.other" },
];

function AgentVoiceCallFeedback({
  onSubmitFeedback,
}: {
  onSubmitFeedback: (payload: AgentVoiceCallFeedbackRequest) => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const [rating, setRating] = useState<VoiceFeedbackRating | null>(null);
  const [selectedTags, setSelectedTags] = useState<VoiceFeedbackTag[]>([]);
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "saved" | "failed">("idle");

  const handleSelectGood = useCallback(() => {
    if (status === "submitting") return;
    setRating("good");
    setStatus("submitting");
    void onSubmitFeedback({ rating: "good" })
      .then(() => setStatus("saved"))
      .catch(() => setStatus("failed"));
  }, [onSubmitFeedback, status]);

  const handleSelectBad = useCallback(() => {
    if (status === "submitting") return;
    setRating("bad");
    setStatus("idle");
  }, [status]);

  const handleToggleTag = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const tag = event.currentTarget.dataset.feedbackTag as VoiceFeedbackTag | undefined;
    if (!tag) return;
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
  }, []);

  const handleNoteChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setNote(event.target.value);
  }, []);

  const handleSubmitBad = useCallback(() => {
    if (status === "submitting") return;
    setStatus("submitting");
    const trimmedNote = note.trim();
    void onSubmitFeedback({
      rating: "bad",
      ...(selectedTags.length > 0 ? { tags: selectedTags } : {}),
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    })
      .then(() => setStatus("saved"))
      .catch(() => setStatus("failed"));
  }, [note, onSubmitFeedback, selectedTags, status]);

  return (
    <div className="flex flex-col gap-2 border-t border-line-hairline pt-2.5" data-testid="agent-voice-call-feedback">
      <div className="flex items-center justify-between gap-2">
        <Text.Sans size="small" variant="note">
          {formatMessage({ id: "agent.voice.call.feedback.prompt" })}
        </Text.Sans>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="icon-sm"
            variant={rating === "good" ? "default" : "outline"}
            aria-label={formatMessage({ id: "agent.voice.call.feedback.good" })}
            aria-pressed={rating === "good"}
            disabled={status === "submitting"}
            onClick={handleSelectGood}
            data-testid="agent-voice-call-feedback-good"
          >
            <ThumbsUp size={14} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant={rating === "bad" ? "default" : "outline"}
            aria-label={formatMessage({ id: "agent.voice.call.feedback.bad" })}
            aria-pressed={rating === "bad"}
            disabled={status === "submitting"}
            onClick={handleSelectBad}
            data-testid="agent-voice-call-feedback-bad"
          >
            <ThumbsDown size={14} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {rating === "bad" ? (
        <div className="flex flex-col gap-2" data-testid="agent-voice-call-feedback-details">
          <div className="flex flex-wrap gap-1.5">
            {CALL_FEEDBACK_TAGS.map(({ id, labelId }) => {
              const selected = selectedTags.includes(id);
              return (
                <Button
                  key={id}
                  type="button"
                  size="xs"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  data-feedback-tag={id}
                  onClick={handleToggleTag}
                  data-testid={`agent-voice-call-feedback-tag-${id}`}
                >
                  {formatMessage({ id: labelId })}
                </Button>
              );
            })}
          </div>
          <Input
            value={note}
            onChange={handleNoteChange}
            maxLength={VOICE_FEEDBACK_NOTE_MAX_CHARS}
            placeholder={formatMessage({ id: "agent.voice.call.feedback.notePlaceholder" })}
            data-testid="agent-voice-call-feedback-note"
          />
          <div className="flex items-center justify-end">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={status === "submitting"}
              onClick={handleSubmitBad}
              data-testid="agent-voice-call-feedback-submit"
            >
              {formatMessage({
                id: status === "submitting"
                  ? "agent.voice.call.feedback.submitting"
                  : "agent.voice.call.feedback.submit",
              })}
            </Button>
          </div>
        </div>
      ) : null}

      {status === "saved" ? (
        <Text.Sans size="small" variant="note" data-testid="agent-voice-call-feedback-saved">
          {formatMessage({ id: "agent.voice.call.feedback.saved" })}
        </Text.Sans>
      ) : status === "failed" ? (
        <Text.Sans size="small" variant="danger" data-testid="agent-voice-call-feedback-error">
          {formatMessage({ id: "agent.voice.call.feedback.failed" })}
        </Text.Sans>
      ) : null}
    </div>
  );
}

const EMPTY_CAPTIONS: readonly AgentVoiceCaption[] = [];
const captionKey = (line: AgentVoiceCaption) => line.id;

export type AgentVoiceCallPanelProps = {
  call: AgentVoiceCall;
  /** Now (ms), for the live timer. */
  now: number;
  /** The Card's element, for bringing the window forward. */
  windowRef?: Ref<HTMLDivElement>;
  onHangUp: () => void;
  onClose: () => void;
  onToggleMute: () => void;
  onToggleSound: () => void;
  onUnlockPlayback: () => void;
  onSubmitFeedback?: (payload: AgentVoiceCallFeedbackRequest) => Promise<void>;
};

export function AgentVoiceCallPanel({ call, now, windowRef, onHangUp, onClose, onToggleMute, onToggleSound, onUnlockPlayback, onSubmitFeedback }: AgentVoiceCallPanelProps) {
  const { formatMessage } = useIntl();
  const { agent, phase } = call;
  const name = agent.name;
  const inCall = phase === "live" || phase === "reconnecting";
  const over = phase === "ended" || phase === "failed";
  const visibleCaptions = !over && call.captions.length > 0 ? call.captions : EMPTY_CAPTIONS;
  const {
    scrollRef: captionsScrollRef,
    listRef: captionsListRef,
    onScroll: onCaptionsScroll,
    atEnd: captionsAtEnd,
    jumpToNewest: jumpToLatestCaption,
  } = useFollowNewest(visibleCaptions, captionKey);

  // What a screen reader hears: each change of phase, once; never the ticking clock.
  const announcement = phase === "starting" || phase === "connecting"
    ? formatMessage({ id: "agent.voice.call.connecting" })
    : phase === "reconnecting"
      ? formatMessage({ id: "agent.voice.call.reconnecting" })
      : phase === "live"
        ? formatMessage({ id: "agent.voice.call.connected" })
        : phase === "ended"
          ? formatMessage({ id: "agent.voice.call.ended" }, { duration: formatCallClock(call.durationMs ?? 0) })
          : formatMessage({ id: "agent.voice.call.notConnected" });
  const stateLine = phase === "live" ? formatCallClock(now - (call.liveSince ?? now)) : announcement;

  // What the person needs to know, one plain sentence each: `recovery` when it
  // says what to do next (helper text), else what happened or where the record is (body text).
  const notes: Array<{ text: string; recovery: boolean }> = [];
  if (phase === "failed" && call.problem) notes.push({ text: formatMessage({ id: PROBLEM_TEXT[call.problem] }, { name }), recovery: PROBLEM_RECOVERS[call.problem] });
  const micWarning = inCall && call.micBlocked ? formatMessage({ id: MIC_LIVE_TEXT[call.micBlocked] }, { name }) : null;
  if (inCall && call.playbackBlocked) notes.push({ text: formatMessage({ id: "agent.voice.call.playbackBlocked" }, { name }), recovery: true });
  if (phase === "ended") {
    const isCodexRealtime = call.transport === "codex_realtime";
    const maxMinutes = isCodexRealtime ? CODEX_REALTIME_CALL_MAX_MINUTES : AGENT_VOICE_CALL_MAX_MINUTES;
    if (call.endReason === "lost") notes.push({ text: formatMessage({ id: "agent.voice.call.connectionLost" }), recovery: false });
    if (call.endReason === "closed" && (call.durationMs ?? 0) >= maxMinutes * 60_000 - LIMIT_MARGIN_MS) {
      notes.push({ text: formatMessage({ id: "agent.voice.call.limit" }, { minutes: maxMinutes }), recovery: false });
    }
    if (!isCodexRealtime) {
      notes.push({ text: formatMessage({ id: "agent.voice.call.record" }, { name }), recovery: false });
    }
  }

  // Toggles keep their names and say their state with aria-pressed, lit only when something is off (Kirby):
  // Mute pressed is muted, Sound off pressed is sound off (or held back by the browser until a click).
  const muteLabel = formatMessage({ id: "agent.voice.call.mute" });
  const soundLabel = formatMessage({ id: "agent.voice.call.soundOff" });
  const soundOff = call.speakerOff || call.playbackBlocked;
  const micUnavailableLabel = formatMessage({ id: "agent.voice.call.micUnavailable" });
  const hangUpLabel = formatMessage({ id: "agent.voice.call.hangUp" });

  return (
    <Card
      ref={windowRef}
      tabIndex={-1}
      role="region"
      aria-label={formatMessage({ id: "agent.voice.call.window" }, { name })}
      // Drawn like the other floating things (Raft DS › Elevation): layer-popover, a line-seam ring and shadow-float,
      // in place of the Card's own surface and hairline; the Card keeps its parts and padding.
      className="pointer-events-auto w-full max-w-[360px] border-0 bg-layer-popover shadow-float ring-1 ring-line-seam outline-none focus-visible:shadow-focus"
      data-testid="agent-voice-call-window"
      data-phase={phase}
    >
      <CardHeader>
        <CardLeading>
          {/* Speaking: a still ring round the agent's face (raft-ui has no speaking mark; statuses never animate). */}
          <AvatarSlot
            context="call-window"
            type="agent"
            agentAvatarUrl={agent.avatarUrl}
            className={call.agentSpeaking ? "outline-2 outline-offset-2 outline-presence-online" : undefined}
          />
        </CardLeading>
        <CardTitle className="truncate" data-speaking={call.agentSpeaking || undefined} data-testid="agent-voice-call-name">
          {name}
        </CardTitle>
        {/* The state or the ticking clock is data about the call, not helper text. */}
        <CardSubtitle className="tabular-nums" data-testid="agent-voice-call-state">
          {stateLine}
        </CardSubtitle>
        <span className="sr-only" role="status" aria-live="polite" data-testid="agent-voice-call-announcement">
          {announcement}
        </span>
      </CardHeader>
      {/* One body at the card's padding: the text, then the buttons right under it. */}
      <CardContent className="flex flex-col gap-3">
        {visibleCaptions.length > 0 ? (
          <ScrollArea
            ref={captionsScrollRef}
            onScroll={onCaptionsScroll}
            fade
            size="small"
            overscroll="contain"
            className="max-h-[min(12rem,32dvh)] [overflow-anchor:none]"
            contentClassName="pr-2"
            data-testid="agent-voice-call-captions"
          >
            <ol ref={captionsListRef} className="m-0 flex list-none flex-col gap-1.5 p-0">
              {visibleCaptions.map((line) => (
                <li key={line.id}>
                  <Text.Sans size="small" variant={line.mine ? "note" : "default"} className="break-words">
                    <span className="mr-1 font-semibold">
                      {formatMessage(
                        { id: "agent.voice.call.captionWho" },
                        { name: line.mine ? formatMessage({ id: "agent.voice.call.you" }) : name },
                      )}
                    </span>
                    {line.text}
                  </Text.Sans>
                </li>
              ))}
            </ol>
          </ScrollArea>
        ) : null}
        {micWarning ? (
          <Banner intent="warning" density="sm" withIcon data-testid="agent-voice-call-mic">
            {micWarning}
          </Banner>
        ) : null}
        {notes.length > 0 ? (
          <div className="stack-y-1" data-testid="agent-voice-call-notes">
            {notes.map((note) => note.recovery
              ? <Text.Sans key={note.text} size="small" variant="muted">{helperText(note.text, { why: "recovery", about: "call" })}</Text.Sans>
              : <Text.Sans key={note.text} size="small">{note.text}</Text.Sans>)}
          </div>
        ) : null}
        {phase === "ended" && call.callId && onSubmitFeedback ? (
          <AgentVoiceCallFeedback key={call.callId} onSubmitFeedback={onSubmitFeedback} />
        ) : null}
        <div className="flex items-center justify-end gap-2">
          {visibleCaptions.length > 0 && !captionsAtEnd ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={jumpToLatestCaption}
              className="mr-auto shrink-0"
              data-testid="agent-voice-call-captions-jump"
            >
              <ArrowDown size={12} aria-hidden="true" />
              {formatMessage({ id: "message.chatPanel.backToBottom" })}
            </Button>
          ) : null}
          {over ? (
            <Button variant="default" onClick={onClose} data-testid="agent-voice-call-close">
              {formatMessage({ id: "common.close" })}
            </Button>
          ) : (
            <>
              {inCall ? (
                <>
                  {call.micBlocked ? (
                    // Unavailable while the microphone is lost. Base UI's Toggle can't stay focusable when disabled, so this is
                    // the same panel action as a Button (its aria-pressed draws the same sticker), focusable for its tooltip's reason.
                    <Tooltip content={micUnavailableLabel}>
                      <PanelAction aria-label={muteLabel} aria-pressed={call.muted} disabled focusableWhenDisabled data-testid="agent-voice-call-mute">
                        <MicOff />
                      </PanelAction>
                    </Tooltip>
                  ) : (
                    <Tooltip content={muteLabel}>
                      <PanelToggleAction aria-label={muteLabel} pressed={call.muted} onPressedChange={onToggleMute} data-testid="agent-voice-call-mute">
                        {call.muted ? <MicOff /> : <Mic />}
                      </PanelToggleAction>
                    </Tooltip>
                  )}
                  <Tooltip content={soundLabel}>
                    <PanelToggleAction
                      aria-label={soundLabel}
                      pressed={soundOff}
                      onPressedChange={call.playbackBlocked ? onUnlockPlayback : onToggleSound}
                      data-testid="agent-voice-call-sound"
                    >
                      {soundOff ? <VolumeOff /> : <Volume2 />}
                    </PanelToggleAction>
                  </Tooltip>
                </>
              ) : null}
              <Tooltip content={hangUpLabel}>
                <Button variant="warning" size="icon-lg" aria-label={hangUpLabel} onClick={onHangUp} data-testid="agent-voice-call-hang-up">
                  <PhoneOff />
                </Button>
              </Tooltip>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
