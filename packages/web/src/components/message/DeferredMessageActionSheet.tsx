import { Suspense } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import type { MessageActionSheetProps } from "./messageActionSheetModel";

const LazyMessageActionSheet = lazyDeferred(() =>
  import("./MessageActionSheet").then((mod) => ({ default: mod.MessageActionSheet })),
);

/**
 * Deferred MessageActionSheet wrapper: keeps the phone multi-snap bottom sheet
 * out of desktop bundles until opened on a phone viewport.
 */
export function MessageActionSheet(props: MessageActionSheetProps) {
  return (
    <Suspense fallback={null}>
      <LazyMessageActionSheet {...props} />
    </Suspense>
  );
}
