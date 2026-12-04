import { Suspense } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import type { MessageSelectTextDrawerProps } from "./MessageSelectTextDrawer";

const LazyMessageSelectTextDrawer = lazyDeferred(() => import("./MessageSelectTextDrawer").then((mod) => ({ default: mod.MessageSelectTextDrawer })));

/**
 * Deferred MessageSelectTextDrawer wrapper: keeps the touch-only Select Text
 * sheet (and raft-ui Drawer) out of the startup bundle.
 */
export function MessageSelectTextDrawer(props: MessageSelectTextDrawerProps) {
  return (
    <Suspense fallback={null}>
      <LazyMessageSelectTextDrawer {...props} />
    </Suspense>
  );
}
