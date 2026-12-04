import { deferredModule } from "../../boot/deferredUi";

export const loadForwardedBundleRouteCard = deferredModule(() => import("./ForwardedBundleRouteCard"));
