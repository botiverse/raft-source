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
import Tooltip from "../../components/ui/Tooltip";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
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
const ACTIVE_BUTTON_CLASS = "size-8 overflow-visible rounded-full hover:bg-transparent active:bg-transparent md:pointer-fine:size-(--bar-button-size)";

/**
 * Single-button composer toolbar control for streaming voice dictation
 * (#raft-feature-flag:#24, Kirby design spec msg=da8249f9 + msg=8bbee671 + msg=a52e6c28):
 *
 * - One persistent `<Button>` DOM element across `idle -> starting -> listening -> idle`
 *   so pointer capture and focus survive press-and-hold transitions cleanly.
 * - Idle: quiet ghost `Mic` icon button matching Attach / Expand.
 * - Starting (click -> mic live): switches to the active Raft-yellow circle immediately
 *   with a flat, still outer halo (`scale(1.143)`, opacity `0.25`) so the user gets
 *   zero-wait feedback while seeing audio capture hasn't started picking up sound yet.
 * - Listening: the yellow outer halo tracks speech volume (`0–6 px` outward expansion,
 *   opacity `0.25–0.60`, fast ~60 ms attack / smooth ~250 ms release via controller
 *   envelope smoothing), stays still below the noise floor, and renders a fixed static
 *   ring under `prefers-reduced-motion: reduce`.
 * - Non-blocking stop: clicking stop returns immediately to idle while final refinement
 *   settles silently in the background (no blocking "Finishing…" spinner).
 * - Press-and-hold mode: non-modal floating `<Popover>` above the Mic shows the live
 *   recording dot, "Release to stop", and elapsed clock (`0:04`).
 */
export function ComposerVoiceDictationControls({
  phase,
  gestureMode,
  audioLevel,
  elapsedMs,
  quotaExhausted = false,
  quotaResetsAt,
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

  const isStarting = phase === "starting";
  const isListening = phase === "listening";
  const isActive = isStarting || isListening;
  const isHolding = isActive && gestureMode === "holding";
  const isDisabled = !isActive && quotaExhausted;

  const startLabel = formatMessage({ id: "message.composer.dictation.start" });
  const stopLabel = formatMessage({ id: "message.composer.dictation.stop" });
  const stopTooltip = formatMessage({ id: "message.composer.dictation.stopTooltip" });
  const listeningLabel = formatMessage({ id: "message.composer.dictation.listening" });
  const releaseToStopLabel = formatMessage({ id: "message.composer.dictation.releaseToStop" });

  // Screen-reader phase announcements only.
  const announcement = isHolding
    ? releaseToStopLabel
    : isActive
      ? listeningLabel
      : "";

  const buttonClassName = isActive
    ? ACTIVE_BUTTON_CLASS
    : isDisabled
      ? `${IDLE_BUTTON_CLASS} cursor-not-allowed`
      : IDLE_BUTTON_CLASS;
  const buttonLabel = isActive ? stopLabel : startLabel;
  const tooltipContent = isActive
    ? stopTooltip
    : isDisabled
      ? voiceDictationQuotaExhaustedTooltip(quotaResetsAt, intl, timeOptions)
      : startLabel;

  // Keep the halo flat and still during `starting` until mic capture is live.
  const haloLevel = isListening ? audioLevel : 0;
  const haloScale = dictationHaloScale(haloLevel, reducedMotion);
  const haloOpacity = dictationHaloOpacity(haloLevel, reducedMotion);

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
          onPointerDown={isDisabled ? undefined : onPointerDown}
          onPointerUp={isDisabled ? undefined : onPointerUp}
          onPointerCancel={isDisabled ? undefined : onPointerCancel}
          onClick={isDisabled ? undefined : onClick}
          data-testid="composer-voice-dictation-button"
          aria-label={buttonLabel}
          aria-pressed={isActive}
        >
          {isActive ? (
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
          ) : (
            <Mic size={MIC_ICON_SIZE} aria-hidden="true" />
          )}
        </Button>
      </Tooltip>

      <Popover open={isHolding} modal={false}>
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
