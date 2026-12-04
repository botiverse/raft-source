import { deferredModule } from "../../boot/deferredUi";

/**
 * The Activity / Threads inbox panel, off the first download (boot/deferredUi):
 * one shared load reused by MainLayout, rail pointerdown warm-up, and direct
 * `/activity` / `/inbox` / `/threads` boot preloading so it starts downloading
 * alongside `/auth/me` and `/servers` (and waits only for the `boot` locale
 * catalog instead of `rest`).
 */
export const loadThreadsInbox = deferredModule(() =>
  import("./ThreadsInbox").then((m) => ({ default: m.ThreadsInbox })),
);

const ACTIVITY_ROUTE = /^\/s\/[^/]+\/(?:activity|inbox|threads)(?:\/|$)/;

/** appBoot.ts, at boot: start downloading Activity's chunk + boot locale part early. */
export function preloadThreadsInboxForRoute(pathname: string): void {
  if (ACTIVITY_ROUTE.test(pathname)) void loadThreadsInbox().catch(() => {});
}
