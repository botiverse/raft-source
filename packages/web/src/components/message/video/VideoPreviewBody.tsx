import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { Maximize, Minimize, Pause, PictureInPicture2, Play, StepBack, StepForward, Volume2, VolumeX } from "lucide-react";
import {
  frameMomentTime,
  frameStepTime,
  useVideoPlayback,
  useVideoShortcuts,
  VideoControls,
  VideoControlsButton,
  VideoControlsRow,
  VideoControlsSpacer,
} from "@botiverse/raft-ui/wip";
import { PreviewCommentModeContext } from "../attachmentPreviewChrome";
import { consumePendingVideoSeek, registerVideoTimestampJumpHandler } from "../attachmentCommentAnchors";
import { createVideoSeekCoalescer } from "../videoTimestampSeekCoalesce";
import type { VideoSeekTarget } from "../videoTimestampSeekCoalesce";
import { useAttachmentComments } from "../useAttachmentComments";
import { VideoScrubber } from "./VideoScrubber";
import type { VideoScrubberMarker } from "./VideoScrubber";
import { VideoSpeedMenu } from "./VideoSpeedMenu";
import { VideoTimeMenu } from "./VideoTimeMenu";
import { useVideoPlayerFrameRate } from "./videoFrameRate";
import { useVideoFullscreen } from "./videoFullscreen";
import { videoMomentLink } from "./videoMoment";
import { useKeepPlaybackRate, useSettledSeek } from "./videoSeek";
import { usePreviewVideoHandoff } from "./videoHandoff";

/** raft-ui useVideoPlayback's step until the file's rate is known (videoFrameRate.ts); on a 24 or 25 fps file it may repeat the same frame. */
const FALLBACK_FRAME_RATE = 30;

/** The player's video, for a coalesced jump (videoTimestampSeekCoalesce): its write goes through the video's seek queue. */
function seekTarget(el: HTMLVideoElement, seek: (seconds: number) => void): VideoSeekTarget {
  return {
    pause: () => { el.pause(); },
    setCurrentTime: seek,
    get paused() { return el.paused; },
  };
}

const COMPOSER_FIELD = '[data-message-affordance="attachment-comment-composer"] :is([data-testid="composer-textarea"], [contenteditable="true"])';

/**
 * A video in a file preview (the lightbox, a file tab): the picture and Raft's bar docked under it
 * (raft-design patterns/video.md): the scrubber with a marker per comment, play, the frame steps,
 * the time to the millisecond and its menu, speed, mute, picture in picture and full screen. With
 * comments, the comment being written takes the time at its first keystroke while the video plays
 * on (PreviewVideoBridge); Esc in the composer and a sent comment come back here.
 */
export function VideoPreviewBody({
  url,
  filename,
  commentsEnabled,
  attachmentId,
  fileId = attachmentId,
  messageLink,
  inPreview = false,
}: {
  url: string;
  filename: string;
  commentsEnabled: boolean;
  attachmentId: string | null;
  /** The attachment the video is, for its frame rate (read from the file); with or without comments. Defaults to `attachmentId`. */
  fileId?: string | null;
  /** The permalink of the message the video is on, for "Copy link to this moment". */
  messageLink?: string;
  /** Drawn in the preview lightbox: the player takes focus when it opens, so its keys work at once. */
  inPreview?: boolean;
}) {
  const { formatMessage } = useIntl();
  const rootRef = useRef<HTMLDivElement | null>(null);
  // In the lightbox the player takes focus as it opens, so its keys work at once.
  const setRoot = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node;
    if (node && inPreview) node.focus({ preventScroll: true });
  }, [inPreview]);
  const [element, setElement] = useState<HTMLVideoElement | null>(null);
  const frameRate = useVideoPlayerFrameRate(fileId, element);
  const { ref: playbackRef, ...videoPlayback } = useVideoPlayback({ frameRate: frameRate ?? undefined });
  // The video's one seek queue: the scrubber, the frame steps and the jumps to a comment all go
  // through it, so a step taken while a drag is still seeking starts from where the drag goes, and
  // currentTime is written once per landed seek (useSettledSeek). A held , or . steps every few ms.
  const settled = useSettledSeek(element);
  const { pause, getCurrentTime: frameTime } = videoPlayback;
  // From the frame on screen (paused, the picture can be a frame ahead of currentTime), or from where
  // a seek still on its way goes.
  const stepFrame = useCallback((direction: -1 | 1) => {
    pause();
    settled.seek(frameStepTime(settled.target(frameTime), frameRate ?? FALLBACK_FRAME_RATE, direction));
  }, [frameRate, frameTime, pause, settled]);
  const playback = useMemo(() => ({ ...videoPlayback, stepFrame }), [stepFrame, videoPlayback]);
  const videoRef = useCallback((node: HTMLVideoElement | null) => {
    playbackRef(node);
    setElement(node);
  }, [playbackRef]);
  const { getCurrentTime } = playback;
  const ctx = useContext(PreviewCommentModeContext);
  const commentsOn = commentsEnabled && ctx !== null;
  const pushAnchor = ctx?.pushAnchor;
  const registerVideo = ctx?.registerVideo;
  const { fullscreen, toggleFullscreen } = useVideoFullscreen(rootRef);

  useKeepPlaybackRate(element);
  // The lightbox opened from a message's inline player goes on from its time (#triage:#858); a file tab never.
  usePreviewVideoHandoff(inPreview ? fileId : null, element, settled.seek);
  const previousFrame = useCallback(() => stepFrame(-1), [stepFrame]);
  const nextFrame = useCallback(() => stepFrame(1), [stepFrame]);

  // The frame on screen as the comment's time (getCurrentTime: paused, the frame the picture shows), to
  // the middle of the frame when its rate is known: the same frame a step goes from.
  const anchorNow = useCallback(() => {
    pushAnchor?.({ type: "video-timestamp", data: { time: frameMomentTime(getCurrentTime(), frameRate) } });
  }, [frameRate, getCurrentTime, pushAnchor]);
  const focusVideo = useCallback(() => rootRef.current?.focus({ preventScroll: true }), []);
  // T and the time menu's first item: the time now on the comment, and the caret in its composer.
  const anchorAndWrite = useCallback(() => {
    anchorNow();
    const scope = rootRef.current?.closest("[data-anchor-scope]") ?? rootRef.current?.ownerDocument;
    window.setTimeout(() => scope?.querySelector<HTMLElement>(COMPOSER_FIELD)?.focus({ preventScroll: true }), 0);
  }, [anchorNow]);
  const bridge = useMemo(() => ({ anchorNow, focusVideo }), [anchorNow, focusVideo]);
  useEffect(() => {
    if (!commentsOn || !registerVideo) return undefined;
    registerVideo(bridge);
    return () => registerVideo(null);
  }, [bridge, commentsOn, registerVideo]);

  const onKeyDown = useVideoShortcuts(playback, {
    onAnchorTime: commentsOn ? anchorAndWrite : undefined,
    onToggleFullscreen: toggleFullscreen,
  });

  // A jump to a comment's time (its chip, its marker, a link to the moment) pauses on that frame.
  // Coalesced onto the latest target, then written through the same queue as the scrubber and the steps:
  // rapid currentTime writes thrash Chromium media (Aw Snap / error code 11).
  const settledSeek = settled.seek;
  const seekCoalescer = useMemo(
    () => createVideoSeekCoalescer(() => (element ? seekTarget(element, settledSeek) : null)),
    [element, settledSeek],
  );
  const jumpTo = useCallback((time: number) => { seekCoalescer.seek(time); }, [seekCoalescer]);
  useEffect(() => {
    if (!element) return undefined;
    const coalescer = seekCoalescer;
    registerVideoTimestampJumpHandler((time) => coalescer.seek(time));
    if (attachmentId) {
      const pendingTime = consumePendingVideoSeek(attachmentId);
      if (pendingTime !== null) coalescer.seek(pendingTime);
    }
    return () => {
      registerVideoTimestampJumpHandler(null);
      coalescer.cancel();
      try { element.pause(); } catch { /* ignore */ }
    };
  }, [attachmentId, element, seekCoalescer]);

  // The comments with a time, as markers on the scrubber (the panel loads its own list).
  const { comments, pendingComments } = useAttachmentComments(commentsEnabled ? attachmentId : null);
  const markers = useMemo<VideoScrubberMarker[]>(() => [...(comments ?? []), ...pendingComments].flatMap((comment) => {
    const time = comment.anchor?.type === "video-timestamp" ? Number(comment.anchor.data.time) : Number.NaN;
    return Number.isFinite(time) ? [{ id: comment.id, time }] : [];
  }), [comments, pendingComments]);
  const momentLink = useMemo(
    () => (messageLink && attachmentId ? (time: number) => videoMomentLink(messageLink, attachmentId, frameMomentTime(time, frameRate)) : undefined),
    [attachmentId, frameRate, messageLink],
  );

  return (
    <div
      ref={setRoot}
      tabIndex={-1}
      role="region"
      aria-label={formatMessage({ id: "message.messageItem.videoPreviewTitle" }, { filename })}
      data-message-affordance="video-player"
      onKeyDown={onKeyDown}
      className="flex h-full w-full flex-col bg-black outline-none"
    >
      <video
        ref={videoRef}
        title={formatMessage({ id: "message.messageItem.videoPreviewTitle" }, { filename })}
        src={url}
        playsInline
        preload="metadata"
        onClick={playback.togglePlaying}
        className="min-h-0 w-full flex-1 bg-black object-contain"
      />
      <VideoControls aria-label={formatMessage({ id: "message.video.controls" })}>
        <VideoScrubber playback={playback} seek={settled.seek} markers={commentsOn ? markers : undefined} onMarker={jumpTo} />
        <VideoControlsRow>
          <VideoControlsButton
            aria-label={formatMessage({ id: playback.playing ? "message.video.pause" : "message.video.play" })}
            data-message-affordance="video-play"
            onClick={playback.togglePlaying}
          >
            {playback.playing ? <Pause /> : <Play />}
          </VideoControlsButton>
          <VideoControlsButton aria-label={formatMessage({ id: "message.video.previousFrame" })} data-message-affordance="video-previous-frame" onClick={previousFrame}>
            <StepBack />
          </VideoControlsButton>
          <VideoControlsButton aria-label={formatMessage({ id: "message.video.nextFrame" })} data-message-affordance="video-next-frame" onClick={nextFrame}>
            <StepForward />
          </VideoControlsButton>
          <VideoTimeMenu playback={playback} onAnchorTime={commentsOn ? anchorAndWrite : undefined} momentLink={momentLink} frameRate={frameRate} />
          <VideoControlsSpacer />
          <VideoSpeedMenu rate={playback.playbackRate} onRateChange={playback.setPlaybackRate} />
          <VideoControlsButton
            aria-label={formatMessage({ id: playback.muted ? "message.video.unmute" : "message.video.mute" })}
            aria-pressed={playback.muted}
            onClick={playback.toggleMuted}
            className="@max-[40rem]/video-controls:hidden"
          >
            {playback.muted ? <VolumeX /> : <Volume2 />}
          </VideoControlsButton>
          {playback.canPictureInPicture ? (
            <VideoControlsButton
              aria-label={formatMessage({ id: "message.video.pictureInPicture" })}
              aria-pressed={playback.pictureInPicture}
              data-message-affordance="video-picture-in-picture"
              onClick={playback.togglePictureInPicture}
              className="@max-[40rem]/video-controls:hidden"
            >
              <PictureInPicture2 />
            </VideoControlsButton>
          ) : null}
          <VideoControlsButton
            aria-label={formatMessage({ id: fullscreen ? "message.video.exitFullScreen" : "message.video.fullScreen" })}
            data-message-affordance="video-full-screen"
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize /> : <Maximize />}
          </VideoControlsButton>
        </VideoControlsRow>
      </VideoControls>
    </div>
  );
}
