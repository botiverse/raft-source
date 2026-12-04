import { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import { loadedModule } from "../../boot/sharedModule";
import { loadComposerFormatBar } from "./composerFormatBarChunk";
import { ComposerVoiceDictationNotice } from "./ComposerVoiceDictationNotice";
import type { ComposerFormatBar as ComposerFormatBarType } from "./ComposerFormatBar";
import type { ComposerVoiceDictationComposingOverlay as ComposerVoiceDictationComposingOverlayType } from "./ComposerVoiceDictationComposingOverlay";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationNotice";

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

// Keep the tiny notice banner (0.6 KiB gzip) synchronous so a failed deferred
// engine chunk load always surfaces its recovery notice even offline.
export function DeferredComposerVoiceDictationNotice(props: ComposerVoiceDictationNoticeProps) {
  if (!props.error && !props.lowQuota && !props.feedbackTarget) return null;
  return <ComposerVoiceDictationNotice {...props} />;
}
