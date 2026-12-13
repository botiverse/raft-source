import { RAIL_MOBILE_BAR_DEFAULT, RAIL_MOBILE_BAR_MIN } from "@botiverse/raft-shared";

/**
 * The phone's navigation bar as the person's phone-and-tablet places hold it (shared railPlaces.ts): the first
 * `mobileBarCount` of `mobilePlaces` are in the bottom bar, the rest under the server tab, in the same order. Adding
 * and removing an App from the Apps page (inside the mobile App; Lagoon, #proj-mobile:#455) changes the list and the
 * count together, and never anything else.
 *
 * The server holds only the person's choice (the stored count, null read as RAIL_MOBILE_BAR_DEFAULT); how many places
 * a bar can show is this device's own, its `cap` (phoneBarCap: 5 in the Android App, 4 on an iPhone, on the web or
 * where the platform isn't known; Kirby, design v12 §7, #proj-mobile:#463). This device shows min(stored, cap): a
 * stored 5 is 4 on an iPhone, its 5th leading what is under the server tab there. Reading never writes the count
 * back, and an edit here never cuts a stored count to this device's cap:
 * - Add, with room on this device's bar: the App goes right after the bar's last place, and the bar takes one more
 *   (so in the Android App a bar of 4 grows to 5).
 * - Add, this device's bar full: the App takes its last spot (the cap-th), and the place that was there moves one
 *   down; the stored count is kept as it is. With 5 stored, an iPhone's Add puts the App 4th, the old 4th becomes
 *   Android's 5th, and only Android's old 5th leaves its bar, as on a full bar anywhere. An App already on Android's
 *   bar but past an iPhone's (its 5th) moves to the 4th, so nothing leaves the bar at all.
 * - Remove: the App leads what is under the server tab (right after the stored bar's last place, on every phone),
 *   and the stored count takes one fewer (read no larger than the list), nothing else moved; never the bar's only
 *   place (it keeps at least one). With 5 stored, an iPhone's Remove leaves 4, all of which it then shows.
 */
export interface PhoneBarState {
  keys: readonly string[];
  /** As stored: the person's choice, any size; null when never saved (read as RAIL_MOBILE_BAR_DEFAULT). */
  barCount: number | null;
}

export interface PhoneBarWrite {
  keys: string[];
  barCount: number;
}

/** Most places the Android App's bottom bar shows (with the server tab). */
const ANDROID_BAR_CAP = 5;
/** Most places an iPhone's bottom bar shows; also the web's, and any phone whose platform isn't known. */
const OTHER_BAR_CAP = 4;

/** Most places this device's bar shows: 5 in the Android App, 4 anywhere else. Per device: the server never knows it. */
export function phoneBarCap(platform: "ios" | "android" | undefined): number {
  return platform === "android" ? ANDROID_BAR_CAP : OTHER_BAR_CAP;
}

/** The stored count as the person chose it: any whole number from RAIL_MOBILE_BAR_MIN up, RAIL_MOBILE_BAR_DEFAULT when never saved (or not one). */
export function storedPhoneBarCount(barCount: number | null): number {
  return barCount !== null && Number.isInteger(barCount) && barCount >= RAIL_MOBILE_BAR_MIN ? barCount : RAIL_MOBILE_BAR_DEFAULT;
}

/** How many places are on this device's bar: the stored count, at most `cap`. */
export function phoneBarCount(barCount: number | null, cap: number): number {
  return Math.min(storedPhoneBarCount(barCount), cap);
}

/** Whether `key` is on this device's bar: within its first phoneBarCount places. */
export function isOnPhoneBar(state: PhoneBarState, key: string, cap: number): boolean {
  const at = state.keys.indexOf(key);
  return at >= 0 && at < phoneBarCount(state.barCount, cap);
}

/** The stored count, read no larger than the list: what a Remove takes one off. */
function storedBarLength(state: PhoneBarState): number {
  return Math.min(storedPhoneBarCount(state.barCount), state.keys.length);
}

/** Whether `key` may be taken off the bar: it is on this device's bar, and not the bar's only place. */
export function canRemoveFromPhoneBar(state: PhoneBarState, key: string, cap: number): boolean {
  return isOnPhoneBar(state, key, cap) && storedBarLength(state) > RAIL_MOBILE_BAR_MIN;
}

/** The write that puts `key` on this device's bar, or null when it is on it already. */
export function addToPhoneBar(state: PhoneBarState, key: string, cap: number): PhoneBarWrite | null {
  if (isOnPhoneBar(state, key, cap)) return null;
  const stored = storedPhoneBarCount(state.barCount);
  const keys = state.keys.filter((one) => one !== key);
  if (stored < cap) {
    keys.splice(stored, 0, key);
    return { keys, barCount: stored + 1 };
  }
  keys.splice(cap - 1, 0, key);
  return { keys, barCount: stored };
}

/** The write that takes `key` off the bar (to the front of what is under the server tab), or null when it can't be. */
export function removeFromPhoneBar(state: PhoneBarState, key: string, cap: number): PhoneBarWrite | null {
  if (!canRemoveFromPhoneBar(state, key, cap)) return null;
  const stored = storedBarLength(state);
  const keys = state.keys.filter((one) => one !== key);
  keys.splice(stored - 1, 0, key);
  return { keys, barCount: stored - 1 };
}
