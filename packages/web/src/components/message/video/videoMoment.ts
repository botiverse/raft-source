// A moment in a video: the time a comment is about, and the link that opens the video there.
// Times are seconds with three decimals (raft-design patterns/video.md: to the millisecond), the
// form the server stores on a `video-timestamp` anchor (attachmentCommentService).

/** The query keys a message link carries to open its video at a moment: `?msg=…&video=<attachment>&t=42.567`. */
export const VIDEO_MOMENT_PARAM = "video";
export const VIDEO_MOMENT_TIME_PARAM = "t";

function toMilliseconds(seconds: number): number {
  return Math.round(Math.max(0, seconds) * 1000) / 1000;
}

/** `messageLink` (a message permalink, which already has a query) opened on `attachmentId` at `time`. */
export function videoMomentLink(messageLink: string, attachmentId: string, time: number): string {
  const url = new URL(messageLink);
  url.searchParams.set(VIDEO_MOMENT_PARAM, attachmentId);
  url.searchParams.set(VIDEO_MOMENT_TIME_PARAM, toMilliseconds(time).toFixed(3));
  return url.toString();
}

/** The moment a link asks for, or null: the attachment it names and the time, in seconds. */
export function readVideoMoment(params: URLSearchParams): { attachmentId: string; time: number } | null {
  const attachmentId = params.get(VIDEO_MOMENT_PARAM);
  const time = Number(params.get(VIDEO_MOMENT_TIME_PARAM));
  if (!attachmentId || !params.has(VIDEO_MOMENT_TIME_PARAM) || !Number.isFinite(time) || time < 0) return null;
  return { attachmentId, time };
}
