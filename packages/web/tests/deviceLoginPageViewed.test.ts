import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { validateProductEvent } from "@botiverse/raft-shared";

// device_login_page_viewed (Nova, 2026-12-08, #raft-botiverse-user-analytics:#38):
// once per mount of the device login page, `signed_in` read from whether the
// tab first loaded it signed out (a mark in sessionStorage, taken once).

type Tracked = { event: string; props: Record<string, unknown> };
const tracked = vi.hoisted(() => [] as Tracked[]);
vi.mock("../src/analytics/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/analytics/track")>()),
  trackEvent: (event: string, props: Record<string, unknown>) => { tracked.push({ event, props }); },
}));

const { noteDeviceLoginLanding, trackDeviceLoginPageViewed } = await import("../src/analytics/deviceLogin");

const originalSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
const originalLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let stored: Map<string, string>;

function installSession(token: string | null): void {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => (key === "slock_access_token" ? token : null) } });
}

beforeEach(() => {
  tracked.length = 0;
  stored = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  });
});

afterEach(() => {
  if (originalSession) Object.defineProperty(globalThis, "sessionStorage", originalSession);
  else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  if (originalLocal) Object.defineProperty(globalThis, "localStorage", originalLocal);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

test("a tab already signed in when it opens the page: signed_in true", () => {
  installSession("token-1");
  noteDeviceLoginLanding("/login/device");
  trackDeviceLoginPageViewed("code");
  assert.deepEqual(tracked, [{ event: "device_login_page_viewed", props: { signed_in: true, entry: "code" } }]);
});

test("a tab that opened the page signed out and signed in first: signed_in false, once; a later signed-in load keeps the mark", () => {
  installSession(null);
  noteDeviceLoginLanding("/login/device");
  // A social sign-in reloads the tab through its callback and back to the page, now with a session.
  installSession("token-1");
  noteDeviceLoginLanding("/auth/callback");
  noteDeviceLoginLanding("/login/device");
  trackDeviceLoginPageViewed("loopback");
  trackDeviceLoginPageViewed("loopback");
  assert.deepEqual(tracked.map((row) => row.props), [{ signed_in: false, entry: "loopback" }, { signed_in: true, entry: "loopback" }]);
});

test("a signed-out load of any other page leaves no mark", () => {
  installSession(null);
  noteDeviceLoginLanding("/");
  noteDeviceLoginLanding("/login/device/revoke");
  trackDeviceLoginPageViewed("code");
  assert.equal(tracked[0]!.props.signed_in, true);
});

test("storage that refuses reads as signed in, and the event is still sent", () => {
  installSession(null);
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => { throw new Error("SecurityError"); } });
  noteDeviceLoginLanding("/login/device");
  trackDeviceLoginPageViewed("code");
  assert.deepEqual(tracked[0]!.props, { signed_in: true, entry: "code" });
});

test("what it sends passes the registry", () => {
  installSession("token-1");
  trackDeviceLoginPageViewed("loopback");
  for (const row of tracked) {
    assert.equal(validateProductEvent(row.event, row.props as Record<string, string | boolean>, "web").ok, true);
  }
});
