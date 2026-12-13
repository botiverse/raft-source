import { useEffect, useState } from "react";
import type { AttachmentVideoInfoResponse } from "@botiverse/raft-shared";
import api from "../../../api/client";

// A video's frame rate, for the frame step (raft-ui useVideoPlayback `frameRate`). Browsers don't
// report it, so it comes, in this order, from:
// 1. the file itself: the server reads it from the container's headers (GET
//    /attachments/:id/video-info), so a step is one frame from the moment the video opens, and a
//    120 fps file is 120 whatever the screen;
// 2. the frames as they are shown, where the file doesn't say (or the read failed):
//    requestVideoFrameCallback gives each presented frame's own media time, and two frames in a
//    row are one frame apart. Only once a few have played, and never more than the screen shows;
// 3. raft-ui's 30 fps fallback, which on a 24 or 25 fps file may repeat the same frame.

/** Frame rates files come in. A measured rate this close to one is that one, exactly (29.97 is 30000/1001). */
const STANDARD_FRAME_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 120];
// Frame times are exact to the microsecond, so a measured gap is within 0.01% of the file's; 24 and 23.976 are 0.1% apart.
const SNAP_TOLERANCE = 0.0004;
/** How often the smallest gap must come back before it is trusted, and how many gaps to read at most. */
const MATCHES = 3;
const MAX_GAPS = 120;

/** `measured` frames per second as the file's rate: a standard rate when it is that one, else itself. */
export function snapFrameRate(measured: number): number | null {
  if (!Number.isFinite(measured) || measured <= 0) return null;
  const off = (rate: number) => Math.abs(measured - rate) / rate;
  const nearest = STANDARD_FRAME_RATES.reduce((best, rate) => (off(rate) < off(best) ? rate : best));
  const standard = off(nearest) < SNAP_TOLERANCE ? nearest : null;
  return standard ?? Math.round(measured * 1000) / 1000;
}

/**
 * The frame rate from the gaps between frames shown one after another (seconds of media time), once
 * it is sure: the smallest gap, seen at least MATCHES times (or after MAX_GAPS). A browser busy
 * elsewhere drops frames, so a gap can be two or more frames, never less than one.
 */
export function frameRateFromGaps(gaps: readonly number[]): number | null {
  const usable = gaps.filter((gap) => Number.isFinite(gap) && gap > 0);
  if (usable.length === 0) return null;
  const smallest = Math.min(...usable);
  const matches = usable.filter((gap) => gap - smallest < smallest * 0.01).length;
  if (matches < MATCHES && usable.length < MAX_GAPS) return null;
  return snapFrameRate(1 / smallest);
}

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number; presentedFrames: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * The frame rate of the file `element` plays, once read from its first frames; null before that and
 * where the browser can't tell. Read again when the element loads another source.
 */
export function useVideoFrameRate(element: HTMLVideoElement | null): number | null {
  // The rate read for one source of one element: another element, or a new source, has none yet.
  const [read, setRead] = useState<{ video: HTMLVideoElement; src: string; frameRate: number | null } | null>(null);
  useEffect(() => {
    const video = element as FrameCallbackVideo | null;
    if (!video?.requestVideoFrameCallback) return undefined;
    let handle = 0;
    let gaps: number[] = [];
    let last: { mediaTime: number; presentedFrames: number } | null = null;
    const onFrame = (_now: number, metadata: { mediaTime: number; presentedFrames: number }) => {
      // Faster than normal, a display skips frames between the ones it presents: the gap would be two frames.
      if (last && metadata.presentedFrames === last.presentedFrames + 1 && video.playbackRate <= 1 && !video.seeking) {
        gaps.push(metadata.mediaTime - last.mediaTime);
      }
      last = metadata;
      const frameRate = frameRateFromGaps(gaps);
      if (frameRate !== null) {
        setRead({ video, src: video.currentSrc, frameRate });
        return;
      }
      handle = video.requestVideoFrameCallback!(onFrame);
    };
    const listen = () => {
      if (handle) video.cancelVideoFrameCallback?.(handle);
      gaps = [];
      last = null;
      handle = video.requestVideoFrameCallback!(onFrame);
    };
    // A seek between two frames isn't a gap of one frame.
    const forgetLast = () => {
      last = null;
    };
    listen();
    video.addEventListener("loadstart", listen);
    video.addEventListener("seeking", forgetLast);
    return () => {
      if (handle) video.cancelVideoFrameCallback?.(handle);
      video.removeEventListener("loadstart", listen);
      video.removeEventListener("seeking", forgetLast);
    };
  }, [element]);
  return read && read.video === element && read.src === element?.currentSrc ? read.frameRate : null;
}

// One read per attachment while the page is open: the bytes behind an id never change.
const fileFrameRates = new Map<string, Promise<number | null>>();

/** The frame rate the file `fileId` gives in its headers, snapped to a standard rate; null when it gives none or can't be read. */
export function fetchVideoFileFrameRate(fileId: string): Promise<number | null> {
  let read = fileFrameRates.get(fileId);
  if (!read) {
    read = api.get<AttachmentVideoInfoResponse>(`/attachments/${fileId}/video-info`).then(
      ({ data }) => (typeof data?.frameRate === "number" ? snapFrameRate(data.frameRate) : null),
      () => {
        // Offline or an older server: the next open asks again.
        fileFrameRates.delete(fileId);
        return null;
      },
    );
    fileFrameRates.set(fileId, read);
  }
  return read;
}

/** Forget the read rates (tests). */
export function resetVideoFileFrameRatesForTests(): void {
  fileFrameRates.clear();
}

/** The frame rate the file `fileId` gives in its headers; null until read, and when it gives none. */
export function useVideoFileFrameRate(fileId: string | null | undefined): number | null {
  const [read, setRead] = useState<{ fileId: string; frameRate: number | null } | null>(null);
  useEffect(() => {
    if (!fileId) return undefined;
    let current = true;
    void fetchVideoFileFrameRate(fileId).then((frameRate) => {
      if (current) setRead({ fileId, frameRate });
    });
    return () => {
      current = false;
    };
  }, [fileId]);
  return read && read.fileId === fileId ? read.frameRate : null;
}

/**
 * The frame rate of the video `element` plays, for its frame steps and moments: the file's own
 * (`fileId`'s headers) when it gives one, else the one measured from its frames; null until either
 * is known (the caller's step falls back to 30). The frames aren't measured once the file has said.
 */
export function useVideoPlayerFrameRate(fileId: string | null | undefined, element: HTMLVideoElement | null): number | null {
  const fromFile = useVideoFileFrameRate(fileId);
  const measured = useVideoFrameRate(fromFile === null ? element : null);
  return fromFile ?? measured;
}
