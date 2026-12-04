import assert from "node:assert/strict";
import {
  moveSidebarItemToCustomSection,
  moveSidebarItemToCustomSectionAtPosition,
  normalizeSidebarSectionOrder,
  removeSidebarItemPlacement,
  reorderSidebarSectionOrder,
  sidebarBulkMoveUndoUpdate,
  sidebarBulkMoveUpdate,
  sidebarItemSectionKey,
  sidebarMoveToHomeUpdate,
} from "../src/store/sidebarSections";

test("sidebar sections preserve user ordering and append missing sections once", () => {
  const sections = [
    { id: "project", name: "Project", emoji: null, sortMode: "manual" as const },
    { id: "customers", name: "Customers", emoji: "C", sortMode: "az" as const },
  ];
  assert.deepEqual(
    normalizeSidebarSectionOrder(["project", "system:pinned", "project", "missing"], sections),
    ["project", "system:pinned", "system:joint", "system:channels", "system:dms", "customers"],
  );
});

test("section reorder moves system and custom sections through one ordered list", () => {
  const order = ["system:pinned", "project", "system:joint", "system:channels", "system:dms"];
  assert.deepEqual(
    reorderSidebarSectionOrder(order, "system:dms", "project"),
    ["system:pinned", "system:dms", "project", "system:joint", "system:channels"],
  );
  assert.equal(reorderSidebarSectionOrder(order, "missing", "project"), order);
});

test("moving a sidebar item gives it one exclusive custom placement", () => {
  const seeded = [
    { kind: "channel" as const, id: "channel-a", sectionId: "alpha", position: 0 },
    { kind: "channel" as const, id: "channel-b", sectionId: "beta", position: 0 },
  ];
  assert.deepEqual(
    moveSidebarItemToCustomSection(seeded, { kind: "channel", id: "channel-a" }, "beta"),
    [
      { kind: "channel", id: "channel-b", sectionId: "beta", position: 0 },
      { kind: "channel", id: "channel-a", sectionId: "beta", position: 1 },
    ],
  );
});

test("moving between sections inserts at the requested position and reindexes the destination", () => {
  const seeded = [
    { kind: "channel" as const, id: "channel-a", sectionId: "alpha", position: 0 },
    { kind: "channel" as const, id: "channel-b", sectionId: "beta", position: 4 },
    { kind: "agent" as const, id: "agent-c", sectionId: "beta", position: 9 },
  ];
  assert.deepEqual(
    moveSidebarItemToCustomSectionAtPosition(
      seeded,
      { kind: "channel", id: "channel-a" },
      "beta",
      1,
    ),
    [
      { kind: "channel", id: "channel-b", sectionId: "beta", position: 0 },
      { kind: "channel", id: "channel-a", sectionId: "beta", position: 1 },
      { kind: "agent", id: "agent-c", sectionId: "beta", position: 2 },
    ],
  );
});

test("custom section insertion clamps before the first and after the last item", () => {
  const seeded = [
    { kind: "channel" as const, id: "channel-a", sectionId: "alpha", position: 0 },
    { kind: "channel" as const, id: "channel-b", sectionId: "beta", position: 0 },
  ];
  assert.deepEqual(
    moveSidebarItemToCustomSectionAtPosition(
      seeded,
      { kind: "channel", id: "channel-a" },
      "beta",
      -5,
    ).map((placement) => placement.id),
    ["channel-a", "channel-b"],
  );
  assert.deepEqual(
    moveSidebarItemToCustomSectionAtPosition(
      seeded,
      { kind: "channel", id: "channel-a" },
      "beta",
      Number.POSITIVE_INFINITY,
    ).map((placement) => placement.id),
    ["channel-b", "channel-a"],
  );
});

test("removing a custom placement leaves fallback projection to the caller", () => {
  const placements = [{ kind: "agent" as const, id: "agent-a", sectionId: "project", position: 0 }];
  assert.deepEqual(removeSidebarItemPlacement(placements, { kind: "agent", id: "agent-a" }), []);
});

test("removing an item without a custom placement preserves the placement snapshot", () => {
  const placements = [{ kind: "channel" as const, id: "channel-a", sectionId: "project", position: 0 }];

  assert.equal(
    removeSidebarItemPlacement(placements, { kind: "agent", id: "agent-without-placement" }),
    placements,
  );
});

test("the section a row is shown in: Pinned wins over a placement; a placement in a deleted section is home", () => {
  const customSections = [{ id: "project", name: "Project", emoji: null, sortMode: "manual" as const }];
  const key = (pinned: boolean, placementSectionId: string | null) => sidebarItemSectionKey({ pinned, placementSectionId, customSections, homeKey: "system:channels" });
  assert.equal(key(true, "project"), "system:pinned");
  assert.equal(key(false, "project"), "project");
  assert.equal(key(false, "deleted"), "system:channels");
  assert.equal(key(false, null), "system:channels");
});

test("moving a row home unpins it and drops its placement; already home writes nothing", () => {
  const item = { kind: "channel" as const, id: "c1" };
  const other = { kind: "channel" as const, id: "c2" };
  const state = {
    pinned: [item, other],
    sectionPlacements: [{ ...item, sectionId: "project", position: 0 }, { ...other, sectionId: "project", position: 1 }],
  };
  const update = sidebarMoveToHomeUpdate(state, item, item);
  assert.deepEqual(update.pinned, [other]);
  assert.deepEqual(update.sectionPlacements?.map((placement) => placement.id), ["c2"]);
  assert.deepEqual(sidebarMoveToHomeUpdate({ pinned: [], sectionPlacements: [] }, item, item), {});
});

// Moving several rows at once (the sidebar's multi-select mode, task #376).
const bulkChannel = (id: string) => ({ key: `channel:${id}`, item: { kind: "channel" as const, id }, ref: { kind: "channel" as const, id } });
const bulkDm = (id: string, humanId: string) => ({ key: `channel:${id}`, item: { kind: "channel" as const, id }, ref: { kind: "human" as const, id: humanId } });
const bulkLounge = (id: string) => ({ key: `channel:${id}`, item: null, ref: { kind: "channel" as const, id } });
const BULK_STATE = {
  pinned: [{ kind: "channel" as const, id: "pinned-a" }, { kind: "channel" as const, id: "pinned-b" }, { kind: "human" as const, id: "user-1" }],
  sectionPlacements: [
    { kind: "channel" as const, id: "gtm-a", sectionId: "gtm", position: 0 },
    { kind: "channel" as const, id: "gtm-b", sectionId: "gtm", position: 1 },
    { kind: "channel" as const, id: "infra-a", sectionId: "infra", position: 0 },
  ],
};
const placementsOf = (placements: { id: string; sectionId: string; position: number }[], sectionId: string) => placements
  .filter((placement) => placement.sectionId === sectionId)
  .sort((a, b) => a.position - b.position)
  .map((placement) => placement.id);

test("a bulk move into a custom section places the rows last in their order, unpins them, and skips what it can't take", () => {
  const entries = [bulkChannel("pinned-a"), bulkChannel("home-1"), bulkChannel("infra-a"), bulkChannel("gtm-b"), bulkDm("dm-1", "user-1"), bulkLounge("lounge-1")];
  const result = sidebarBulkMoveUpdate(BULK_STATE, entries, { kind: "custom", sectionId: "gtm" });
  assert.deepEqual(result.moved, ["channel:pinned-a", "channel:home-1", "channel:infra-a", "channel:dm-1"]);
  assert.deepEqual(result.skipped, ["channel:lounge-1"], "an Agent Lounge goes in no custom section");
  assert.deepEqual(placementsOf(result.update.sectionPlacements!, "gtm"), ["gtm-a", "gtm-b", "pinned-a", "home-1", "infra-a", "dm-1"], "gtm-b was there already and keeps its place");
  assert.deepEqual(placementsOf(result.update.sectionPlacements!, "infra"), []);
  assert.deepEqual(result.update.pinned, [{ kind: "channel", id: "pinned-b" }], "the moved rows' pins are gone, the DM's by its person");
  assert.equal(result.undo.length, 4, "one undo entry per moved row");
});

test("a bulk move to Pinned pins the rest of a mix; to home drops placements and pins; a row already there is not moved", () => {
  const pin = sidebarBulkMoveUpdate(BULK_STATE, [bulkChannel("pinned-a"), bulkChannel("gtm-a"), bulkChannel("home-1"), bulkLounge("lounge-1")], { kind: "pinned" });
  assert.deepEqual(pin.moved, ["channel:gtm-a", "channel:home-1", "channel:lounge-1"]);
  assert.deepEqual(pin.skipped, []);
  assert.deepEqual(pin.update.pinned!.map((ref) => ref.id), ["pinned-a", "pinned-b", "user-1", "gtm-a", "home-1", "lounge-1"]);
  assert.deepEqual(placementsOf(pin.update.sectionPlacements!, "gtm"), ["gtm-b"]);

  const home = sidebarBulkMoveUpdate(BULK_STATE, [bulkChannel("pinned-a"), bulkChannel("gtm-a"), bulkChannel("home-1"), bulkDm("dm-1", "user-1")], { kind: "home" });
  assert.deepEqual(home.moved, ["channel:pinned-a", "channel:gtm-a", "channel:dm-1"], "a channel in Channels and a DM in Direct messages each go to their own");
  assert.deepEqual(home.update.pinned, [{ kind: "channel", id: "pinned-b" }]);
  assert.deepEqual(placementsOf(home.update.sectionPlacements!, "gtm"), ["gtm-b"]);

  const nothing = sidebarBulkMoveUpdate(BULK_STATE, [bulkChannel("gtm-a"), bulkChannel("gtm-b")], { kind: "custom", sectionId: "gtm" });
  assert.deepEqual(nothing.moved, []);
  assert.deepEqual(nothing.update, {}, "every row is there already: nothing to write");
});

test("a bulk move drops a DM's legacy channel pin, as the single-row move does", () => {
  const state = { pinned: [{ kind: "channel" as const, id: "dm-1" }], sectionPlacements: [] };
  const result = sidebarBulkMoveUpdate(state, [{ ...bulkDm("dm-1", "user-1"), staleRef: { kind: "channel" as const, id: "dm-1" } }], { kind: "custom", sectionId: "gtm" });
  assert.deepEqual(result.update.pinned, []);
});

test("Undo of a bulk move puts every moved row back in its place, and leaves the rest as it is now", () => {
  const entries = [bulkChannel("pinned-a"), bulkChannel("home-1"), bulkChannel("gtm-a"), bulkChannel("infra-a"), bulkDm("dm-1", "user-1")];
  const result = sidebarBulkMoveUpdate(BULK_STATE, entries, { kind: "custom", sectionId: "infra" });
  assert.deepEqual(result.undo, [
    { item: { kind: "channel", id: "pinned-a" }, ref: { kind: "channel", id: "pinned-a" }, placement: null, pinnedIndex: 0 },
    { item: { kind: "channel", id: "home-1" }, ref: { kind: "channel", id: "home-1" }, placement: null, pinnedIndex: null },
    { item: { kind: "channel", id: "gtm-a" }, ref: { kind: "channel", id: "gtm-a" }, placement: { sectionId: "gtm", position: 0 }, pinnedIndex: null },
    { item: { kind: "channel", id: "dm-1" }, ref: { kind: "human", id: "user-1" }, placement: null, pinnedIndex: 2 },
  ], "the payload: where each moved row was (infra-a did not move)");
  const after = { pinned: result.update.pinned!, sectionPlacements: result.update.sectionPlacements! };

  const undone = sidebarBulkMoveUndoUpdate(after, result.undo);
  assert.deepEqual(undone.pinned, BULK_STATE.pinned, "pins back in their order");
  assert.deepEqual(placementsOf(undone.sectionPlacements, "gtm"), ["gtm-a", "gtm-b"], "back first in its section");
  assert.deepEqual(placementsOf(undone.sectionPlacements, "infra"), ["infra-a"]);

  // Something else changed before Undo: it stays.
  const since = {
    pinned: [...after.pinned, { kind: "channel" as const, id: "later-pin" }],
    sectionPlacements: [...after.sectionPlacements, { kind: "channel" as const, id: "later", sectionId: "gtm", position: 1 }],
  };
  const undoneLater = sidebarBulkMoveUndoUpdate(since, result.undo);
  assert.deepEqual(undoneLater.pinned.map((ref) => ref.id), ["pinned-a", "pinned-b", "user-1", "later-pin"]);
  assert.deepEqual(placementsOf(undoneLater.sectionPlacements, "gtm"), ["gtm-a", "gtm-b", "later"]);
  assert.deepEqual(placementsOf(undoneLater.sectionPlacements, "infra"), ["infra-a"]);
});

test("Undo of a bulk move puts a row back by its rank where its section's positions have gaps", () => {
  // "s" once held a(0), b(1), c(2), d(3); a was moved out, leaving b(1), c(2), d(3).
  const state = {
    pinned: [],
    sectionPlacements: [
      { kind: "channel" as const, id: "b", sectionId: "s", position: 1 },
      { kind: "channel" as const, id: "c", sectionId: "s", position: 2 },
      { kind: "channel" as const, id: "d", sectionId: "s", position: 3 },
    ],
  };
  const entry = (id: string) => ({ key: `channel:${id}`, item: { kind: "channel" as const, id }, ref: { kind: "channel" as const, id } });
  const order = (placements: typeof state.sectionPlacements) => placements.filter((p) => p.sectionId === "s").sort((x, y) => x.position - y.position).map((p) => p.id);

  const one = sidebarBulkMoveUpdate(state, [entry("b")], { kind: "pinned" });
  const afterOne = { pinned: one.update.pinned ?? state.pinned, sectionPlacements: one.update.sectionPlacements ?? state.sectionPlacements };
  assert.deepEqual(order(afterOne.sectionPlacements), ["c", "d"]);
  assert.deepEqual(order(sidebarBulkMoveUndoUpdate(afterOne, one.undo).sectionPlacements), ["b", "c", "d"], "first again, not second");

  const two = sidebarBulkMoveUpdate(state, [entry("b"), entry("d")], { kind: "home" });
  const afterTwo = { pinned: two.update.pinned ?? state.pinned, sectionPlacements: two.update.sectionPlacements ?? state.sectionPlacements };
  assert.deepEqual(order(afterTwo.sectionPlacements), ["c"]);
  assert.deepEqual(order(sidebarBulkMoveUndoUpdate(afterTwo, two.undo).sectionPlacements), ["b", "c", "d"]);
});
