import { Suspense } from "react";
import type { ComponentProps } from "react";

import { importHandledLocally, lazyDeferred } from "../../boot/appChunkLoading";
import { ArtifactChunkBoundary, useRetryableLazy } from "./artifactLazyChunk";
import type { LazyChunkSlot } from "./artifactLazyChunk";
import { ArtifactSplashScope } from "./ArtifactLoadingSplash";
import { loadArtifactViewer } from "./artifactViewerChunk";
import ArtifactViewerPlaceholder from "./ArtifactViewerPlaceholder";

// The viewer loads off the first screen (artifactViewerChunk.ts).
const ArtifactViewer = lazyDeferred(() => importHandledLocally(() => import("./ArtifactViewer")));
const viewerSlot: LazyChunkSlot<ArtifactViewerProps> = { current: ArtifactViewer };

export type ArtifactViewerProps = ComponentProps<typeof ArtifactViewer>;

/**
 * The viewer, with ArtifactViewerPlaceholder while its code downloads and,
 * when the download fails, the same card with Try again (not the app's
 * RootErrorBoundary). Exported for its tests.
 */
export function DeferredArtifactViewer(props: ArtifactViewerProps) {
  const { Chunk, attempt, retry } = useRetryableLazy(viewerSlot, loadArtifactViewer);
  const placeholder = (onRetry?: () => void) => (
    <ArtifactViewerPlaceholder
      target={props.target}
      covering={props.covering}
      ownBack={props.ownBack}
      expanded={props.expanded}
      onToggleExpanded={props.onToggleExpanded}
      onClose={props.onClose}
      onRetry={onRetry}
      inWindow={!!props.inWindow}
      fallbackWindowObject={props.fallbackWindowObject}
    />
  );
  // One loading splash from the opening, across the placeholder and the viewer taking over (ArtifactLoadingSplash).
  return (
    <ArtifactSplashScope openingKey={`${props.target.id}@${props.target.version ?? "latest"}#${props.opening ?? ""}`} size="side">
      <ArtifactChunkBoundary resetKey={attempt} failed={placeholder(retry)}>
        <Suspense fallback={placeholder()}>
          <Chunk {...props} />
        </Suspense>
      </ArtifactChunkBoundary>
    </ArtifactSplashScope>
  );
}
