import type { ReactNode } from "react";
import { Globe, Laptop } from "lucide-react";

import { AvatarImageWithFallback } from "../../components/ui/AvatarSlot";
import { isLocalAddress } from "./browserTabIcons";
import { useInstalledAppFor } from "./installedApps";

/**
 * A built-in browser tab's icon (#proj-workspace:#420), in the row, on a pinned tab and in More tabs.
 *
 * - A page of an App installed on this Server (installedAppFor) shows the App's registered icon: the image Raft
 *   stores and serves, so showing it tells no site anything. 16px, the tab's icon size, with a 4px radius: the
 *   rail's App icon (20px at 5px, raft-design app-rail) to scale.
 * - Else the page's own icon (`favicon`), which Raft Desktop fetched in the tab's session and gives as a PNG data URL
 *   (browserTabFavicon): 16px, square, as the site drew it. The app never loads an image a page names.
 * - Else, and while an icon has not loaded (yet, or at all): a laptop for a page on this computer or the local
 *   network, else a globe.
 */
export function BrowserTabIcon({ url, favicon }: { url: string | null; favicon?: string }) {
  const app = useInstalledAppFor(url);
  const local = isLocalAddress(url);
  const src = app?.iconUrl ?? null;
  if (!src && !favicon) return local ? <Laptop aria-hidden /> : <Globe aria-hidden />;
  // Inside the icon's box a parent's `[&>svg]:size-4` no longer reaches the fallback: it carries its own size.
  const globe = local ? <Laptop aria-hidden className="size-4" /> : <Globe aria-hidden className="size-4" />;
  const site = favicon ? <TabIconImage src={favicon} fallback={globe} kind="favicon" /> : globe;
  return src ? <TabIconImage src={src} fallback={site} kind="app" /> : site;
}

/**
 * One icon in the tab's 16px box. Its fallback shows until it has loaded (a slow or broken icon is never a blank
 * square), then goes, so it never shows through a transparent logo (AvatarImageWithFallback). A drag on the tab
 * moves the tab, never the picture. An App's icon has the rounded corner; a site's favicon is drawn as the site drew it.
 */
function TabIconImage({ src, fallback, kind }: { src: string; fallback: ReactNode; kind: "app" | "favicon" }) {
  return (
    <span
      className={`pointer-events-none relative flex size-4 shrink-0 overflow-hidden ${kind === "app" ? "rounded-[4px]" : ""}`}
      aria-hidden
      data-testid="web-preview-tab-icon-image"
      data-icon={kind}
    >
      <AvatarImageWithFallback src={src} fallback={fallback} className={kind === "app" ? "size-4 object-cover" : "size-4 object-contain"} />
    </span>
  );
}
