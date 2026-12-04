import { Suspense, lazy } from "react";
import type { MobileTabId } from "../../store/mobileNavStore";

// Phone-only server switcher tab in MobileTabBar: kept out of desktop startup.
const LazyMobileServerTab = lazy(() => import("./MobileServerTab").then((mod) => ({ default: mod.MobileServerTab })));

export function MobileServerTab({ mobileTab }: { mobileTab: MobileTabId | null }) {
  return (
    <Suspense fallback={null}>
      <LazyMobileServerTab mobileTab={mobileTab} />
    </Suspense>
  );
}
