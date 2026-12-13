// The phone's navigation bar as the Apps page inside the mobile App changes it (features/apps/phoneNavigationBar.ts;
// Lagoon, #proj-mobile:#455): the first mobileBarCount (4 when never saved) of the phone-and-tablet places are on
// the bar, at most this phone's cap (5 in the Android App, 4 on an iPhone, the web or an unknown platform;
// #proj-mobile:#463). The stored count is the person's choice, kept whatever its size. Add: right after the bar's last
// place, one more on the bar; on a full bar, the last spot, the place there moving one down, the stored count kept.
// Remove: to the front of what is under the server tab, one fewer on the bar, nothing moved up; never the bar's only
// place. A stored count is never cut to a phone's cap by that phone.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  addToPhoneBar,
  canRemoveFromPhoneBar,
  isOnPhoneBar,
  phoneBarCap,
  phoneBarCount,
  removeFromPhoneBar,
  storedPhoneBarCount,
} from "../src/features/apps/phoneNavigationBar";

const LIST = ["chat", "activity", "tasks", "search", "artifacts", "members", "computers", "apps", "app:notes", "app:stamp"];
const IPHONE = phoneBarCap("ios");
const ANDROID = phoneBarCap("android");

test("the cap: 5 in the Android App, 4 on an iPhone or an unknown platform", () => {
  assert.deepEqual([phoneBarCap("android"), phoneBarCap("ios"), phoneBarCap(undefined)], [5, 4, 4]);
});

test("the stored count reads as stored, whatever its size; 4 when never saved or not a whole number from 1", () => {
  assert.deepEqual([null, 1, 3, 4, 5, 6, 50, 0, -1, 2.5].map(storedPhoneBarCount), [4, 1, 3, 4, 5, 6, 50, 4, 4, 4]);
});

test("the bar holds the first mobileBarCount places, at most the phone's cap: a stored 5 is 5 on Android, 4 on an iPhone", () => {
  assert.deepEqual([null, 1, 3, 4, 5, 6, 0, 2.5].map((count) => phoneBarCount(count, IPHONE)), [4, 1, 3, 4, 4, 4, 4, 4]);
  assert.deepEqual([null, 1, 3, 4, 5, 6, 0, 2.5].map((count) => phoneBarCount(count, ANDROID)), [4, 1, 3, 4, 5, 5, 4, 4]);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: null }, "search", IPHONE), true);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: null }, "artifacts", ANDROID), false);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", ANDROID), true);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", IPHONE), false);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: 2 }, "tasks", ANDROID), false);
  assert.equal(isOnPhoneBar({ keys: LIST, barCount: 2 }, "app:missing", ANDROID), false);
});

test("Add with room on the bar: the App right after the bar's last place, one more on the bar", () => {
  for (const cap of [IPHONE, ANDROID]) {
    assert.deepEqual(addToPhoneBar({ keys: LIST, barCount: 2 }, "app:stamp", cap), {
      keys: ["chat", "activity", "app:stamp", "tasks", "search", "artifacts", "members", "computers", "apps", "app:notes"],
      barCount: 3,
    });
    assert.deepEqual(addToPhoneBar({ keys: LIST, barCount: 3 }, "app:notes", cap), {
      keys: ["chat", "activity", "tasks", "app:notes", "search", "artifacts", "members", "computers", "apps", "app:stamp"],
      barCount: 4,
    });
  }
});

test("in the Android App a bar of 4 (or never saved) has room: Add puts the App 5th, the bar takes 5", () => {
  for (const barCount of [4, null]) {
    assert.deepEqual(addToPhoneBar({ keys: LIST, barCount }, "app:stamp", ANDROID), {
      keys: ["chat", "activity", "tasks", "search", "app:stamp", "artifacts", "members", "computers", "apps", "app:notes"],
      barCount: 5,
    });
  }
});

test("Add on a full bar: the App takes the bar's last spot, the place there moves one down, the count stays", () => {
  // An iPhone at 4 (or never saved): the 4th leads the server tab's list.
  for (const barCount of [4, null]) {
    assert.deepEqual(addToPhoneBar({ keys: LIST, barCount }, "app:stamp", IPHONE), {
      keys: ["chat", "activity", "tasks", "app:stamp", "search", "artifacts", "members", "computers", "apps", "app:notes"],
      barCount: 4,
    });
  }
  // Android at 5: the App 5th.
  assert.deepEqual(addToPhoneBar({ keys: LIST, barCount: 5 }, "app:stamp", ANDROID), {
    keys: ["chat", "activity", "tasks", "search", "app:stamp", "artifacts", "members", "computers", "apps", "app:notes"],
    barCount: 5,
  });
});

test("an iPhone's Add with 5 stored never writes 4: the App 4th, the old 4th Android's 5th", () => {
  assert.deepEqual(addToPhoneBar({ keys: LIST, barCount: 5 }, "app:stamp", IPHONE), {
    keys: ["chat", "activity", "tasks", "app:stamp", "search", "artifacts", "members", "computers", "apps", "app:notes"],
    barCount: 5,
  });
  // Android's 5th, past the iPhone's bar: moved to the 4th, nothing leaves Android's bar.
  assert.deepEqual(addToPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", IPHONE), {
    keys: ["chat", "activity", "tasks", "artifacts", "search", "members", "computers", "apps", "app:notes", "app:stamp"],
    barCount: 5,
  });
});

test("a stored count above Android's cap too (a later client's choice) is kept by Add on either phone", () => {
  for (const cap of [IPHONE, ANDROID]) {
    assert.equal(addToPhoneBar({ keys: LIST, barCount: 7 }, "app:stamp", cap)?.barCount, 7);
  }
});

test("Add of a place already on the bar is nothing to do", () => {
  assert.equal(addToPhoneBar({ keys: LIST, barCount: 4 }, "tasks", IPHONE), null);
  assert.equal(addToPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", ANDROID), null);
});

test("Remove: to the front of what is under the server tab, one fewer on the bar, nothing moved up to fill it", () => {
  for (const cap of [IPHONE, ANDROID]) {
    const onBar = { keys: ["chat", "app:stamp", "tasks", "search", "artifacts", "members"], barCount: 4 };
    assert.deepEqual(removeFromPhoneBar(onBar, "app:stamp", cap), { keys: ["chat", "tasks", "search", "app:stamp", "artifacts", "members"], barCount: 3 });
    assert.deepEqual(removeFromPhoneBar({ keys: ["chat", "app:stamp", "tasks"], barCount: 2 }, "app:stamp", cap), { keys: ["chat", "app:stamp", "tasks"], barCount: 1 });
    assert.deepEqual(removeFromPhoneBar({ keys: ["chat", "app:stamp", "tasks"], barCount: 2 }, "chat", cap), { keys: ["app:stamp", "chat", "tasks"], barCount: 1 });
  }
  assert.deepEqual(removeFromPhoneBar({ keys: LIST, barCount: 5 }, "tasks", ANDROID), {
    keys: ["chat", "activity", "search", "artifacts", "tasks", "members", "computers", "apps", "app:notes", "app:stamp"],
    barCount: 4,
  });
});

test("an iPhone's Remove with 5 stored: the App after Android's 5th, the stored count 4, which the iPhone then shows whole", () => {
  assert.deepEqual(removeFromPhoneBar({ keys: LIST, barCount: 5 }, "tasks", IPHONE), {
    keys: ["chat", "activity", "search", "artifacts", "tasks", "members", "computers", "apps", "app:notes", "app:stamp"],
    barCount: 4,
  });
  // A stored count larger than the list is read as the list's length: the App leaves the bar, last.
  assert.deepEqual(removeFromPhoneBar({ keys: ["chat", "app:stamp", "tasks"], barCount: 50 }, "app:stamp", IPHONE), {
    keys: ["chat", "tasks", "app:stamp"],
    barCount: 2,
  });
  // Android's 5th isn't on an iPhone's bar: nothing to remove there.
  assert.equal(canRemoveFromPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", IPHONE), false);
  assert.equal(removeFromPhoneBar({ keys: LIST, barCount: 5 }, "artifacts", IPHONE), null);
});

test("Remove never takes the bar's only place, nor one that isn't on the bar", () => {
  const single = { keys: ["app:stamp", "chat", "tasks"], barCount: 1 };
  assert.equal(canRemoveFromPhoneBar(single, "app:stamp", ANDROID), false);
  assert.equal(removeFromPhoneBar(single, "app:stamp", IPHONE), null);
  assert.equal(removeFromPhoneBar({ keys: LIST, barCount: 4 }, "app:stamp", IPHONE), null);
  assert.equal(canRemoveFromPhoneBar({ keys: LIST, barCount: 2 }, "chat", IPHONE), true);
});
