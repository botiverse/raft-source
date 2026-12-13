import { getDesktopBridge } from "../../utils/desktopBridge";

/**
 * Open an http(s) address in the system browser, never in the app (Raft Desktop's bridge openInSystemBrowser): an
 * object's "Open in system browser" in its window's ⋯ (#337 PR3; an own-app address through window.open would open
 * in the app). False where the shell has no such call (a browser, an older shell): the caller does what it did before.
 */
export function openInSystemBrowser(url: string): boolean {
  const bridge = getDesktopBridge();
  if (!bridge?.openInSystemBrowser) return false;
  bridge.openInSystemBrowser(url);
  return true;
}

/**
 * A link to one of Raft's own web pages that must leave the app (WeChat's Open in browser): in Raft Desktop its
 * click hands the address to the system browser and the link itself is not followed (Desktop's window-open handler
 * takes an own-app address for an app route and opens it in the app); elsewhere the link does what it does.
 */
export function openLinkInSystemBrowser(event: { preventDefault(): void }, url: string): void {
  if (openInSystemBrowser(url)) event.preventDefault();
}
