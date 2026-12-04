import assert from "node:assert/strict";
import type { RailPlaceKey } from "@botiverse/raft-shared";
import { addPlace, movePlace, movePlaceTo, placeNextTo, railSlots, removePlace, visiblePlaceCount } from "../src/components/layout/railPlaceList";
import { railSlotAt } from "../src/components/layout/railPlaceDrag";

// The rail's list arithmetic (task #415): how many places fit the window, and
// what a move, a drop, a removal and an addition write.

test("as many places as the window's height allows, More always last; unmeasured, everything fits", () => {
  // 200px of nav, 36px items 4px apart: five items, the frame's decoration taking the last gap.
  assert.equal(railSlots(200, 36, 4), 5);
  assert.equal(visiblePlaceCount(6, 5, 2, 0), 2);
  // A guest's Saved takes a slot too.
  assert.equal(visiblePlaceCount(6, 5, 2, 1), 1);
  // Never less than none, never more than there are.
  assert.equal(visiblePlaceCount(6, 2, 2, 0), 0);
  assert.equal(visiblePlaceCount(2, 20, 2, 0), 2);
  assert.equal(visiblePlaceCount(4, railSlots(0, 0, 0), 3, 0), 4);
});

test("Move up and Move down swap with the visible neighbour, so a place the viewer can't see keeps its spot", () => {
  const keys: RailPlaceKey[] = ["tasks", "members", "computers"];
  // A guest sees no Members.
  const visible: RailPlaceKey[] = ["tasks", "computers"];
  assert.deepEqual(movePlace(keys, visible, "computers", -1), ["computers", "tasks", "members"]);
  assert.deepEqual(movePlace(keys, visible, "tasks", 1), ["members", "computers", "tasks"]);
  assert.equal(movePlace(keys, visible, "tasks", -1), null);
  assert.equal(movePlace(keys, visible, "computers", 1), null);
});

test("a drop puts the place where the target was; remove and add change only that place", () => {
  const keys: RailPlaceKey[] = ["tasks", "artifacts", "members"];
  assert.deepEqual(movePlaceTo(keys, "tasks", "members"), ["artifacts", "members", "tasks"]);
  assert.deepEqual(movePlaceTo(keys, "members", "tasks"), ["members", "tasks", "artifacts"]);
  assert.equal(movePlaceTo(keys, "tasks", "tasks"), null);
  assert.deepEqual(removePlace(keys, "artifacts"), ["tasks", "members"]);
  // Chat and Activity move like any place but stay on the list.
  assert.deepEqual(movePlaceTo(["chat", "activity", "tasks"], "chat", "tasks"), ["activity", "tasks", "chat"]);
  assert.deepEqual(removePlace(["tasks", "chat", "activity"], "chat"), ["tasks", "chat", "activity"]);
  assert.deepEqual(removePlace(["tasks", "chat", "activity"], "activity"), ["tasks", "chat", "activity"]);
  assert.deepEqual(addPlace(keys, "app:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), [...keys, "app:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
  assert.deepEqual(addPlace(keys, "tasks"), keys);
});

test("a place brought onto the rail from More stands next to the place it is let go by: moved when on the list, added when not", () => {
  const keys: RailPlaceKey[] = ["chat", "activity", "members", "tasks"];
  // Not on the list (More places): added, before or after the target.
  assert.deepEqual(placeNextTo(keys, "computers", "members", false), ["chat", "activity", "computers", "members", "tasks"]);
  assert.deepEqual(placeNextTo(keys, "computers", "members", true), ["chat", "activity", "members", "computers", "tasks"]);
  // On the list, only folded into More: moved, never twice.
  assert.deepEqual(placeNextTo(keys, "tasks", "activity", false), ["chat", "tasks", "activity", "members"]);
  assert.deepEqual(placeNextTo(keys, "chat", "members", true), ["activity", "members", "chat", "tasks"]);
  assert.equal(placeNextTo(keys, "tasks", "tasks", false), null);
  assert.equal(placeNextTo(keys, "computers", "apps", false), null);
});

test("a place from More stands by the half of a place the pointer is over, between two in the gap between them, and stays over its own slot", () => {
  // Activity 44-84, Tasks 88-128: 4px apart.
  const places = [{ key: "chat", top: 0, bottom: 40 }, { key: "activity", top: 44, bottom: 84 }, { key: "tasks", top: 88, bottom: 128 }];
  assert.deepEqual(railSlotAt(places, "app:x", 50), { target: "activity", after: false });
  assert.deepEqual(railSlotAt(places, "app:x", 70), { target: "activity", after: true });
  // Activity's lower edge, the gap's upper half and Tasks' upper edge: all between Activity and Tasks.
  assert.deepEqual(railSlotAt(places, "app:x", 84), { target: "activity", after: true });
  assert.deepEqual(railSlotAt(places, "app:x", 85), { target: "tasks", after: false });
  assert.deepEqual(railSlotAt(places, "app:x", 88), { target: "tasks", after: false });
  // Below the last place: after it.
  assert.deepEqual(railSlotAt(places, "app:x", 300), { target: "tasks", after: true });
  // Standing in Activity's slot, over it or a gap beside it: where it is.
  const held = places.map((place) => (place.key === "activity" ? { ...place, key: "app:x" } : place));
  assert.equal(railSlotAt(held, "app:x", 60), null);
  assert.equal(railSlotAt(held, "app:x", 86), null);
  assert.equal(railSlotAt(held, "app:x", 42), null);
});
