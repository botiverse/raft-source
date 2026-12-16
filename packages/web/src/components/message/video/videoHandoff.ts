import { useEffect, useRef } from "react";

/**
 * A video handed from a message's inline player to the large preview, and back (#triage:#858).
 * Opening the preview from the inline bar pauses the inline video and gives the preview its time and
 * whether it was playing, so the preview goes on from there and the two never play at once. When the
 * preview closes, the inline video is put at the preview's time, paused.
 */
export type VideoHandoff = {
  /** The inline video's time, in seconds. */
  time: number;
  /** Whether the inline video was playing: the preview plays on. */
  playing: boolean;
  /** Called with the preview's time as it closes: the inline video waits there, paused. */
  onReturn: (time: number) => void;
};

let pending: { fileId: string; video: HTMLVideoElement; handoff: VideoHandoff } | null = null;

/**
 * The inline player's side: pause `video` and hand its time to the next lightbox preview of `fileId`.
 * A second press while the preview is still loading keeps "was playing" from the first.
 */
export function handOffInlineVideo(fileId: string, video: HTMLVideoElement): void {
  const again = pending?.fileId === fileId && pending.video === video;
  const playing = (!video.paused && !video.ended) || (again && pending?.handoff.playing === true);
  try { video.pause(); } catch { /* ignore */ }
  pending = {
    fileId,
    video,
    handoff: {
      time: video.currentTime,
      playing,
      onReturn: (time) => {
        if (!video.isConnected || !Number.isFinite(time)) return;
        try {
          video.pause();
          video.currentTime = time;
        } catch { /* ignore */ }
      },
    },
  };
}

/** The preview's side: the handoff for `fileId`, once. */
export function takeVideoHandoff(fileId: string | null | undefined): VideoHandoff | null {
  if (!fileId || pending?.fileId !== fileId) return null;
  const { handoff } = pending;
  pending = null;
  return handoff;
}

/** The preview of `fileId` did not open (openMediaPreview failed or is off): no later preview takes its handoff. */
export function dropVideoHandoff(fileId: string): void {
  if (pending?.fileId === fileId) pending = null;
}

/**
 * The preview's player takes the handoff for `fileId` once its video is there: it goes to the inline
 * video's time (through the player's seek queue) and plays on if that was playing. As the player goes,
 * the inline video gets the player's time back. Kept in a ref, so a re-run effect (Strict Mode) finds it.
 */
export function usePreviewVideoHandoff(
  fileId: string | null | undefined,
  element: HTMLVideoElement | null,
  seek: (seconds: number) => void,
): void {
  const handoffRef = useRef<VideoHandoff | null>(null);
  useEffect(() => {
    if (!element) return undefined;
    handoffRef.current ??= takeVideoHandoff(fileId);
    const handoff = handoffRef.current;
    if (!handoff) return undefined;
    let applied = false;
    const apply = () => {
      applied = true;
      if (handoff.time > 0) seek(handoff.time);
      if (handoff.playing) element.play()?.catch(() => { /* blocked autoplay: stays paused at the time */ });
    };
    // Before its metadata, WebKit can drop a currentTime write: go there once the video knows its length.
    const waiting = element.readyState < HTMLMediaElement.HAVE_METADATA;
    if (waiting) element.addEventListener("loadedmetadata", apply, { once: true });
    else apply();
    return () => {
      if (waiting) element.removeEventListener("loadedmetadata", apply);
      // Closed before it got there: the inline video keeps its own time.
      handoff.onReturn(applied ? element.currentTime : handoff.time);
    };
  }, [element, fileId, seek]);
}

/** Tests only. */
export function resetVideoHandoff(): void {
  pending = null;
}
