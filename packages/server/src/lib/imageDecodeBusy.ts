// The image decoder had no room for an upload's image right now (its queue
// was full, or the process could not start): not the image's fault, so not a
// 400 refusal, but a 503 the client can retry (#raft-architecture:#75, Tenny:
// 503 "try again" for a full queue). Answered by routes/errorResponse.ts
// (sendJsonServerError and the global handler), whatever route it reaches.

export const IMAGE_DECODE_BUSY_CODE = "IMAGE_DECODE_BUSY";
export const IMAGE_DECODE_BUSY_MESSAGE = "Images can't be processed right now. Try again in a moment.";
/** Seconds the 503 asks the client to wait (Retry-After). */
export const IMAGE_DECODE_BUSY_RETRY_AFTER_SECONDS = 5;

export class ImageDecodeBusyError extends Error {
  readonly status = 503;
  readonly code = IMAGE_DECODE_BUSY_CODE;
  constructor(options?: { cause?: unknown }) {
    super(IMAGE_DECODE_BUSY_MESSAGE, options);
    this.name = "ImageDecodeBusyError";
  }
}
