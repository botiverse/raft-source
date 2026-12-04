import type { DesktopWebPreviewBlocked, DesktopWebPreviewMediaKind, DesktopWebPreviewPermissionPrompt, DesktopWebPreviewSitePermissions, DesktopWebPreviewSiteSetting } from "@botiverse/raft-shared";

/** Checked readers for the shell's tab values (no store state); browserTabsStore re-exports them. */

const BLOCKED_REASONS: readonly string[] = ["raft", "raft-sign-in", "scheme", "popup", "storage", "download", "media-system"];
const MEDIA_KINDS: readonly DesktopWebPreviewMediaKind[] = ["microphone", "camera"];

/** A list of devices from the shell: the known ones, once each, in a fixed order. */
export function browserMediaKinds(value: unknown): DesktopWebPreviewMediaKind[] {
  return Array.isArray(value) ? MEDIA_KINDS.filter((kind) => value.includes(kind)) : [];
}

function siteSetting(value: unknown): DesktopWebPreviewSiteSetting {
  return value === "allow" || value === "block" ? value : "ask";
}

/** The shell's device prompt for a tab, checked; null where there is none (or it is not one). */
export function browserPermissionPrompt(value: unknown): DesktopWebPreviewPermissionPrompt | null {
  if (!value || typeof value !== "object") return null;
  const { id, origin, kinds } = value as Record<string, unknown>;
  const asked = browserMediaKinds(kinds);
  return typeof id === "string" && typeof origin === "string" && asked.length > 0 ? { id, origin, kinds: asked } : null;
}

/** The shell's site settings for a tab, checked; null where there are none. */
export function browserSitePermissions(value: unknown): DesktopWebPreviewSitePermissions | null {
  if (!value || typeof value !== "object") return null;
  const { origin, microphone, camera } = value as Record<string, unknown>;
  return typeof origin === "string" ? { origin, microphone: siteSetting(microphone), camera: siteSetting(camera) } : null;
}

/** The shell's refusal as the tab keeps it, or null: only a well-formed one (the shell is trusted, its input is still read). */
export function browserTabBlocked(value: unknown): DesktopWebPreviewBlocked | null {
  if (!value || typeof value !== "object") return null;
  const { url, reason, at, file } = value as Record<string, unknown>;
  if (typeof url !== "string" || typeof reason !== "string" || !BLOCKED_REASONS.includes(reason) || typeof at !== "number") return null;
  // A download's file name: shown as text, cut to the shell's 200 characters again.
  const name = reason === "download" && typeof file === "string" && file.trim() ? file.trim().slice(0, 200) : null;
  const media = reason === "media-system" ? browserMediaKinds((value as Record<string, unknown>).media) : [];
  return { url, reason: reason as DesktopWebPreviewBlocked["reason"], at, ...(name ? { file: name } : {}), ...(media.length > 0 ? { media } : {}) };
}
