/**
 * Fetches the icon an MCP server suggested for itself (`server_info.suggested.iconUrl`), when an
 * App manager chooses to use it as the App's logo (list-02). Only on that request, never on a
 * probe or sign-in, and only through the managed-MCP SSRF-safe fetch: https only, public addresses
 * only (checked at DNS resolution too), no redirects, a deadline and a response size cap. Only a
 * raster image (PNG, JPEG, GIF, WebP by content type AND magic bytes) or an SVG (by content type
 * AND its bytes, #proj-apps:#152) is returned; the caller re-encodes it (storeIntegrationLogo, an
 * SVG rasterised), so the stored logo is never the server's bytes. Its pre-check renders, like the
 * logo store's, run within the image render deadline (withImageRenderDeadline, #proj-apps:#164) and
 * outside any transaction. With `mcp_icon` in SLOCK_IMAGE_DECODE_NATIVE_SURFACES (#raft-architecture:#75
 * step 2) the pre-check is the native vips process's square_webp recipe instead, SIGKILLed at the
 * same deadline, so a third-party SVG cannot hold a decode slot past it.
 */
import sharp from "sharp";
import { SVG_RASTER_OPTIONS, sniffUploadedImageKind } from "../lib/svgRaster";
import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import {
  IMAGE_RENDER_DEADLINE_SECONDS,
  ImageRenderDeadlineError,
  refuseImageRenderInsideTransaction,
  withImageRenderDeadline,
} from "../lib/imageDecodeLimit";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import type { ImageDecodeKey } from "./attachmentImageDecode/decodeScheduler";
import { AttachmentImageDecodeFailed, AttachmentImageDecodeUnavailable, renderNativeSquareWebp } from "./attachmentImageDecode/nativeThumbnail";
import { decodesNatively } from "./attachmentImageDecode/nativeSurfaces";
import { createSafeFetch, ManagedMcpGatewayError } from "./managedMcpGateway";
import { readBoundedAvatarResponse } from "./avatarService";
import { MCP_SUGGESTED_ICON_MIME_TYPES, suggestedIconUrl } from "./managedMcpServerSuggestion";
import { ManagedMcpServiceError } from "./managedMcpService";

const ICON_FETCH_TIMEOUT_MS = 10_000;
const ICON_MAX_SIDE_PX = 4_096;
/** The most pixels a raster icon may decode to: the side cap squared, enforced by libvips at decode too. */
const ICON_MAX_PIXELS = ICON_MAX_SIDE_PX * ICON_MAX_SIDE_PX;

type FetchLike = typeof globalThis.fetch;

function unusable(message = "This MCP server's icon is not a usable image"): never {
  throw new ManagedMcpServiceError(message, "managed_mcp_server_icon_unavailable");
}

/** PNG, JPEG, GIF or WebP by its first bytes. */
export function isRasterImage(bytes: Buffer): boolean {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a")) return true;
  return bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
}

/** No decode slot in time (ImageDecodeBusyError) is ours, not the icon's: rethrown (503 "try again"). */
function rethrowBusy(error: unknown): void {
  if (error instanceof ImageDecodeBusyError) throw error;
}

/** A pre-check render: whether it drew, or ran past the render deadline. */
async function rendered(render: () => Promise<unknown>): Promise<"drawn" | "failed" | "too_slow"> {
  return withImageRenderDeadline(render).then(
    () => "drawn" as const,
    (error: unknown) => {
      rethrowBusy(error);
      return error instanceof ImageRenderDeadlineError ? "too_slow" as const : "failed" as const;
    },
  );
}

function checkRendered(outcome: "drawn" | "failed" | "too_slow"): void {
  if (outcome === "too_slow") unusable("This MCP server's icon took too long to render");
  if (outcome === "failed") unusable();
}

/**
 * The pre-check in the native decoder (the `mcp_icon` surface): the same 64 px cover render, of a
 * raster (its side within ICON_MAX_SIDE_PX) or an SVG, killed at the deadline. A decoder with no
 * room (ours, not the icon's) answers 503 "try again".
 */
async function decodableNatively(bytes: Buffer, decodeKey: ImageDecodeKey | undefined): Promise<Buffer> {
  if (!isRasterImage(bytes) && sniffUploadedImageKind(bytes) !== "svg") unusable();
  try {
    await renderNativeSquareWebp(
      bytes,
      { size: 64, quality: 80, rasterFormats: ["png", "jpeg", "gif", "webp"], maxSide: ICON_MAX_SIDE_PX },
      { surface: "mcp_icon", key: decodeKey },
    );
  } catch (error) {
    if (error instanceof AttachmentImageDecodeUnavailable) throw new ImageDecodeBusyError({ cause: error });
    if (!(error instanceof AttachmentImageDecodeFailed)) throw error;
    if (error.reason === "timeout") unusable("This MCP server's icon took too long to render");
    if (error.reason === "over_limit") unusable("This MCP server's icon is too large");
    unusable();
  }
  return bytes;
}

/**
 * Raster bytes the image decoder reads whole, so the logo store will not refuse them: the header
 * (format, a bounded canvas) first, then a full decode at icon size (a truncated body passes the
 * header but not this). Each render within the image render deadline.
 */
async function decodable(bytes: Buffer, decodeKey?: ImageDecodeKey): Promise<Buffer> {
  refuseImageRenderInsideTransaction();
  if (decodesNatively("mcp_icon")) return decodableNatively(bytes, decodeKey);
  const timeout = { seconds: IMAGE_RENDER_DEADLINE_SECONDS };
  if (!isRasterImage(bytes)) {
    // An SVG: drawn as the logo store will draw it, so one it would refuse is refused here.
    if (sniffUploadedImageKind(bytes) !== "svg") unusable();
    checkRendered(await rendered(() => sharp(bytes, SVG_RASTER_OPTIONS).timeout(timeout).resize(64, 64, { fit: "cover" }).webp().toBuffer()));
    return bytes;
  }
  const metadata = await withImageRenderDeadline(() => sharp(bytes).metadata()).catch((error: unknown) => {
    rethrowBusy(error);
    return null;
  });
  if (!metadata?.width || !metadata.height || !["png", "jpeg", "gif", "webp"].includes(metadata.format ?? "")) unusable();
  // A small file can declare a huge canvas; an icon never needs one.
  if (metadata.width > ICON_MAX_SIDE_PX || metadata.height > ICON_MAX_SIDE_PX) unusable("This MCP server's icon is too large");
  checkRendered(await rendered(() => sharp(bytes, { failOn: "error", limitInputPixels: ICON_MAX_PIXELS }).timeout(timeout)
    .resize(64, 64, { fit: "cover" }).webp().toBuffer()));
  return bytes;
}

/**
 * The icon's bytes. `iconUrl` is re-checked here (it was sanitized when stored), so nothing but an
 * https URL or a small raster `data:` image is ever fetched or decoded. `fetch` is a test seam;
 * `decodeKey` is the acting user (imageDecodeKey), for the native decoder's fair queue.
 */
export async function fetchMcpServerIcon(
  iconUrl: string,
  deps: { fetch?: FetchLike; timeoutMs?: number; decodeKey?: ImageDecodeKey } = {},
): Promise<Buffer> {
  if (suggestedIconUrl([{ src: iconUrl }]) !== iconUrl) unusable();
  if (iconUrl.startsWith("data:")) {
    const bytes = Buffer.from(iconUrl.slice(iconUrl.indexOf(",") + 1), "base64");
    return decodable(bytes, deps.decodeKey);
  }
  const timeoutMs = deps.timeoutMs ?? ICON_FETCH_TIMEOUT_MS;
  const safeFetch = deps.fetch ? null : createSafeFetch({ timeoutMs, reportPolicyRefusal: true });
  const fetchFn = (deps.fetch ?? safeFetch!.fetch) as FetchLike;
  const controller = new AbortController();
  const timer = setClockTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchFn(iconUrl, {
        headers: { Accept: "image/png,image/jpeg,image/webp,image/gif,image/svg+xml" },
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof ManagedMcpGatewayError) throw error;
      throw new ManagedMcpGatewayError(
        controller.signal.aborted ? "The MCP server's icon did not load in time" : "The MCP server's icon could not be loaded",
        "managed_mcp_unreachable",
        { cause: error },
      );
    }
    // A body left unread would hold the connection open, and `close()` below would wait for it.
    const discard = () => response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      await discard();
      unusable(`The MCP server's icon could not be loaded (HTTP ${response.status})`);
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!MCP_SUGGESTED_ICON_MIME_TYPES.has(contentType)) {
      await discard();
      unusable();
    }
    let bytes: Buffer;
    try {
      bytes = await readBoundedAvatarResponse(response);
    } catch {
      unusable("The MCP server's icon is too large or did not finish loading");
    }
    return await decodable(bytes, deps.decodeKey);
  } finally {
    clearClockTimeout(timer);
    // Ends anything still in flight, so closing the dispatcher never waits on the remote server.
    controller.abort();
    await safeFetch?.close().catch(() => undefined);
  }
}
