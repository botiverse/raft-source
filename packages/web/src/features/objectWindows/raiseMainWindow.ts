import { getDesktopBridge } from "../../utils/desktopBridge";

/**
 * Bring the main window forward (the shell's object-window raise, through the
 * main window's bridge): for what an object window asks of the main one (a
 * link, a global shortcut). Resolves true once it has the focus.
 */
export function raiseMainWindow(): Promise<boolean> {
  return getDesktopBridge()?.objectWindows?.raise("main") ?? Promise.resolve(false);
}

/**
 * Focus the main desktop window after delegating to *another* server view:
 * `objectWindows.raise("main")` promotes the calling WebContents (`bringToFront(e.sender)`),
 * which would pull the originating server view back over the newly activated target
 * server view, whereas `focusWindow` focuses `mainWindow` directly.
 */
export function focusMainWindowWithoutViewRaise(): void {
  const bridge = getDesktopBridge();
  if (bridge?.focusWindow) {
    bridge.focusWindow();
    return;
  }
  void raiseMainWindow();
}
