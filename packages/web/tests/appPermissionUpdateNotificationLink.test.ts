import assert from "node:assert/strict";
import { isDesktopNotificationRoute, notificationRoutePath } from "@botiverse/raft-shared";
import { installedAppDetailSearch } from "../src/features/apps/useAppBotLink";
import { appDetailTargetOf } from "../src/features/apps/useAppDetailAddress";

// #proj-apps:#99: an App permission update notice opens `notificationRoutePath`
// of its `app` route (desktop `url`, Web Push `url`). That must be the Apps
// page link this page already opens: `?installed_app=<app id>`, the App's own
// address (useAppDetailAddress), which opens its detail, where Approve update is.
test("the App permission update notice opens the installed App's detail link", () => {
  const path = notificationRoutePath({ type: "app", serverId: "srv-1", appId: "6d1f1c1e-app" }, "acme");
  assert.equal(path, `/s/acme/apps${installedAppDetailSearch("6d1f1c1e-app")}`);
  const url = new URL(path, "https://raft.test");
  assert.deepEqual(appDetailTargetOf(url.search, null), { kind: "installed", id: "6d1f1c1e-app" });
  assert.equal(url.searchParams.get("installed_app"), "6d1f1c1e-app");
  // Raft Desktop accepts it as a click route.
  assert.equal(isDesktopNotificationRoute(path), true);
});
