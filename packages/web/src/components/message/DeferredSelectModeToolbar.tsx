import { Suspense } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import type { SelectModeToolbarProps } from "./SelectModeToolbar";

const LazySelectModeToolbar = lazyDeferred(() => import("./SelectModeToolbar"));

/**
 * The list's extra end while select mode is on: the toolbar floats over the
 * bottom of the list, so the list ends the toolbar's height plus its offset
 * higher, and a reader at the bottom sees the last message whole above it.
 * Goes in the timeline footer, like AgentTypingListEnd.
 */
export function SelectModeListEnd() {
  return <div aria-hidden="true" data-testid="select-mode-list-end" className="h-[calc(var(--header-height)+12px+env(safe-area-inset-bottom,0px))]" />;
}

/**
 * Deferred SelectModeToolbar wrapper: keeps raft-ui SelectionToolbar + fit-toolbar
 * out of the startup bundle until select mode is entered.
 */
export function DeferredSelectModeToolbar(props: SelectModeToolbarProps) {
  return (
    <Suspense fallback={null}>
      <LazySelectModeToolbar {...props} />
    </Suspense>
  );
}
