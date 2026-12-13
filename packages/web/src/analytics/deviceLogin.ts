// The device login page opened (`device_login_page_viewed`, Nova, 2026-12-08,
// #raft-botiverse-user-analytics:#38): with the server's
// computer_connect_progress `request_viewed`, it places a Computer's request
// that was never approved: the page never opened, opened and no request shown,
// or shown and not confirmed.
//
// The page shows only signed in (App.tsx), and a signed-out tab has no server
// to send product events to, so the event goes when the page mounts. Whether
// the person was already signed in is read from the tab's first load: a full
// boot on /login/device with no session leaves a mark in sessionStorage, which
// survives a social sign-in's round trip through the provider in the same
// tab; the page's mount takes the mark. Nothing of the request (the code, the
// `?request=` id) is stored or sent.

import type { DeviceLoginPageEntry } from "@botiverse/raft-shared";
import { trackEvent } from "./track";

// As addComputerCode.ts's DEVICE_LOGIN_PATH; written out so the boot entry
// that calls noteDeviceLoginLanding does not load the approval code.
const DEVICE_LOGIN_PATH = "/login/device";
const OPENED_SIGNED_OUT_KEY = "raft.device-login-opened-signed-out";
const TOKEN_KEY = "slock_access_token";

/** A session in this browser (as signupCampaign.ts reads it); unreadable storage counts as none. */
function hasSession(): boolean {
  try {
    return Boolean(globalThis.localStorage?.getItem(TOKEN_KEY));
  } catch {
    return false;
  }
}

/** Call once at boot: a signed-out load of the device login page leaves the mark. */
export function noteDeviceLoginLanding(pathname: string = globalThis.location?.pathname ?? ""): void {
  if (pathname !== DEVICE_LOGIN_PATH || hasSession()) return;
  try {
    globalThis.sessionStorage?.setItem(OPENED_SIGNED_OUT_KEY, "1");
  } catch {
    // storage refused: the view reads as signed in
  }
}

/** Takes the mark: true when this tab opened the page signed out. */
function takeOpenedSignedOut(): boolean {
  try {
    const marked = globalThis.sessionStorage?.getItem(OPENED_SIGNED_OUT_KEY) === "1";
    if (marked) globalThis.sessionStorage?.removeItem(OPENED_SIGNED_OUT_KEY);
    return marked;
  } catch {
    return false;
  }
}

/** Once per mount of the device login page. */
export function trackDeviceLoginPageViewed(entry: DeviceLoginPageEntry): void {
  trackEvent("device_login_page_viewed", { signed_in: !takeOpenedSignedOut(), entry });
}
