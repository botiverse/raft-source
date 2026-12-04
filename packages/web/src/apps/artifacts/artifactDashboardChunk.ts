import { deferredModule } from "../../boot/appChunkLoading";

/**
 * The Artifacts home page (S7), off the first download (boot/deferredUi):
 * one shared load reused by ArtifactsRoute, rail pointerdown warm-up, and
 * direct `/artifacts` boot preloading so it downloads alongside `/auth/me` and
 * `/servers` (with the `boot` locale catalog instead of waiting on `rest`).
 */
export const loadArtifactsDashboard = deferredModule(() => import("./ArtifactsDashboard"));

const ARTIFACTS_ROUTE = /^\/s\/[^/]+\/artifacts\/?$/;

/** appBoot.ts, at boot: start downloading Artifacts' chunk + boot locale part early. */
export function preloadArtifactsDashboardForRoute(pathname: string): void {
  if (ARTIFACTS_ROUTE.test(pathname)) void loadArtifactsDashboard().catch(() => {});
}
