// Which request surfaces decode user images in the native vips process
// rather than in-process sharp (#raft-architecture:#75, design §3.6):
// SLOCK_IMAGE_DECODE_NATIVE_SURFACES, a comma list, read once, on first use
// (after the server has loaded its environment); a restart applies a change.
// To roll a surface back, drop it from the list and restart. Empty by default: every listed surface keeps its sharp
// path. Known names: `app_icon` (App logo and monochrome icon,
// integrationIconImage.ts) and `mcp_icon` (the MCP server icon pre-check,
// managedMcpServerIcon.ts). Attachments always decode natively.
import type { NativeIconSurface } from "./nativeThumbnail";

const KNOWN_SURFACES: ReadonlySet<string> = new Set<NativeIconSurface>(["app_icon", "mcp_icon"]);

/** The surfaces a SLOCK_IMAGE_DECODE_NATIVE_SURFACES value names; unknown names are ignored (and logged). */
export function nativeImageDecodeSurfacesFromEnv(raw = process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES): ReadonlySet<NativeIconSurface> {
  const surfaces = new Set<NativeIconSurface>();
  for (const entry of (raw ?? "").split(",")) {
    const name = entry.trim();
    if (!name) continue;
    if (KNOWN_SURFACES.has(name)) surfaces.add(name as NativeIconSurface);
    else console.warn("[image-decode] SLOCK_IMAGE_DECODE_NATIVE_SURFACES names an unknown surface; ignored", { surface: name.slice(0, 64) });
  }
  return surfaces;
}

// Read on first use, not at import: in development dotenv loads .env after
// this module may have been imported (as nativeThumbnail.ts' runtime() does).
let surfaces: ReadonlySet<NativeIconSurface> | null = null;

/** Whether `surface` decodes in the native process. */
export function decodesNatively(surface: NativeIconSurface): boolean {
  surfaces ??= nativeImageDecodeSurfacesFromEnv();
  return surfaces.has(surface);
}

/** Test seam: the surfaces that decode natively; null restores the environment's (read on next use). */
export function setNativeImageDecodeSurfacesForTests(next: readonly NativeIconSurface[] | null): void {
  surfaces = next ? new Set(next) : null;
}
