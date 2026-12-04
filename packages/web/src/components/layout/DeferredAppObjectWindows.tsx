import { lazy, Suspense, useEffect } from "react";
import { useFirstScreenDone } from "../../boot/deferredUi";
import { LazyChunkBoundary, useRetryableLazy } from "../../boot/lazyChunk";
import type { LazyChunkSlot } from "../../boot/lazyChunk";
import { sharedModule } from "../../boot/sharedModule";
import { canOpenObjectWindows, closeAllObjectWindows, useObjectWindowStore } from "../../features/objectWindows/objectWindowStore";
import { importHandledLocally } from "../../utils/dynamicImportRecovery";

const loadAppObjectWindows = sharedModule(() => import("./AppObjectWindows").then((module) => ({ default: module.AppObjectWindows })));
const loadAppObjectWindowsHandled = () => importHandledLocally(loadAppObjectWindows);
const appObjectWindowsSlot: LazyChunkSlot<Record<string, never>> = { current: lazy(loadAppObjectWindowsHandled) };

function DesktopAppObjectWindows() {
  const { Chunk, attempt, forgetFailed } = useRetryableLazy(appObjectWindowsSlot, loadAppObjectWindowsHandled);

  useEffect(() => () => closeAllObjectWindows(), []);

  return (
    <LazyChunkBoundary resetKey={attempt} failed={null} onFailed={forgetFailed}>
      <Suspense fallback={null}>
        <Chunk />
      </Suspense>
    </LazyChunkBoundary>
  );
}

/**
 * Loads and mounts `AppObjectWindows` only inside Raft Desktop (`canOpenObjectWindows()`),
 * keeping object-window registrations and their subtrees out of the web first-screen bundle
 * with zero background prefetch in web browsers.
 *
 * Waits until the first screen is done (or an object window is explicitly opened) so cold
 * Desktop startup doesn't eagerly pull `AppObjectWindows`, `ArtifactObjectWindow`, and the
 * `boot`/`rest` locale catalogs onto the critical path before the first conversation paints.
 */
export function DeferredAppObjectWindows() {
  const firstScreenDone = useFirstScreenDone();
  const hasOpenWindow = useObjectWindowStore((state) => state.windows.size > 0);
  return canOpenObjectWindows() && (firstScreenDone || hasOpenWindow) ? <DesktopAppObjectWindows /> : null;
}
