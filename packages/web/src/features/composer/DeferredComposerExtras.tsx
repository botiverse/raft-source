import { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import { loadedModule } from "../../boot/sharedModule";
import { loadComposerFormatBar } from "./composerFormatBarChunk";
import { ComposerVoiceDictationBanner } from "./ComposerVoiceDictationBanner";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationBanner";
import { hasVoiceDictationBanner } from "./voiceDictationPresentation";
import type { ComposerFormatBar as ComposerFormatBarType } from "./ComposerFormatBar";
import type { ComposerVoiceDictationComposingOverlay as ComposerVoiceDictationComposingOverlayType } from "./ComposerVoiceDictationComposingOverlay";

const LazyComposerFormatBar = lazy(loadComposerFormatBar);
const LazyComposerVoiceDictationComposingOverlay = lazyDeferred(() =>
  import("./ComposerVoiceDictationComposingOverlay").then((mod) => ({ default: mod.ComposerVoiceDictationComposingOverlay })),
);

export function DeferredComposerFormatBar(props: ComponentProps<typeof ComposerFormatBarType>) {
  const FormatBar = loadedModule(loadComposerFormatBar)?.default ?? LazyComposerFormatBar;
  return (
    <Suspense fallback={null}>
      <FormatBar {...props} />
    </Suspense>
  );
}

export function DeferredComposerVoiceDictationComposingOverlay(props: ComponentProps<typeof ComposerVoiceDictationComposingOverlayType>) {
  return (
    <Suspense fallback={null}>
      <LazyComposerVoiceDictationComposingOverlay {...props} />
    </Suspense>
  );
}

// Keep the lightweight banners synchronous so a failed deferred engine chunk
// load always surfaces its recovery notice even offline.
export function DeferredComposerVoiceDictationNotice(props: ComposerVoiceDictationNoticeProps) {
  if (hasVoiceDictationBanner(props)) {
    return <ComposerVoiceDictationBanner {...props} />;
  }
  return null;
}
