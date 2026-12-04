import type { ProductEventProperties } from "@botiverse/raft-shared";
import { isElectronDesktopShell } from "../utils/desktopShell";
import { trackEvent } from "./track";

// Raft Desktop's built-in browser (web preview; xxchan, 2026-11-26, #proj-analytics:8d80b653). Desktop only: the
// frame beside a conversation in a plain browser is not the built-in browser, and the registry takes these events
// from `desktop` alone. Kept minimal on purpose (xxchan: no over-collection): categories only, never the page's
// address, host, App or title, nor whether it is an installed App.

export type WebPreviewOpenVia = ProductEventProperties<"web_preview_opened">["via"];
export type WebPreviewPlacement = ProductEventProperties<"web_preview_opened">["placement"];
export type WebPreviewAction = ProductEventProperties<"web_preview_action">["action"];
export type WebPreviewActionSurface = ProductEventProperties<"web_preview_action">["surface"];

/** A person's act opened a page in the built-in browser. */
export function trackWebPreviewOpened(via: WebPreviewOpenVia, placement: WebPreviewPlacement): void {
  if (!isElectronDesktopShell()) return;
  trackEvent("web_preview_opened", { via, placement });
}

/** Something done with a built-in browser tab (its menu, the × or speaker on it, the address row). */
export function trackWebPreviewAction(action: WebPreviewAction, surface: WebPreviewActionSurface): void {
  if (!isElectronDesktopShell()) return;
  trackEvent("web_preview_action", { action, surface });
}
