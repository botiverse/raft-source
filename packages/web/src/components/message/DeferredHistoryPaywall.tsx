import { Suspense } from "react";
import type { ComponentProps } from "react";
import { lazyDeferred } from "../../boot/deferredUi";
import type HistoryPaywallType from "./HistoryPaywall";

const LazyHistoryPaywall = lazyDeferred(() => import("./HistoryPaywall"));

export function DeferredHistoryPaywall(props: ComponentProps<typeof HistoryPaywallType>) {
  return (
    <Suspense fallback={null}>
      <LazyHistoryPaywall {...props} />
    </Suspense>
  );
}
