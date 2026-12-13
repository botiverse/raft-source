import { useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { useIntl } from "react-intl";
import { Mic } from "lucide-react";
import {
  Button,
  Popover,
  PopoverArrow,
  PopoverContent,
} from "@botiverse/raft-ui";
import { labelWithShortcut } from "../../components/ui/LabelWithShortcut";
import Tooltip from "../../components/ui/Tooltip";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useShortcutBinding } from "../shortcuts/useShortcutBinding";
import type { VoiceDictationPhase } from "./voiceDictationController";
import type { VoiceDictationGestureMode } from "./voiceDictationGesture";
import {
  dictationHaloOpacity,
  dictationHaloScale,
  formatDictationClock,
  voiceDictationQuotaExhaustedTooltip,
} from "./voiceDictationPresentation";

export interface ComposerVoiceDictationControlsProps {
  phase: VoiceDictationPhase;
  gestureMode: VoiceDictationGestureMode;
  /** Smoothed perceptual microphone level in `[0, 1]` driving halo expansion & opacity. */
  audioLevel: number;
  /** Elapsed listening time in ms (shown in the press-and-hold popover). */
  elapsedMs: number;
  /** Daily dictation quota is exhausted: disables the mic button with a reset-time tooltip. */
  quotaExhausted?: boolean;
  /** ISO reset timestamp shown in the disabled mic button's hover tooltip. */
  quotaResetsAt?: string;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  onPointerDown: (e: PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (e: PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: (e: PointerEvent<HTMLButtonElement>) => void;
  onClick: (e?: MouseEvent<HTMLButtonElement>) => void;
}

/**
 * Mic glyph size (px) for every phase. The rendered 18px also comes from CSS
 * (`IDLE_BUTTON_CLASS` `size-4.5` idle, raft-ui Button `icon-md` svg size active),
 * so never give the active Mic its own `size-*` class: that is what shrank it.
 */
const MIC_ICON_SIZE = 18;

const IDLE_BUTTON_CLASS = "size-8 rounded-chip [&_svg:not([class*='size-'])]:size-4.5 md:pointer-fine:size-(--bar-button-size) md:pointer-fine:rounded-(--bar-button-radius)";
const SPINNING_BUTTON_CLASS = "size-8 overflow-visible rounded-full [&_svg:not([class*='size-'])]:size-4.5 md:pointer-fine:size-(--bar-button-size)";
const ACTIVE_BUTTON_CLASS = "size-8 overflow-visible rounded-full hover:bg-transparent active:bg-transparent md:pointer-fine:size-(--bar-button-size)";

/**
 * Single-button composer toolbar control for streaming voice dictation
 * (#raft-feature-flag:#24, #proj-mobile:#532, #wg-live:#58):
 *
 * - One persistent `<Button>` DOM element across `idle -> starting -> listening -> finishing -> idle`
 *   so pointer capture and focus survive press-and-hold transitions cleanly.
 * - Idle: quiet ghost `Mic` icon button matching Attach / Expand.
 * - Starting (click -> mic live, including lazy engine load): neutral thin spinner ring
 *   around the `Mic` icon (no yellow circle, no volume halo, no premature hold red dot) so
 *   users do not speak before the mic stream opens; static ring under `prefers-reduced-motion`.
 * - Listening: active Raft-yellow circle with volume-reactive outer halo (`0–6 px` outward
 *   expansion, opacity `0.25–0.60`, fast ~60 ms attack / smooth ~250 ms release via controller
 *   envelope smoothing), static ring under `prefers-reduced-motion: reduce`.
 * - Finishing (stopped -> awaiting final/refined text while provisional underline is active):
 *   same neutral thin spinner ring around the `Mic` icon (no yellow circle or halo); remains
 *   strictly non-blocking so users can edit, send, or tap again to restart immediately, and
 *   exits on the exact same state update that clears the dashed composing underline.
 * - Press-and-hold mode: non-modal floating `<Popover>` above the Mic opens once `listening`
 *   begins, showing the live recording dot, "Release to stop", and elapsed clock (`0:00`).
 */
export function ComposerVoiceDictationControls({
  phase,
  gestureMode,
  audioLevel,
  elapsedMs,
  quotaExhausted = false,
  quotaResetsAt,
  onPointerEnter,
  onFocus,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onClick,
}: ComposerVoiceDictationControlsProps) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { options: timeOptions } = useTimeFormatter();
  const [buttonEl, setButtonEl] = useState<HTMLButtonElement | null>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const dictationShortcut = useShortcutBinding("voice-dictation");
  const shortcutCombo = dictationShortcut.combos[0];

  const isStarting = phase === "starting";
  const isListening = phase === "listening";
  const isFinishing = phase === "finishing";
  const isActive = isStarting || isListening;
  const isSpinning = isStarting || isFinishing;
  const isHolding = isActive && gestureMode === "holding";
  const isHoldingListening = isListening && gestureMode === "holding";
  const isDisabled = !isActive && quotaExhausted;

  const startLabel = formatMessage({ id: "message.composer.dictation.start" });
  const stopLabel = formatMessage({ id: "message.composer.dictation.stop" });
  const stopTooltip = formatMessage({ id: "message.composer.dictation.stopTooltip" });
  const startingLabel = formatMessage({ id: "message.composer.dictation.starting" });
  const listeningLabel = formatMessage({ id: "message.composer.dictation.listening" });
  const finishingLabel = formatMessage({ id: "message.composer.dictation.finishing" });
  const releaseToStopLabel = formatMessage({ id: "message.composer.dictation.releaseToStop" });

  // Screen-reader phase announcements only.
  const announcement = isStarting
    ? startingLabel
    : isHoldingListening
      ? releaseToStopLabel
      : isListening
        ? listeningLabel
        : isFinishing
          ? finishingLabel
          : "";

  const buttonClassName = isListening
    ? ACTIVE_BUTTON_CLASS
    : isSpinning
      ? (isDisabled ? `${SPINNING_BUTTON_CLASS} cursor-not-allowed` : SPINNING_BUTTON_CLASS)
      : isDisabled
        ? `${IDLE_BUTTON_CLASS} cursor-not-allowed`
        : IDLE_BUTTON_CLASS;
  const buttonLabel = isActive ? stopLabel : startLabel;
  const tooltipContent = isStarting
    ? startingLabel
    : isListening
      ? (shortcutCombo ? labelWithShortcut(stopTooltip, shortcutCombo, formatMessage) : stopTooltip)
      : isDisabled
        ? voiceDictationQuotaExhaustedTooltip(quotaResetsAt, intl, timeOptions)
        : isFinishing
          ? finishingLabel
          : (shortcutCombo ? labelWithShortcut(startLabel, shortcutCombo, formatMessage) : startLabel);

  const haloScale = dictationHaloScale(audioLevel, reducedMotion);
  const haloOpacity = dictationHaloOpacity(audioLevel, reducedMotion);

  return (
    <div
      className="flex items-center"
      data-testid="composer-voice-dictation-controls"
      data-dictation-phase={phase}
      data-dictation-gesture={gestureMode}
    >
      <span className="sr-only" role="status" aria-live="polite" data-testid="composer-voice-dictation-announcement">
        {announcement}
      </span>

      <Tooltip content={tooltipContent} disabled={isHolding}>
        <Button
          ref={setButtonEl}
          type="button"
          variant="ghost"
          size="icon-md"
          className={buttonClassName}
          disabled={isDisabled}
          focusableWhenDisabled
          onPointerEnter={isDisabled ? undefined : onPointerEnter}
          onFocus={isDisabled ? undefined : onFocus}
          onPointerDown={isDisabled ? undefined : onPointerDown}
          onPointerUp={isDisabled ? undefined : onPointerUp}
          onPointerCancel={isDisabled ? undefined : onPointerCancel}
          onClick={isDisabled ? undefined : onClick}
          data-testid="composer-voice-dictation-button"
          aria-label={buttonLabel}
          aria-keyshortcuts={!isDisabled && dictationShortcut.ariaKeyShortcuts ? dictationShortcut.ariaKeyShortcuts : undefined}
          aria-pressed={isActive}
        >
          {isListening ? (
            <span className="relative flex size-7 items-center justify-center">
              <span
                aria-hidden="true"
                data-testid="composer-voice-dictation-halo"
                className="pointer-events-none absolute inset-0 rounded-full bg-selected transition-[transform,opacity] duration-100 ease-linear motion-reduce:transition-none"
                style={{
                  transform: `scale(${haloScale})`,
                  opacity: haloOpacity,
                }}
              />
              <span className="relative flex size-7 items-center justify-center rounded-full bg-selected text-sticker-ink">
                {/* Same glyph size and stroke as idle so the Mic never shrinks when recording starts;
                    the 28px disc (= desktop --bar-button-size) gives the 18px glyph room (Kirby, #triage:#667). */}
                <Mic size={MIC_ICON_SIZE} aria-hidden="true" />
              </span>
            </span>
          ) : isSpinning ? (
            <span className="relative flex size-7 items-center justify-center">
              <Mic size={MIC_ICON_SIZE} aria-hidden="true" />
              <svg
                viewBox="0 0 28 28"
                aria-hidden="true"
                data-testid="composer-voice-dictation-spinner"
                data-reduced-motion={reducedMotion ? "true" : "false"}
                className={reducedMotion
                  ? "pointer-events-none absolute inset-0 size-7"
                  : "pointer-events-none absolute inset-0 size-7 animate-spin motion-reduce:animate-none"}
              >
                <circle
                  cx="14"
                  cy="14"
                  r="12.75"
                  fill="none"
                  strokeWidth="1.5"
                  className="stroke-line-hairline"
                />
                <circle
                  cx="14"
                  cy="14"
                  r="12.75"
                  fill="none"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeDasharray="21 80"
                  transform="rotate(-90 14 14)"
                  className="stroke-foreground-muted"
                />
              </svg>
            </span>
          ) : (
            <Mic size={MIC_ICON_SIZE} aria-hidden="true" />
          )}
        </Button>
      </Tooltip>

      <Popover open={isHoldingListening} modal={false}>
        <PopoverContent
          anchor={buttonEl}
          side="top"
          align="end"
          sideOffset={10}
          initialFocus={false}
          finalFocus={false}
          className="pointer-events-none min-w-0 rounded-chip px-2.5 py-1.5"
          data-testid="composer-voice-dictation-hold-popover"
        >
          <PopoverArrow />
          <div className="flex items-center gap-2 whitespace-nowrap text-caption font-semibold text-foreground">
            <span className="size-2 shrink-0 rounded-full bg-danger" aria-hidden="true" />
            <span>{releaseToStopLabel}</span>
            <span className="tabular-nums">{formatDictationClock(elapsedMs)}</span>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
