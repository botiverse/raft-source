import { deferredModule } from "../../../boot/deferredUi";

/**
 * The Tasks page's code, off the first download (boot/deferredUi): one shared
 * load reused by TasksRoute and the boot start for `/s/<slug>/tasks`, so a
 * direct open starts downloading the page's chunk alongside `/auth/me` and
 * `/servers` instead of waiting for MainLayout to mount.
 */
export const loadTasksPage = deferredModule(() =>
  import("./TasksPage").then((m) => ({ default: m.TasksPage })),
);

const TASKS_ROUTE = /^\/s\/[^/]+\/tasks\/?$/;

/**
 * main.tsx / appBoot.ts, at boot: a page that opens directly on `/tasks`
 * starts the Tasks page's chunk and its boot locale part immediately.
 */
export function preloadTasksPageForRoute(pathname: string): void {
  if (TASKS_ROUTE.test(pathname)) void loadTasksPage().catch(() => {});
}
