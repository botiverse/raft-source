import { useCallback, useState } from "react";
import type { ChangeEvent, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { X } from "lucide-react";
import { VOICE_FEEDBACK_NOTE_MAX_CHARS } from "@botiverse/raft-shared";
import type { VoiceDictationFeedbackRequest, VoiceFeedbackTag } from "@botiverse/raft-shared";
import { Button, CheckboxIndicator, Input, Text, helperText } from "@botiverse/raft-ui";
import Banner from "../../components/ui/Banner";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { MessageId } from "../../i18n/messages/en";
import type { VoiceDictationFeedbackTarget } from "./voiceDictationController";
import type { VoiceDictationError, VoiceDictationQuota } from "./voiceDictationTransport";
import { voiceDictationErrorMessage, voiceDictationLowQuotaMessage } from "./voiceDictationPresentation";

export interface ComposerVoiceDictationNoticeProps {
  error: VoiceDictationError | null;
  lowQuota: VoiceDictationQuota | null;
  onDismissError: () => void;
  onDismissLowQuota: () => void;
  feedbackTarget?: VoiceDictationFeedbackTarget | null;
  onDismissFeedback?: () => void;
  onSubmitFeedback?: (payload: VoiceDictationFeedbackRequest) => Promise<void>;
}

const DICTATION_FEEDBACK_TAGS: ReadonlyArray<{ id: VoiceFeedbackTag; labelId: MessageId }> = [
  { id: "wrong_word", labelId: "message.composer.dictation.feedback.tag.wrongWord" },
  { id: "bad_refine", labelId: "message.composer.dictation.feedback.tag.badRefine" },
  { id: "too_slow", labelId: "message.composer.dictation.feedback.tag.tooSlow" },
  { id: "cut_off", labelId: "message.composer.dictation.feedback.tag.cutOff" },
  { id: "other", labelId: "message.composer.dictation.feedback.tag.other" },
];

/** Preserve composer focus when clicking buttons on a dictation notice. */
function keepFocusOnButtonPress(event: MouseEvent<HTMLDivElement>) {
  if (event.target instanceof Element && event.target.closest("button")) {
    event.preventDefault();
  }
}

function DictationBadCaseStrip({
  target,
  onDismiss,
  onSubmit,
}: {
  target: VoiceDictationFeedbackTarget;
  onDismiss: () => void;
  onSubmit: (payload: VoiceDictationFeedbackRequest) => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const [expanded, setExpanded] = useState(false);
  const [selectedTags, setSelectedTags] = useState<VoiceFeedbackTag[]>([]);
  const [note, setNote] = useState("");
  const [includeSample, setIncludeSample] = useState(false);
  const [status, setStatus] = useState<"idle" | "submitting" | "saved" | "failed">("idle");

  const handleOpen = useCallback(() => setExpanded(true), []);
  const handleCloseForm = useCallback(() => setExpanded(false), []);
  const handleToggleConsent = useCallback(() => setIncludeSample((prev) => !prev), []);
  const handleNoteChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setNote(event.target.value);
  }, []);

  const handleToggleTag = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const tag = event.currentTarget.dataset.feedbackTag as VoiceFeedbackTag | undefined;
    if (!tag) return;
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
  }, []);

  const handleSubmit = useCallback(() => {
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
    <div
      className="rounded-control border border-line-hairline bg-layer-surface px-2.5 py-1.5"
      onMouseDown={keepFocusOnButtonPress}
      data-testid="composer-voice-dictation-feedback"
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
            onClick={onDismiss}
            aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      ) : !expanded ? (
        <div className="flex items-center justify-between gap-2">
          <Text.Sans size="small" variant="note">
            {formatMessage({ id: "message.composer.dictation.feedback.prompt" })}
          </Text.Sans>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleOpen}
              data-testid="composer-voice-dictation-feedback-open"
            >
              {formatMessage({ id: "message.composer.dictation.feedback.report" })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={onDismiss}
              aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
              data-testid="composer-voice-dictation-feedback-dismiss"
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Text.Sans size="small" className="font-semibold">
              {formatMessage({ id: "message.composer.dictation.feedback.title" })}
            </Text.Sans>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={onDismiss}
              aria-label={formatMessage({ id: "message.composer.dictation.feedback.dismiss" })}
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
            maxLength={VOICE_FEEDBACK_NOTE_MAX_CHARS}
            placeholder={formatMessage({ id: "message.composer.dictation.feedback.notePlaceholder" })}
            data-testid="composer-voice-dictation-feedback-note"
          />
          <button
            type="button"
            role="checkbox"
            aria-checked={includeSample}
            onClick={handleToggleConsent}
            className="flex items-center gap-2 self-start rounded-control text-left outline-none focus-visible:shadow-focus"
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
              onClick={handleSubmit}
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
  );
}

/**
 * Quiet warning banner above the composer for dictation errors (microphone
 * permission/hardware, quota exhausted, rate limit, connection drop),
 * nearly-exhausted daily quota, or the internal-only post-dictation issue
 * reporting strip (#raft-feature-flag:#24, #wg-call:#6).
 */
export function ComposerVoiceDictationNotice({
  error,
  lowQuota,
  onDismissError,
  onDismissLowQuota,
  feedbackTarget,
  onDismissFeedback,
  onSubmitFeedback,
}: ComposerVoiceDictationNoticeProps) {
  const intl = useIntl();
  const { options: timeOptions } = useTimeFormatter();
  const dismissLabel = intl.formatMessage({ id: "message.composer.dictation.dismissNotice" });

  if (error) {
    const message = voiceDictationErrorMessage(error, intl, timeOptions);
    const intent = error.code === "session_limit_reached" ? "info" : "warning";
    return (
      <Banner
        intent={intent}
        density="sm"
        withIcon
        onMouseDown={keepFocusOnButtonPress}
        onClose={onDismissError}
        closeLabel={dismissLabel}
        data-testid="composer-voice-dictation-error"
      >
        {helperText(message, { why: "recovery", about: "dictation" })}
      </Banner>
    );
  }

  if (lowQuota) {
    const message = voiceDictationLowQuotaMessage(lowQuota, intl, timeOptions);
    return (
      <Banner
        intent="info"
        density="sm"
        withIcon
        live={false}
        onMouseDown={keepFocusOnButtonPress}
        onClose={onDismissLowQuota}
        closeLabel={dismissLabel}
        data-testid="composer-voice-dictation-quota"
      >
        {helperText(message, { why: "consequence", about: "dictation" })}
      </Banner>
    );
  }

  if (feedbackTarget && onDismissFeedback && onSubmitFeedback) {
    return (
      <DictationBadCaseStrip
        key={feedbackTarget.sessionId}
        target={feedbackTarget}
        onDismiss={onDismissFeedback}
        onSubmit={onSubmitFeedback}
      />
    );
  }

  return null;
}
