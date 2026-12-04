import { emitExternalLeave, isNativeBrowserView } from "../../utils/externalLeave";
import type { ExternalLeave } from "../../utils/externalLeave";

/**
 * The producer of the Artifact's page's external-leave signals (externalLeave, `area:
 * "artifact-frame"`): a press there, and Esc there, that Raft's own cards and boxes go away on
 * (artifactDismissLayer, through `onExternalLeave`). The page is another document, so neither
 * event reaches Raft's: the page reports both (Porthole 0.20.0, P157), and nothing here listens on
 * a window or moves the focus.
 *
 * - A press: every trusted `pointerdown` in the page (`ArtifactFrame` `onPress` -> `pagePressed`),
 *   told before a marker's `activated`.
 * - Esc: every trusted `Escape` the page left unhandled (`onEscape` -> `pageEscaped`), in all modes
 *   (including viewers without comment mode). When `annotate.ts` has `mode.text === true` without
 *   `mode.elements === true` (`{ elements: false, text: true }` and touch `{ elements: "hold",
 *   text: true }`), Porthole leaves `Escape` unprevented so page scripts still receive it, posting
 *   `cancelled` and `porthole/escape` in FIFO `postMessage` order; `createEscapeDeduper` consumes
 *   that single queued echo by sequence.
 *
 * One thing of the page is still heard from Raft's side, and not here: a raft-ui Popover closes as
 * on a press outside when its window blurs to a frame (raft-design #1405). useArtifactDismiss
 * hands that to the layer (`externalBlur`), which takes it and the page's report of the same press
 * as one.
 */

/** Marks the box an Artifact's page is drawn in (ArtifactFrame writes it as a literal `data-artifact-frame`): only a frame in it is the page. */
export const ARTIFACT_FRAME_ATTRIBUTE = "data-artifact-frame";

/** Whether `element` is (in) an Artifact's frame, not some other iframe in Raft's document (a PDF, a preview). */
export function isArtifactFrame(element: Element): boolean {
  return element.closest(`[${ARTIFACT_FRAME_ATTRIBUTE}]`) !== null;
}

/**
 * Whether the dismissal layer hears this leave:
 * - `artifact-frame`: the Artifact's page (both presses and Esc), whose `host`, when named, is in
 *   an Artifact's frame box (`data-artifact-frame`);
 * - `native-browser`: a press inside Desktop's native browser view (`data-native-browser` when
 *   named), closing empty cards in the same window while leaving Esc to the browser page itself.
 */
export function dismissalHearsLeave(leave: ExternalLeave): boolean {
  if (leave.area === "artifact-frame") {
    return leave.host === null || isArtifactFrame(leave.host);
  }
  if (leave.area === "native-browser") {
    return leave.kind === "press" && (leave.host === null || isNativeBrowserView(leave.host));
  }
  return false;
}

/**
 * Permanent sequence deduplicator for Porthole's two-message Escape report when `mode.text === true`
 * without `mode.elements === true` (`{ elements: false, text: true }` and touch `{ elements: "hold",
 * text: true }`): Porthole intentionally leaves `Escape` unprevented for page scripts, posting
 * `annotate` `cancelled` first and `porthole/escape` second on the same `postMessage` queue (strictly
 * FIFO regardless of main-thread render duration).
 */
export function createEscapeDeduper() {
  let pendingEcho = false;
  return {
    noteTextCancel(): void {
      pendingEcho = true;
    },
    clear(): void {
      pendingEcho = false;
    },
    takeEcho(): boolean {
      if (!pendingEcho) return false;
      pendingEcho = false;
      return true;
    },
  };
}

/**
 * A trusted pointer press landed in the Artifact's page (Porthole 0.20.0 `onPress`). `host`: the
 * Artifact frame root (`data-artifact-frame`); `view`: the window the page is drawn in.
 */
export function pagePressed(host: Element | null, view: Window = window): boolean {
  return emitExternalLeave({ area: "artifact-frame", kind: "press", host, view });
}

/**
 * Esc was pressed in the Artifact's page (Porthole `onEscape` or text/pick `cancelled`).
 * `view`: the window the page is drawn in; `host`: the frame root when known. True: something of Raft's took it.
 */
export function pageEscaped(view: Window = window, host: Element | null = null): boolean {
  return emitExternalLeave({ area: "artifact-frame", kind: "escape", host, view });
}
