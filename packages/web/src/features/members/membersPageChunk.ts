import { deferredModule } from "../../boot/appChunkLoading";

/**
 * The Members page's one shared load, reused by MembersEmptyRoute, the boot
 * start for `/s/<slug>/members`, and LeftRail's pointer-down warm-up so a
 * direct open or tab click starts the chunk immediately and resolves against
 * the boot catalog part rather than waiting for `rest`.
 */
export const loadMembersPage = deferredModule(() =>
  import("./MembersPage").then((module) => ({ default: module.MembersPage })),
);

const MEMBERS_ROUTE = /^\/s\/[^/]+\/members\/?$/;

/** Starts the Members page's chunk at boot when the address opens it. */
export function preloadMembersPageForRoute(pathname: string): void {
  if (MEMBERS_ROUTE.test(pathname)) void loadMembersPage().catch(() => {});
}
