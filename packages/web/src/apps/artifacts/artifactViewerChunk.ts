// The Artifact viewer and frame (with Porthole) are their own chunks, off the
// first screen: `viewerModule` is declared with deferredModule (kept out of the
// startup bundle by scripts/check-entry-chunk-structure.ts) and both chunks are
// fetched in parallel once the first screen is done (ArtifactSideCard queues
// the frame beside the viewer). An open before that (a press or hover on an
// opener, a boot-time open) starts the same shared loads here so the viewer
// does not wait for them. Once resolved, `loadedArtifactViewer` /
// `loadedArtifactFrame` let DeferredArtifactViewer / DeferredArtifactFrame
// render straight away without React.lazy's ~300ms Suspense reveal throttle.
// Every load is importHandledLocally: a failed download shows the card's own
// Try again (artifactLazyChunk.tsx), not the app-wide refresh prompt.

import { deferredModule, importHandledLocally, loadedModule, sharedModule } from "../../boot/appChunkLoading";

const viewerHostModule = deferredModule(() => import("./ArtifactSideViewerHost"));
const viewerModule = deferredModule(() => import("./ArtifactViewer"));
const tabViewsModule = deferredModule(() => import("./ArtifactTabViews"));
// Plain sharedModule (not deferredModule): PublicArtifactPage imports the frame
// statically, so it is a shared chunk the deferred-module check can't name.
const frameModule = sharedModule(() => import("./ArtifactFrame"));

export const loadArtifactViewerHost = () =>
  importHandledLocally(viewerHostModule).then((mod) => ({ default: mod.DeferredArtifactViewer }));
export const loadArtifactViewer = () => importHandledLocally(viewerModule);
export const loadArtifactTabViews = () => importHandledLocally(tabViewsModule);
export const loadArtifactFrame = () => importHandledLocally(frameModule);

/** The loaded viewer host component when its chunk is already in, else undefined. */
export const loadedArtifactViewerHost = () => loadedModule(viewerHostModule)?.DeferredArtifactViewer;
/** The loaded viewer component when its chunk is already in, else undefined. */
export const loadedArtifactViewer = () => loadedModule(viewerModule)?.default;
/** The loaded workspace tab views module when its chunk is already in, else undefined. */
export const loadedArtifactTabViews = () => loadedModule(tabViewsModule);
/** The loaded frame component when its chunk is already in, else undefined. */
export const loadedArtifactFrame = () => loadedModule(frameModule)?.default;

/** Start loading the viewer's code (and the frame's, for a framed kind); a failure is left to the lazy render to retry. */
export function preloadArtifactViewerCode(framed = true): void {
  void loadArtifactViewerHost().catch(() => {});
  void loadArtifactViewer().catch(() => {});
  if (framed) void loadArtifactFrame().catch(() => {});
}

/** The standalone Artifact page (`/artifacts/:id`) draws the frame without the viewer: its code alone. */
export function preloadArtifactFrameCode(): void {
  void loadArtifactFrame().catch(() => {});
}
