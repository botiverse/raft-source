import { isElectronDesktopShell } from "./desktopShell";

/**
 * Extra attributes for a native `<video controls>` / `<audio controls>`.
 *
 * In Raft Desktop the controls' "more options" (⋮) menu crashes the page on
 * macOS: Chromium 152 (Electron 44) dereferences null in
 * blink::OutOfFlowLayoutPart::LayoutCandidates when the menu opens, reached from
 * WidgetBase::UpdateSelectionBounds (#proj-deskop:#18). Turning off every item in
 * that menu (download, playback speed, picture in picture) makes Chromium drop
 * the ⋮ button, so it cannot be opened. The browser keeps the full menu.
 * Remove once Desktop ships a Chromium with the layout fix.
 */
export function mediaControlsCrashGuardProps(
  kind: "video" | "audio",
  desktop: boolean = isElectronDesktopShell(),
): { controlsList?: string; disablePictureInPicture?: boolean } {
  if (!desktop) return {};
  return kind === "video"
    ? { controlsList: "nodownload noplaybackrate", disablePictureInPicture: true }
    : { controlsList: "nodownload noplaybackrate" };
}
