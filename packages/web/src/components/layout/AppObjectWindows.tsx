import { lazy, Suspense } from "react";
import { loadArtifactObjectWindows } from "../../apps/artifacts";
import { LazyChunkBoundary, useRetryableLazy } from "../../boot/lazyChunk";
import type { LazyChunkSlot } from "../../boot/lazyChunk";
import { sharedModule } from "../../boot/sharedModule";
import { ChatObjectWindows } from "../../features/objectWindows/ChatObjectWindows";
import { ObjectWindowsHost } from "../../features/objectWindows/ObjectWindowsHost";
import { ThreadObjectWindows } from "../../features/objectWindows/ThreadObjectWindows";
import { importHandledLocally } from "../../utils/dynamicImportRecovery";

const loadArtifactObjectWindowsModule = sharedModule(() => loadArtifactObjectWindows().then((module) => ({ default: module.ArtifactObjectWindows })));
const loadArtifactObjectWindowsHandled = () => importHandledLocally(loadArtifactObjectWindowsModule);
const artifactObjectWindowsSlot: LazyChunkSlot<Record<string, never>> = { current: lazy(loadArtifactObjectWindowsHandled) };

function DeferredArtifactObjectWindows() {
  const { Chunk, attempt, forgetFailed } = useRetryableLazy(artifactObjectWindowsSlot, loadArtifactObjectWindowsHandled);

  return (
    <LazyChunkBoundary resetKey={attempt} failed={null} onFailed={forgetFailed}>
      <Suspense fallback={null}>
        <Chunk />
      </Suspense>
    </LazyChunkBoundary>
  );
}

/**
 * Mounts Raft Desktop's object-window portal host and kind registrations at the
 * authenticated user level (above `MainLayout`, which remounts on every server
 * switch), so open Artifact, Chat, and Thread windows stay alive across server
 * switches while still closing on sign-out or account change.
 */
export function AppObjectWindows() {
  return (
    <>
      <ObjectWindowsHost />
      <DeferredArtifactObjectWindows />
      <ChatObjectWindows />
      <ThreadObjectWindows />
    </>
  );
}
