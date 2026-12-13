/**
 * Fetches the icon an MCP server suggested for itself (`server_info.suggested.iconUrl`), when an
 * App manager chooses to use it as the App's logo (list-02). Only on that request, never on a
 * probe or sign-in, and only through the managed-MCP SSRF-safe fetch: https only, public addresses
 * only (checked at DNS resolution too), no redirects, a deadline and a response size cap. Only a
 * raster image (PNG, JPEG, GIF, WebP by content type AND magic bytes) or an SVG (by content type
 * AND its bytes, #proj-apps:#152) is returned; the caller re-encodes it (storeIntegrationLogo, an
 * SVG rasterised), so the stored logo is never the server's bytes.
 */
import sharp from "sharp";
import { SVG_RASTER_OPTIONS, sniffUploadedImageKind } from "../lib/svgRaster";
import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import { withImageDecodeSlot } from "../lib/imageDecodeLimit";
import { createSafeFetch, ManagedMcpGatewayError } from "./managedMcpGateway";
import { readBoundedAvatarResponse } from "./avatarService";
import { MCP_SUGGESTED_ICON_MIME_TYPES, suggestedIconUrl } from "./managedMcpServerSuggestion";
import { ManagedMcpServiceError } from "./managedMcpService";

const ICON_FETCH_TIMEOUT_MS = 10_000;
const ICON_MAX_SIDE_PX = 4_096;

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

/**
 * Raster bytes the image decoder reads whole, so the logo store will not refuse them: the header
 * (format, a bounded canvas) first, then a full decode at icon size (a truncated body passes the
 * header but not this).
 */
async function decodable(bytes: Buffer): Promise<Buffer> {
  if (!isRasterImage(bytes)) {
    // An SVG: drawn as the logo store will draw it, so one it would refuse is refused here.
    if (sniffUploadedImageKind(bytes) !== "svg") unusable();
    const drawn = await withImageDecodeSlot(() => sharp(bytes, SVG_RASTER_OPTIONS).resize(64, 64, { fit: "cover" }).webp().toBuffer())
      .then(() => true, () => false);
    if (!drawn) unusable();
    return bytes;
  }
  const metadata = await withImageDecodeSlot(() => sharp(bytes).metadata()).catch(() => null);
  if (!metadata?.width || !metadata.height || !["png", "jpeg", "gif", "webp"].includes(metadata.format ?? "")) unusable();
  // A small file can declare a huge canvas; an icon never needs one.
  if (metadata.width > ICON_MAX_SIDE_PX || metadata.height > ICON_MAX_SIDE_PX) unusable("This MCP server's icon is too large");
  const decoded = await withImageDecodeSlot(() => sharp(bytes, { failOn: "error" }).resize(64, 64, { fit: "cover" }).webp().toBuffer())
    .then(() => true, () => false);
  if (!decoded) unusable();
  return bytes;
}

/**
 * The icon's bytes. `iconUrl` is re-checked here (it was sanitized when stored), so nothing but an
 * https URL or a small raster `data:` image is ever fetched or decoded. `fetch` is a test seam.
 */
export async function fetchMcpServerIcon(iconUrl: string, deps: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<Buffer> {
  if (suggestedIconUrl([{ src: iconUrl }]) !== iconUrl) unusable();
  if (iconUrl.startsWith("data:")) {
    const bytes = Buffer.from(iconUrl.slice(iconUrl.indexOf(",") + 1), "base64");
    return decodable(bytes);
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
    return await decodable(bytes);
  } finally {
    clearClockTimeout(timer);
    // Ends anything still in flight, so closing the dispatcher never waits on the remote server.
    controller.abort();
    await safeFetch?.close().catch(() => undefined);
  }
}
