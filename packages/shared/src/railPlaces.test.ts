import assert from "node:assert/strict";
import { test } from "vitest";
import { RAIL_TAB_IDS } from "./railTabOrder";
import {
  RAIL_BUILT_IN_PLACE_IDS,
  RAIL_FIXED_TAB_IDS,
  RAIL_KEPT_PLACE_IDS,
  RAIL_MOBILE_PLACE_IDS,
  canonicalRailMobilePlaceKey,
  canonicalRailPlaceKey,
  isRailKeptPlaceId,
  railAppPlaceClientId,
  railPlacesFromAccountOrder,
  withRailKeptPlaces,
} from "./railPlaces";

const APP_ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

test("every rail tab is either fixed or a built-in place, in the default order; Chat and Activity are the kept ones, first", () => {
  assert.deepEqual([...RAIL_FIXED_TAB_IDS, ...RAIL_BUILT_IN_PLACE_IDS].sort(), [...RAIL_TAB_IDS].sort());
  assert.deepEqual(RAIL_TAB_IDS.filter((id) => (RAIL_BUILT_IN_PLACE_IDS as readonly string[]).includes(id)), [...RAIL_BUILT_IN_PLACE_IDS]);
  assert.deepEqual(RAIL_BUILT_IN_PLACE_IDS.slice(0, RAIL_KEPT_PLACE_IDS.length), [...RAIL_KEPT_PLACE_IDS]);
  assert.deepEqual(RAIL_BUILT_IN_PLACE_IDS.filter(isRailKeptPlaceId), ["chat", "activity"]);
});

test("the account's rail order as places: completed, Chat and Activity first wherever the account had them, without search", () => {
  assert.deepEqual(railPlacesFromAccountOrder(null), [...RAIL_BUILT_IN_PLACE_IDS]);
  assert.deepEqual(railPlacesFromAccountOrder(["search", "members", "chat", "tasks"]), ["chat", "activity", "members", "tasks", "artifacts", "computers", "apps", "assistant"]);
});

test("a stored list without Chat or Activity reads with the missing ones first; one that has them keeps their spots", () => {
  assert.deepEqual(withRailKeptPlaces(["tasks", "members"]), ["chat", "activity", "tasks", "members"]);
  assert.deepEqual(withRailKeptPlaces([]), ["chat", "activity"]);
  assert.deepEqual(withRailKeptPlaces(["tasks", "activity", "members", "chat"]), ["tasks", "activity", "members", "chat"]);
  assert.deepEqual(withRailKeptPlaces(["tasks", "activity"]), ["chat", "tasks", "activity"]);
});

test("place keys: the built-in ones (Chat and Activity included) and app:<uuid>, canonical lowercase; nothing else", () => {
  assert.equal(canonicalRailPlaceKey("tasks"), "tasks");
  assert.equal(canonicalRailPlaceKey("chat"), "chat");
  assert.equal(canonicalRailPlaceKey("activity"), "activity");
  assert.equal(canonicalRailPlaceKey(`app:${APP_ID.toUpperCase()}`), `app:${APP_ID}`);
  assert.equal(railAppPlaceClientId(`app:${APP_ID}`), APP_ID);
  for (const value of ["search", "Tasks", "Chat", "app:", "app:x", `app: ${APP_ID}`, APP_ID, 3, null]) {
    assert.equal(canonicalRailPlaceKey(value), null, String(value));
  }
  assert.equal(railAppPlaceClientId("tasks"), null);
});

test("phone-and-tablet keys: its built-ins (search included, code and assistant not) and app:<uuid>, canonical lowercase; the desktop parser unchanged", () => {
  assert.deepEqual([...RAIL_MOBILE_PLACE_IDS], ["chat", "activity", "tasks", "search", "artifacts", "members", "computers", "apps"]);
  assert.ok(RAIL_MOBILE_PLACE_IDS.every((id) => (RAIL_TAB_IDS as readonly string[]).includes(id)));
  for (const id of RAIL_MOBILE_PLACE_IDS) assert.equal(canonicalRailMobilePlaceKey(id), id);
  assert.equal(canonicalRailMobilePlaceKey(`app:${APP_ID.toUpperCase()}`), `app:${APP_ID}`);
  for (const value of ["code", "assistant", "Search", "app:x", APP_ID, 3, null]) {
    assert.equal(canonicalRailMobilePlaceKey(value), null, String(value));
  }
  assert.equal(canonicalRailPlaceKey("search"), null, "never on a desktop list");
});
