import { useCallback, useEffect, useRef } from "react";
import type { KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, Download, Expand, Pause, Play, RefreshCw } from "lucide-react";
import {
  MessageVideoPreview,
  MessageVideoPreviewAction,
  MessageVideoPreviewFailureAction,
  MessageVideoPreviewFailureContent,
  MessageVideoPreviewFailureIcon,
  MessageVideoPreviewFailureTitle,
  MessageVideoPreviewFallback,
  MessageVideoPreviewMedia,
  Spinner,
} from "@botiverse/raft-ui";
import {
  getVideoShortcut,
  Timecode,
  TimecodeCurrent,
  TimecodeDuration,
  useVideoPlayback,
  useVideoTime,
  VideoControls,
  VideoControlsButton,
  VideoControlsRow,
  VideoControlsSpacer,
} from "@botiverse/raft-ui/wip";
import type { VideoPlayback } from "@botiverse/raft-ui/wip";
import Tooltip from "../../ui/Tooltip";
import { useRefreshingMediaUrl } from "../../../hooks/useRefreshingMediaUrl";
import type { Message } from "../../../store/messageStore";
import { DownloadProgressMark } from "../DownloadProgressMark";
import { useAttachmentDownload } from "../downloadAttachment";
import { setPendingVideoSeek } from "../attachmentCommentAnchors";
import { VideoScrubber } from "./VideoScrubber";
import { VideoSpeedMenu } from "./VideoSpeedMenu";
import { useKeepPlaybackRate, useSettledSeek } from "./videoSeek";
import { handOffInlineVideo } from "./videoHandoff";
import { readVideoMoment, VIDEO_MOMENT_PARAM, VIDEO_MOMENT_TIME_PARAM } from "./videoMoment";

type Attachment = NonNullable<Message["attachments"]>[number];

/** The time on the message's bar, to the second (it alone re-renders every frame). */
function InlineVideoTime({ playback }: { playback: Pick<VideoPlayback, "element" | "duration"> }) {
  const time = useVideoTime(playback);
  return (
    <Timecode precision="seconds" className="px-1">
      <TimecodeCurrent value={time} />
      {Number.isFinite(playback.duration) ? <TimecodeDuration value={playback.duration} /> : null}
    </Timecode>
  );
}

/**
 * A video in a message: the picture with Raft's compact bar over its bottom (raft-design
 * patterns/video.md): play, the progress, the time, speed, and the button that opens the preview,
 * where frame steps and comments are. Download stays in the corner. A link to a moment in this
 * video (`?video=<id>&t=<seconds>`, "Copy link to this moment") opens the preview at that frame.
 */
export function InlineVideoAttachmentCard({
  attachment,
  isOptimistic,
  onOpenPreview,
  onDownload,
}: {
  attachment: Attachment;
  isOptimistic: boolean;
  onOpenPreview: (attachment: Attachment) => void | Promise<void>;
  onDownload: (attachment: Attachment) => void | Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { ref: videoRef, ...playback } = useVideoPlayback();
  const { element, pause } = playback;
  const media = useRefreshingMediaUrl({
    attachmentId: attachment.id,
    localPreviewUrl: attachment.localPreviewUrl,
    disabled: isOptimistic,
    mediaKind: "video",
  });
  const { url: inlineUrl, loading: loadingUrl, failure, load: loadInlineVideoUrl, abort: abortInlineVideoUrl } = media;

  const handleOpenPreview = useCallback(() => {
    if (!isOptimistic) void onOpenPreview(attachment);
  }, [onOpenPreview, attachment, isOptimistic]);
  // The expand buttons: the preview goes on from this video's time and this one pauses (#triage:#858).
  const handleExpand = useCallback(() => {
    if (isOptimistic) return;
    if (element) handOffInlineVideo(attachment.id, element);
    void onOpenPreview(attachment);
  }, [attachment, element, isOptimistic, onOpenPreview]);
  const { downloading, progress: downloadProgress, cancel: cancelDownload } = useAttachmentDownload(attachment.id);
  // A press while it runs cancels it (Raft Desktop, #triage:#786).
  const handleDownload = useCallback(() => {
    if (downloading && cancelDownload) cancelDownload();
    else void onDownload(attachment);
  }, [onDownload, attachment, downloading, cancelDownload]);
  const videoDownloadLabel = downloading && cancelDownload
    ? formatMessage({ id: "message.attachment.cancelDownload" }, { filename: attachment.filename })
    : formatMessage({ id: "message.messageItem.downloadFile" }, { filename: attachment.filename });
  useKeepPlaybackRate(element);
  const { seek } = useSettledSeek(element);
  // The bar's keys while focus is in the card: play, speed, mute. Frame steps are the preview's.
  const { togglePlaying, stepPlaybackRate, toggleMuted } = playback;
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const shortcut = getVideoShortcut(event);
    const action = shortcut === "toggle-playing" ? togglePlaying
      : shortcut === "slower" ? () => stepPlaybackRate(-1)
      : shortcut === "faster" ? () => stepPlaybackRate(1)
      : shortcut === "toggle-muted" ? toggleMuted
      : null;
    if (!action) return;
    event.preventDefault();
    action();
  }, [stepPlaybackRate, toggleMuted, togglePlaying]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || isOptimistic) return;
    if (typeof window === "undefined" || !("IntersectionObserver" in window)) {
      loadInlineVideoUrl();
      return abortInlineVideoUrl;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          loadInlineVideoUrl();
        } else {
          pause();
        }
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      abortInlineVideoUrl();
    };
  }, [attachment.id, isOptimistic, loadInlineVideoUrl, abortInlineVideoUrl, pause]);

  // A link to a moment in this video: open the preview there, once, and drop the moment from the URL.
  const [searchParams, setSearchParams] = useSearchParams();
  const moment = readVideoMoment(searchParams);
  const momentHere = !isOptimistic && moment?.attachmentId === attachment.id ? moment.time : null;
  useEffect(() => {
    if (momentHere === null) return;
    setPendingVideoSeek(attachment.id, momentHere);
    handleOpenPreview();
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete(VIDEO_MOMENT_PARAM);
      next.delete(VIDEO_MOMENT_TIME_PARAM);
      return next;
    }, { replace: true });
  }, [attachment.id, handleOpenPreview, momentHere, setSearchParams]);

  const downloadAction = (
    <MessageVideoPreviewFailureAction
      onClick={handleDownload}
      aria-label={formatMessage({ id: "message.messageItem.downloadFile" }, { filename: attachment.filename })}
    >
      <Download size={13} />
      {formatMessage({ id: "message.messageItem.downloadToView" })}
    </MessageVideoPreviewFailureAction>
  );
  const ready = Boolean(inlineUrl) && !failure;
  const openLabel = formatMessage({ id: "message.messageItem.openInPreview" }, { filename: attachment.filename });

  return (
    <Tooltip content={attachment.filename}>
    <MessageVideoPreview
      ref={containerRef}
      data-message-affordance="inline-video-preview"
      data-attachment-id={attachment.id}
      onKeyDown={ready ? handleKeyDown : undefined}
    >
      {ready ? (
        <MessageVideoPreviewMedia
          render={<video
            ref={videoRef}
            title={formatMessage({ id: "message.messageItem.videoAttachmentTitle" }, { filename: attachment.filename })}
            src={inlineUrl ?? undefined}
            playsInline
            preload="metadata"
            onClick={playback.togglePlaying}
            {...media.mediaEvents}
          />}
        />
      ) : (
        <MessageVideoPreviewFallback>
          {isOptimistic || loadingUrl ? (
            <Spinner size="md" variant="inverse" aria-label={formatMessage({ id: "common.loadingLabel" })} />
          ) : failure === "unsupported" ? (
            <MessageVideoPreviewFailureContent>
              <MessageVideoPreviewFailureIcon>
                <AlertTriangle size={24} />
              </MessageVideoPreviewFailureIcon>
              <MessageVideoPreviewFailureTitle>{formatMessage({ id: "message.messageItem.codecWarning" })}</MessageVideoPreviewFailureTitle>
              {downloadAction}
            </MessageVideoPreviewFailureContent>
          ) : failure === "unavailable" ? (
            <MessageVideoPreviewFailureContent>
              <MessageVideoPreviewFailureIcon>
                <AlertTriangle size={24} />
              </MessageVideoPreviewFailureIcon>
              <MessageVideoPreviewFailureTitle>{formatMessage({ id: "message.messageItem.videoLoadFailed" })}</MessageVideoPreviewFailureTitle>
              <div className="flex items-center gap-3">
                <MessageVideoPreviewFailureAction
                  onClick={media.retry}
                  aria-label={formatMessage({ id: "message.messageItem.retryVideoPreview" }, { filename: attachment.filename })}
                >
                  <RefreshCw size={13} />
                  {formatMessage({ id: "message.messageItem.videoRetry" })}
                </MessageVideoPreviewFailureAction>
                {downloadAction}
              </div>
            </MessageVideoPreviewFailureContent>
          ) : (
            <Play size={32} />
          )}
        </MessageVideoPreviewFallback>
      )}
      {ready ? (
        <VideoControls placement="overlay" aria-label={formatMessage({ id: "message.video.controls" })}>
          <VideoScrubber playback={playback} seek={seek} />
          <VideoControlsRow>
            <VideoControlsButton
              aria-label={formatMessage({ id: playback.playing ? "message.video.pause" : "message.video.play" })}
              data-message-affordance="inline-video-play"
              onClick={playback.togglePlaying}
            >
              {playback.playing ? <Pause /> : <Play />}
            </VideoControlsButton>
            <InlineVideoTime playback={playback} />
            <VideoControlsSpacer />
            <VideoSpeedMenu rate={playback.playbackRate} onRateChange={playback.setPlaybackRate} />
            <Tooltip content={openLabel}>
              <VideoControlsButton aria-label={openLabel} data-message-affordance="inline-video-expand" onClick={handleExpand}>
                <Expand />
              </VideoControlsButton>
            </Tooltip>
          </VideoControlsRow>
        </VideoControls>
      ) : null}
      {!isOptimistic && (
        <>
        {/* Our own download: Raft's bar has none, and Raft Desktop never offered the native one (#triage:#616).
            Until the video loads there is no bar, so the preview opens from the corner beside it (raft-ui pins the
            action top-right: the download shifts one button, 2rem, plus a 0.25rem gap). */}
        <Tooltip content={videoDownloadLabel}>
        <MessageVideoPreviewAction
          onClick={handleDownload}
          aria-label={videoDownloadLabel}
          data-message-affordance="inline-video-download"
          className={ready ? undefined : "right-[calc(var(--control-embedded-inset)-1px+2.25rem)]"}
          aria-busy={downloading ? "true" : undefined}
        >
          {downloading ? <DownloadProgressMark progress={downloadProgress} size={12} label={formatMessage({ id: "message.attachment.downloading" })} /> : <Download size={12} />}
        </MessageVideoPreviewAction>
        </Tooltip>
        {ready ? null : (
          <Tooltip content={openLabel}>
          <MessageVideoPreviewAction onClick={handleExpand} aria-label={openLabel} data-message-affordance="inline-video-expand">
            <Expand size={12} />
          </MessageVideoPreviewAction>
          </Tooltip>
        )}
        </>
      )}
    </MessageVideoPreview>
    </Tooltip>
  );
}
