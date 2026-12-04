/**
 * The person left Raft's own document for something drawn inside it that Raft's events never
 * reach: a press there, or an Esc there that nothing in it took. What a card or box of Raft's goes
 * away on when the person turns to the page beside it (artifactDismissLayer, via
 * useArtifactDismiss). Every leave is the area's own report, never inferred from Raft's side;
 * producers say where (`area`).
 *
 * - `artifact-frame`: an Artifact's cross-origin page (artifactPageSignals). Porthole 0.20.0
 *   reports real presses and unconsumed Esc (`ArtifactFrame` `onPress` / `onEscape`).
 * - `native-browser`: the desktop app's native browser view beside Raft (`apps/desktop`
 *   `webPreviewPage.ts` -> `raftDesktop.webPreview.onLeave` -> `useNativeViewPlaceholder`, `kind:
 *   "press"`). Esc inside the browser's page stays with that page (it loads third-party sites with
 *   no preload, so main cannot tell whether the page handled Esc).
 *
 * What an area reports is its word, never a permission (an agent wrote an Artifact's page:
 * Porthole THREAT_MODEL §6). A listener decides what it may do with that: the dismissal layer
 * takes `artifact-frame` leaves whose `host`, when known, is an Artifact's frame, and
 * `native-browser` presses whose `host`, when known, is a native browser placeholder
 * (artifactPageSignals `dismissalHearsLeave`).
 */
export type ExternalArea = "artifact-frame" | "native-browser";

export interface ExternalLeave {
  area: ExternalArea;
  kind: "press" | "escape";
  /** The element in Raft's document that draws the area (the frame or placeholder), when known. */
  host: Element | null;
  /** The window the area is drawn in (the main window's, or an object window's). */
  view: Window;
}

/** Marks the placeholder box Desktop's native browser view is laid over (`DesktopBrowserView` / `DesktopSiteView` spread it). */
export const NATIVE_BROWSER_ATTRIBUTE = "data-native-browser";

/** Whether `element` is (in) Desktop's native browser placeholder: the `host` a `native-browser` leave names. */
export function isNativeBrowserView(element: Element): boolean {
  return element.closest(`[${NATIVE_BROWSER_ATTRIBUTE}]`) !== null;
}

/** True: the listener took it (an Esc that closed something isn't also the next one's). */
export type ExternalLeaveListener = (leave: ExternalLeave) => boolean | void;

const listeners = new Set<ExternalLeaveListener>();

/**
 * Tell the listeners. True: one of them took it.
 *
 * - A press is outside everything of Raft's: every listener hears it.
 * - An Esc closes one thing. The listener that began listening last is asked first (what opened
 *   last is on top: a popover over a card), and the first to take it is the last to hear it. One
 *   that leaves it (not its window, nothing of its open) passes it on.
 */
export function emitExternalLeave(leave: ExternalLeave): boolean {
  const heard = [...listeners];
  if (leave.kind === "escape") return heard.reverse().some((listener) => listener(leave) === true);
  let taken = false;
  for (const listener of heard) if (listener(leave) === true) taken = true;
  return taken;
}

/** Hear every external leave until the returned function is called. */
export function onExternalLeave(listener: ExternalLeaveListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
