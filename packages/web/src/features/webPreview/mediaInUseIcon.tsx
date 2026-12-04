import { Camera, Mic } from "lucide-react";
import type { DesktopWebPreviewMediaKind } from "@botiverse/raft-shared";

/**
 * The tab's devices in use, as the indicator shows them: none, or the icon that says which.
 * Kept in its own leaf so sidebar indicators do not pull `BrowserSiteSettings`
 * (and raft-ui SegmentedControl / fit-toolbar) into the startup bundle.
 */
export function MediaInUseIcon({ media, className }: { media: readonly DesktopWebPreviewMediaKind[]; className?: string }) {
  if (media.length === 0) return null;
  const Icon = media.includes("camera") ? Camera : Mic;
  return <Icon aria-hidden className={className} />;
}
