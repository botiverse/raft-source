import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Copy, Link2, MessageSquare } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  toast,
} from "@botiverse/raft-ui";
import {
  formatTimecode,
  Timecode,
  TimecodeCurrent,
  TimecodeDuration,
  useVideoControlsMenuFocus,
  frameMomentTime,
  useVideoTime,
  VIDEO_SHORTCUT_KEYS,
  VideoControlsButton,
} from "@botiverse/raft-ui/wip";
import type { VideoPlayback } from "@botiverse/raft-ui/wip";
import { copyTextToClipboard } from "../../../utils/clipboard";

/**
 * The time on a preview's bar, to the millisecond, and its menu: put the frame on the comment (T),
 * copy the time, copy a link that opens the video at it. It alone re-renders every frame.
 */
export function VideoTimeMenu({
  playback,
  onAnchorTime,
  momentLink,
  frameRate = null,
}: {
  playback: Pick<VideoPlayback, "element" | "duration" | "getCurrentTime"> & Partial<Pick<VideoPlayback, "frameRate">>;
  /** Absent where the video takes no comments. */
  onAnchorTime?: () => void;
  /** The link to the video at a time; absent where the video has no message to link to. */
  momentLink?: (time: number) => string;
  /** The file's frame rate once known: "Comment at" names the time the comment stores (its frame's middle). */
  frameRate?: number | null;
}) {
  const { formatMessage } = useIntl();
  const focus = useVideoControlsMenuFocus();
  const time = useVideoTime(playback);
  const now = formatTimecode(time);
  const copy = useCallback((text: string) => {
    void copyTextToClipboard(text, formatMessage, { view: playback.element?.ownerDocument.defaultView }).then(
      () => toast.success(formatMessage({ id: "common.lightbox.copied" })),
      () => toast.error(formatMessage({ id: "message.video.copyFailed" })),
    );
  }, [formatMessage, playback.element]);
  const copyTime = useCallback(() => copy(now), [copy, now]);
  // The frame a comment or a link takes is getCurrentTime()'s, as the comment stores it: played to the
  // end the time shown is the length, which is no frame (raft-ui useVideoTime).
  const { getCurrentTime } = playback;
  const copyLink = useCallback(() => {
    if (momentLink) copy(momentLink(getCurrentTime()));
  }, [copy, getCurrentTime, momentLink]);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        onPointerDown={focus.triggerProps.onPointerDown}
        onKeyDown={focus.triggerProps.onKeyDown}
        aria-label={formatMessage({ id: "message.video.currentTime" }, { time: now })}
        data-message-affordance="video-time"
        render={<VideoControlsButton size="text" />}
      >
        <Timecode>
          <TimecodeCurrent value={time} />
          {Number.isFinite(playback.duration) ? <TimecodeDuration value={playback.duration} /> : null}
        </Timecode>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" finalFocus={focus.finalFocus}>
        {onAnchorTime ? (
          <DropdownMenuItem onClick={onAnchorTime} data-message-affordance="video-time-comment">
            <MessageSquare />
            {formatMessage({ id: "message.video.commentAt" }, { time: formatTimecode(frameMomentTime(playback.element?.ended ? getCurrentTime() : time, frameRate)) })}
            <DropdownMenuShortcut>{VIDEO_SHORTCUT_KEYS["anchor-time"][0]}</DropdownMenuShortcut>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={copyTime}>
          <Copy />
          {formatMessage({ id: "message.video.copyTime" })}
        </DropdownMenuItem>
        {momentLink ? (
          <DropdownMenuItem onClick={copyLink} data-message-affordance="video-time-copy-link">
            <Link2 />
            {formatMessage({ id: "message.video.copyMomentLink" })}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
