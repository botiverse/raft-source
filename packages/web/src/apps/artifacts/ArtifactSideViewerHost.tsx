import { lazy, Suspense } from "react";
import type { ComponentProps, ComponentType } from "react";

import { ArtifactChunkBoundary, useRetryableLazy } from "./artifactLazyChunk";
import type { LazyChunkSlot } from "./artifactLazyChunk";
import { ArtifactSplashScope } from "./ArtifactLoadingSplash";
import { loadArtifactViewer, loadedArtifactViewer } from "./artifactViewerChunk";
import ArtifactViewerPlaceholder from "./ArtifactViewerPlaceholder";

// The viewer loads off the first screen (artifactViewerChunk.ts).
const ArtifactViewer = lazy(loadArtifactViewer);
const viewerSlot: LazyChunkSlot<ArtifactViewerProps> = { current: ArtifactViewer };

export type ArtifactViewerProps = ComponentProps<typeof ArtifactViewer>;

/**
 * The viewer, with ArtifactViewerPlaceholder while its code downloads and,
 * when the download fails, the same card with Try again (not the app's
 * RootErrorBoundary). Exported for its tests.
 */
export function DeferredArtifactViewer(props: ArtifactViewerProps) {
  const { Chunk, attempt, retry } = useRetryableLazy(viewerSlot, loadArtifactViewer);
  // Render straight away when preloaded/prefetched: React.lazy suspends on its
  // first render even when the chunk is already in memory (~300ms reveal throttle).
  const ChunkComponent = (loadedArtifactViewer() ?? Chunk) as ComponentType<ArtifactViewerProps>;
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
          <ChunkComponent {...props} />
        </Suspense>
      </ArtifactChunkBoundary>
    </ArtifactSplashScope>
  );
}
