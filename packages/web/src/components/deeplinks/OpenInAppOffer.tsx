import { Suspense, lazy } from "react";
import { landingOffersPhoneApp, usePageLanding } from "./deepLinksFlag";
export { OPEN_IN_APP_DISMISSED_KEY } from "./openInAppDismissed";

// Loaded only when a phone browser landed on a Raft address from outside,
// keeping the offer bar and raft-ui Drawer out of the desktop startup bundle.
const OpenInAppOfferGate = lazy(() => import("./OpenInAppOfferGate").then((mod) => ({ default: mod.OpenInAppOfferGate })));

/**
 * Deep links v1, frame b: a phone's own browser that landed on a Raft address
 * its app opens offers the Raft app in one row (or the "not installed" sheet
 * when bounced back with `app=missing`).
 */
export default function OpenInAppOffer({ signedOutHint = false }: { signedOutHint?: boolean } = {}) {
  // The address as it landed, while its page is on screen: the app may later
  // drop `msg` or the marker from it, and the offer is still about it.
  const landing = usePageLanding();
  if (!landing || !landingOffersPhoneApp(landing)) return null;
  return (
    <Suspense fallback={null}>
      <OpenInAppOfferGate landing={landing} signedOutHint={signedOutHint} />
    </Suspense>
  );
}
