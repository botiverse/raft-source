import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { NATIVE_BROWSER_ATTRIBUTE } from "../../utils/externalLeave";
import { setBrowserShowing } from "./browserViews";
import { useNativeViewPlaceholder } from "./useNativeViewPlaceholder";

/**
 * Where the built-in browser's pages show (a
 * shell with tabs): one placeholder for every tab, over which the shell lays
 * the native view of the tab in front (browserViews.ts decides which exist
 * and which shows; this only says the browser's panel is on screen, where,
 * and whether an overlay covers it). `children`: what an empty tab shows in
 * the page's place (it has no view). `shown` false: mounted but not on screen
 * (a page tab hidden behind another under workspace tabs, Kirby 4459a355): the
 * view is put away as when the panel goes, and comes back when it shows again.
 */
export function DesktopBrowserView({ bridge, conversationId, tabId, title, shown = true, children }: {
  bridge: DesktopWebPreviewTabsBridge;
  conversationId: string;
  /** The tab in front: a still taken of another tab is never shown for it. */
  tabId: string;
  title: string;
  shown?: boolean;
  children?: ReactNode;
}) {
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  // An empty tab (`children`) has no view under the placeholder: nothing to cut a hole for while it is covered.
  const { covered, snapshot } = useNativeViewPlaceholder(placeholderRef, bridge, tabId, children === undefined || children === null, shown);
  // After the box and the visibility above: the view shows where the placeholder is.
  useEffect(() => {
    if (!shown) return;
    setBrowserShowing(conversationId, true);
    return () => setBrowserShowing(conversationId, false);
  }, [conversationId, shown]);
  return (
    <div
      ref={placeholderRef}
      className="relative size-full overflow-hidden bg-layer-card"
      aria-label={title}
      role="region"
      data-testid="web-preview-native"
      {...{ [NATIVE_BROWSER_ATTRIBUTE]: "" }}
      data-tab={tabId}
      data-covered={covered ? "" : undefined}
    >
      {children ?? (snapshot ? (
        // The still of the page, at the placeholder's size (the shell captured the view at it).
        <img src={snapshot} alt="" className="block size-full object-cover object-left-top" draggable={false} data-testid="web-preview-snapshot" />
      ) : null)}
    </div>
  );
}
