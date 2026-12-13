import { useCallback } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import {
  formatTimecode,
  Scrubber,
  ScrubberBuffered,
  ScrubberControl,
  ScrubberIndicator,
  ScrubberMarker,
  ScrubberMarkers,
  ScrubberThumb,
  useVideoTime,
} from "@botiverse/raft-ui/wip";
import type { VideoPlayback } from "@botiverse/raft-ui/wip";

/** A comment's place on the scrubber: its id and its time in seconds. */
export type VideoScrubberMarker = { id: string; time: number };

/**
 * The progress bar of a video's bar, with a marker per comment that has a time (in the preview).
 * It alone re-renders every frame while the video plays (useVideoTime), not the player around it.
 */
export function VideoScrubber({
  playback,
  seek,
  markers,
  onMarker,
}: {
  playback: Pick<VideoPlayback, "element" | "duration" | "bufferedEnd">;
  /** The video's one seek queue (useSettledSeek), shared with its frame steps and jumps. */
  seek: (seconds: number) => void;
  markers?: readonly VideoScrubberMarker[];
  /** A marker pressed: jump to its comment's time. */
  onMarker?: (time: number) => void;
}) {
  const { formatMessage } = useIntl();
  const time = useVideoTime(playback);
  const handleMarker = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    onMarker?.(Number(event.currentTarget.dataset.time));
  }, [onMarker]);
  return (
    <Scrubber value={time} max={playback.duration} onValueChange={seek}>
      {markers && markers.length > 0 ? (
        <ScrubberMarkers>
          {markers.map((marker) => (
            <ScrubberMarker
              key={marker.id}
              value={marker.time}
              data-time={marker.time}
              data-message-affordance="video-comment-marker"
              aria-label={formatMessage({ id: "message.video.commentAt" }, { time: formatTimecode(marker.time) })}
              onClick={handleMarker}
            />
          ))}
        </ScrubberMarkers>
      ) : null}
      <ScrubberControl>
        <ScrubberBuffered value={playback.bufferedEnd} />
        <ScrubberIndicator />
        <ScrubberThumb aria-label={formatMessage({ id: "message.video.seek" })} />
      </ScrubberControl>
    </Scrubber>
  );
}
