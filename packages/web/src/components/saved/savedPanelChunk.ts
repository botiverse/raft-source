import { deferredModule } from "../../boot/deferredUi";

/**
 * The Saved messages panel, off the first download (boot/deferredUi):
 * one shared load reused by MainLayout and direct `/saved` boot preloading so
 * it downloads alongside `/auth/me` and `/servers` (with the `boot` locale
 * catalog instead of waiting on `rest`).
 */
export const loadSavedPanel = deferredModule(() => import("./SavedPanel"));

const SAVED_ROUTE = /^\/s\/[^/]+\/saved\/?$/;

/** appBoot.ts, at boot: start downloading Saved's chunk + boot locale part early. */
export function preloadSavedPanelForRoute(pathname: string): void {
  if (SAVED_ROUTE.test(pathname)) void loadSavedPanel().catch(() => {});
}
