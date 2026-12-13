import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FocusEvent, MouseEvent, PointerEvent } from "react";
import { useIntl } from "react-intl";
import { ThumbsDown, ThumbsUp, X } from "lucide-react";
import { VOICE_FEEDBACK_NOTE_MAX_CHARS } from "@botiverse/raft-shared";
import type { VoiceDictationFeedbackRequest, VoiceFeedbackTag } from "@botiverse/raft-shared";
import { Button, CheckboxIndicator, Input, Popover, PopoverContent, Text } from "@botiverse/raft-ui";
import type { MessageId } from "../../i18n/messages/en";
import type { VoiceDictationFeedbackTarget } from "./voiceDictationController";
import {
  DICTATION_FEEDBACK_AUTO_DISMISS_MS,
  DICTATION_FEEDBACK_THANK_YOU_MS,
} from "./voiceDictationFeedbackPolicy";
import type { VoiceDictationFeedbackDismissReason } from "./voiceDictationFeedbackPolicy";

const DICTATION_FEEDBACK_TAGS: ReadonlyArray<{ id: VoiceFeedbackTag; labelId: MessageId }> = [
  { id: "wrong_word", labelId: "message.composer.dictation.feedback.tag.wrongWord" },
  { id: "bad_refine", labelId: "message.composer.dictation.feedback.tag.badRefine" },
  { id: "too_slow", labelId: "message.composer.dictation.feedback.tag.tooSlow" },
  { id: "cut_off", labelId: "message.composer.dictation.feedback.tag.cutOff" },
  { id: "other", labelId: "message.composer.dictation.feedback.tag.other" },
];

/** Preserve composer focus when clicking buttons on a dictation notice. */
function keepFocusOnButtonPress(event: MouseEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest("button")) {
    event.preventDefault();
  }
}

export function DictationFeedbackOverlay({
  target,
  onDismiss,
  onSubmit,
}: {
  target: VoiceDictationFeedbackTarget;
  onDismiss: (reason?: VoiceDictationFeedbackDismissReason) => void;
  onSubmit: (payload: VoiceDictationFeedbackRequest) => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const [anchorEl, setAnchorEl] = useState<HTMLSpanElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [selectedTags, setSelectedTags] = useState<VoiceFeedbackTag[]>([]);
  const [note, setNote] = useState("");
  const [includeSample, setIncludeSample] = useState(false);
  const [status, setStatus] = useState<"idle" | "submitting" | "saved" | "failed">("idle");
  const [pointerPaused, setPointerPaused] = useState(false);
  const [focusPaused, setFocusPaused] = useState(false);

  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);

  // Auto-fade the collapsed floating bar after 10 s of inactivity.
  useEffect(() => {
    if (expanded || status !== "idle" || pointerPaused || focusPaused) return;
    const timer = setTimeout(() => {
      dismissRef.current("auto");
    }, DICTATION_FEEDBACK_AUTO_DISMISS_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [expanded, focusPaused, pointerPaused, status]);

  // Auto-close the "Thanks" confirmation after 1.5 s.
  useEffect(() => {
    if (status !== "saved") return;
    const timer = setTimeout(() => {
      dismissRef.current("submitted");
    }, DICTATION_FEEDBACK_THANK_YOU_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [status]);

  const handleOpen = useCallback(() => {
    setStatus((prev) => (prev === "failed" ? "idle" : prev));
    setExpanded(true);
  }, []);
  const handleCloseForm = useCallback(() => {
    setExpanded(false);
    setFocusPaused(false);
    setStatus((prev) => (prev === "failed" ? "idle" : prev));
  }, []);
  const handleManualDismiss = useCallback(() => onDismiss("manual"), [onDismiss]);
  const handleSubmittedDismiss = useCallback(() => onDismiss("submitted"), [onDismiss]);
  const handlePopoverOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string }) => {
    if (!nextOpen && details?.reason === "escape-key") {
      onDismiss(status === "saved" ? "submitted" : "manual");
    }
  }, [onDismiss, status]);
  const handleToggleConsent = useCallback(() => setIncludeSample((prev) => !prev), []);
  const handleNoteChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setNote(event.target.value);
  }, []);
  const handlePointerEnter = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    setPointerPaused(true);
  }, []);
  const handlePointerLeave = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    setPointerPaused(false);
  }, []);
  const handleFocusCapture = useCallback(() => setFocusPaused(true), []);
  const handleBlurCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    setFocusPaused(false);
  }, []);

  const handleToggleTag = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const tag = event.currentTarget.dataset.feedbackTag as VoiceFeedbackTag | undefined;
    if (!tag) return;
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
  }, []);

  const handleSubmitGood = useCallback(() => {
    if (status === "submitting") return;
    setStatus("submitting");
    void onSubmit({
      sessionId: target.sessionId,
      rating: "good",
    })
      .then(() => setStatus("saved"))
      .catch(() => setStatus("failed"));
  }, [onSubmit, status, target.sessionId]);

  const handleSubmitBad = useCallback(() => {
    if (status === "submitting") return;
    setStatus("submitting");
    const trimmedNote = note.trim();
    void onSubmit({
      sessionId: target.sessionId,
      rating: "bad",
      ...(selectedTags.length > 0 ? { tags: selectedTags } : {}),
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      ...(includeSample
        ? {
            sample: {
              consent: true,
              raw: target.raw,
              refined: target.refined,
              ...(target.sent !== undefined ? { sent: target.sent } : {}),
            },
          }
        : {}),
    })
      .then(() => setStatus("saved"))
      .catch(() => setStatus("failed"));
  }, [includeSample, note, onSubmit, selectedTags, status, target]);

  return (
    <>
      <span
        ref={setAnchorEl}
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-0"
        data-testid="composer-voice-dictation-feedback-anchor"
      />
      <Popover open={anchorEl !== null} modal={false} onOpenChange={handlePopoverOpenChange}>
        <PopoverContent
          anchor={anchorEl}
          side="top"
          align="end"
          sideOffset={8}
          initialFocus={false}
          finalFocus={false}
          role="region"
          aria-label={formatMessage({ id: "message.composer.dictation.feedback.region" })}
          className={
            expanded
              ? "w-[min(360px,calc(100vw-1rem))] min-w-0 px-3 py-2"
              : "min-w-0 max-w-[min(360px,calc(100vw-1rem))] px-3 py-2"
          }
          data-testid="composer-voice-dictation-feedback-popover"
        >
          <div
            onMouseDown={keepFocusOnButtonPress}
            onPointerEnter={handlePointerEnter}
            onPointerLeave={handlePointerLeave}
            onFocusCapture={handleFocusCapture}
            onBlurCapture={handleBlurCapture}
            data-testid="composer-voice-dictation-feedback"
            data-feedback-overlay="floating"
          >
            {status === "saved" ? (
              <div className="flex items-center justify-between gap-2">
                <Text.Sans size="small" variant="note" data-testid="composer-voice-dictation-feedback-saved">
                  {formatMessage({ id: "message.composer.dictation.feedback.thanks" })}
                </Text.Sans>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={handleSubmittedDismiss}
                  aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
                  data-testid="composer-voice-dictation-feedback-dismiss"
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </div>
            ) : !expanded ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Text.Sans size="small" variant="note">
                    {formatMessage({ id: "message.composer.dictation.feedback.prompt" })}
                  </Text.Sans>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={handleSubmitGood}
                      disabled={status === "submitting"}
                      data-testid="composer-voice-dictation-feedback-good"
                    >
                      <ThumbsUp size={13} aria-hidden="true" />
                      {formatMessage({ id: "message.composer.dictation.feedback.good" })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={handleOpen}
                      disabled={status === "submitting"}
                      data-testid="composer-voice-dictation-feedback-open"
                    >
                      <ThumbsDown size={13} aria-hidden="true" />
                      {formatMessage({ id: "message.composer.dictation.feedback.report" })}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={handleManualDismiss}
                      aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
                      data-testid="composer-voice-dictation-feedback-dismiss"
                    >
                      <X size={14} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {status === "failed" ? (
                  <Text.Sans size="small" variant="danger" data-testid="composer-voice-dictation-feedback-error">
                    {formatMessage({ id: "message.composer.dictation.feedback.failed" })}
                  </Text.Sans>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2" data-testid="composer-voice-dictation-feedback-form">
                <div className="flex items-center justify-between gap-2">
                  <Text.Sans size="small" className="font-semibold">
                    {formatMessage({ id: "message.composer.dictation.feedback.title" })}
                  </Text.Sans>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={handleManualDismiss}
                    aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
                    data-testid="composer-voice-dictation-feedback-dismiss"
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {DICTATION_FEEDBACK_TAGS.map(({ id, labelId }) => {
                    const selected = selectedTags.includes(id);
                    return (
                      <Button
                        key={id}
                        type="button"
                        size="xs"
                        variant={selected ? "default" : "outline"}
                        aria-pressed={selected}
                        disabled={status === "submitting"}
                        data-feedback-tag={id}
                        onClick={handleToggleTag}
                        data-testid={`composer-voice-dictation-feedback-tag-${id}`}
                      >
                        {formatMessage({ id: labelId })}
                      </Button>
                    );
                  })}
                </div>
                <Input
                  value={note}
                  onChange={handleNoteChange}
                  disabled={status === "submitting"}
                  maxLength={VOICE_FEEDBACK_NOTE_MAX_CHARS}
                  placeholder={formatMessage({ id: "message.composer.dictation.feedback.notePlaceholder" })}
                  data-testid="composer-voice-dictation-feedback-note"
                />
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={includeSample}
                  disabled={status === "submitting"}
                  onClick={handleToggleConsent}
                  className="flex items-center gap-2 self-start rounded-control text-left outline-none focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-60"
                  data-testid="composer-voice-dictation-feedback-consent"
                >
                  <CheckboxIndicator checked={includeSample} />
                  <Text.Sans size="small" variant="note">
                    {formatMessage({ id: "message.composer.dictation.feedback.consent" })}
                  </Text.Sans>
                </button>
                {status === "failed" ? (
                  <Text.Sans size="small" variant="danger" data-testid="composer-voice-dictation-feedback-error">
                    {formatMessage({ id: "message.composer.dictation.feedback.failed" })}
                  </Text.Sans>
                ) : null}
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={handleCloseForm}
                    disabled={status === "submitting"}
                  >
                    {formatMessage({ id: "message.composer.dictation.feedback.cancel" })}
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    onClick={handleSubmitBad}
                    disabled={status === "submitting"}
                    data-testid="composer-voice-dictation-feedback-submit"
                  >
                    {formatMessage({
                      id: status === "submitting"
                        ? "message.composer.dictation.feedback.submitting"
                        : "message.composer.dictation.feedback.submit",
                    })}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}
