import { isElectronDesktopShell } from "./desktopShell";

/**
 * Extra attributes for a native `<audio controls>`.
 *
 * In Raft Desktop the controls' "more options" (⋮) menu crashes the page on
 * macOS: Chromium 152 (Electron 44) dereferences null in
 * blink::OutOfFlowLayoutPart::LayoutCandidates when the menu opens, reached from
 * WidgetBase::UpdateSelectionBounds (#proj-deskop:#18). Turning off every item in
 * that menu (download, playback speed) makes Chromium drop the ⋮ button, so it
 * cannot be opened. The browser keeps the full menu.
 * A video draws Raft's own bar instead of native controls (components/message/video/), so it needs none of this.
 * Remove once Desktop ships a Chromium with the layout fix.
 */
export function mediaControlsCrashGuardProps(
  desktop: boolean = isElectronDesktopShell(),
): { controlsList?: string } {
  return desktop ? { controlsList: "nodownload noplaybackrate" } : {};
}
