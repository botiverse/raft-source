import { useCallback } from "react";
import { useIntl } from "react-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@botiverse/raft-ui";
import { PLAYBACK_RATES, useVideoControlsMenuFocus, VIDEO_SHORTCUT_KEYS, VideoControlsButton } from "@botiverse/raft-ui/wip";

/** The keys that step the speed, as the menu shows them: `< >`. */
const SPEED_KEYS = [...VIDEO_SHORTCUT_KEYS.slower, ...VIDEO_SHORTCUT_KEYS.faster].join(" ");

/**
 * The speed button of a video's bar (`1×`) and Raft's own menu from it, 0.25× to 2× (raft-design
 * patterns/video.md). It replaces the native controls' ⋮ menu, which Raft Desktop had to hide.
 */
export function VideoSpeedMenu({ rate, onRateChange }: { rate: number; onRateChange: (rate: number) => void }) {
  const { formatMessage } = useIntl();
  const focus = useVideoControlsMenuFocus();
  const handleValueChange = useCallback((value: unknown) => onRateChange(Number(value)), [onRateChange]);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        onPointerDown={focus.triggerProps.onPointerDown}
        onKeyDown={focus.triggerProps.onKeyDown}
        aria-label={formatMessage({ id: "message.video.speed" }, { rate })}
        data-message-affordance="video-speed"
        render={<VideoControlsButton size="text" />}
      >
        {formatMessage({ id: "message.video.rate" }, { rate })}
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" finalFocus={focus.finalFocus}>
        <DropdownMenuLabel className="flex items-center gap-3">
          {formatMessage({ id: "message.video.speedTitle" })}
          <DropdownMenuShortcut>{SPEED_KEYS}</DropdownMenuShortcut>
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={rate} onValueChange={handleValueChange}>
          {PLAYBACK_RATES.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {option === 1 ? formatMessage({ id: "message.video.speedNormal" }) : formatMessage({ id: "message.video.rate" }, { rate: option })}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
