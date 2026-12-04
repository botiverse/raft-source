import { Suspense, lazy } from "react";
import { landingOffersDesktopApp, usePageLanding } from "./deepLinksFlag";

// Loaded only when a desktop browser landed on a Raft address from outside,
// keeping the banner and download helpers out of the Raft Desktop startup bundle.
const DesktopAppLinkBannerGate = lazy(() => import("./DesktopAppLinkBannerGate").then((mod) => ({ default: mod.DesktopAppLinkBannerGate })));

/**
 * Deep links v1, frame c: a desktop browser that opened a Raft address from
 * outside Raft offers to open it in Raft Desktop.
 */
export default function DesktopAppLinkBanner() {
  // The address as it landed, while its page is on screen: the app may later
  // drop `msg` from it (Back to Bottom), and the offer is still about it.
  const landing = usePageLanding();
  if (!landing || !landingOffersDesktopApp(landing)) return null;
  return (
    <Suspense fallback={null}>
      <DesktopAppLinkBannerGate pathname={landing.pathname} search={landing.search} />
    </Suspense>
  );
}
