import type { Request, RequestHandler, Response } from "express";
import compression from "compression";

/**
 * Response compression (gzip and brotli, whichever the client prefers) for
 * the API's JSON and text answers. CloudFront compresses on the edge today;
 * an ingress without CloudFront in the path (Global Accelerator to the ALB)
 * gets the same from here. Behind CloudFront it is harmless: CloudFront
 * passes an already-encoded response through.
 *
 * The package compresses only compressible types (JSON, text, HTML, SVG, ...;
 * never images, zips or octet-streams), at or above `threshold`, not when the
 * response already has a Content-Encoding or says `Cache-Control: no-transform`,
 * and never a HEAD. On top of that it leaves alone:
 * - an event stream: compression buffers until it has enough bytes, which
 *   would hold events back (the wake-hint stream also says no-transform);
 * - a request that came through CloudFront (it carries CloudFront's own
 *   `X-Amz-Cf-Id`): CloudFront compresses it at the edge as before, so the
 *   CloudFront path costs this server nothing new (Tenny, #wg-rbac:#128). Not a
 *   trust decision: a forged header only gets its sender an uncompressed answer;
 * - a file delivery (any Content-Disposition: attachments, Artifact and App
 *   files, exports): it is the stored bytes, sometimes a byte range
 *   (Content-Range would then describe bytes that are no longer sent) and
 *   sized by its Content-Length.
 */
export const RESPONSE_COMPRESSION_THRESHOLD_BYTES = 1024;

export function shouldCompressResponse(req: Request, res: Response): boolean {
  if (req.headers["x-amz-cf-id"] !== undefined) return false;
  const contentType = String(res.getHeader("Content-Type") ?? "");
  if (/^\s*text\/event-stream\b/i.test(contentType)) return false;
  if (res.hasHeader("Content-Disposition")) return false;
  return compression.filter(req, res);
}

export const responseCompression: RequestHandler = compression({
  threshold: RESPONSE_COMPRESSION_THRESHOLD_BYTES,
  filter: shouldCompressResponse,
});
