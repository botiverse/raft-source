import assert from "node:assert/strict";
import { test } from "vitest";
import { MachineIndexedAgentCache } from "./machineIndexedAgentCache";

type Entry = { id: string; machineId: string | null };
const ids = (cache: MachineIndexedAgentCache<Entry>, machineId: string) => [...cache.agentsOnMachine(machineId)].map((entry) => entry.id);

test("agentsOnMachine follows set, move, delete and clear", () => {
  const cache = new MachineIndexedAgentCache<Entry>();
  cache.set("a", { id: "a", machineId: "m1" });
  cache.set("b", { id: "b", machineId: "m2" });
  cache.set("c", { id: "c", machineId: "m1" });
  cache.set("d", { id: "d", machineId: null });
  assert.deepEqual(ids(cache, "m1"), ["a", "c"]);
  assert.deepEqual(ids(cache, "m2"), ["b"]);

  cache.set("a", { id: "a", machineId: "m2" });
  assert.deepEqual(ids(cache, "m1"), ["c"]);
  assert.deepEqual(ids(cache, "m2"), ["b", "a"]);

  cache.set("c", { id: "c", machineId: null });
  assert.deepEqual(ids(cache, "m1"), []);

  assert.equal(cache.delete("b"), true);
  assert.equal(cache.delete("missing"), false);
  assert.deepEqual(ids(cache, "m2"), ["a"]);
  assert.equal(cache.size, 3);

  cache.clear();
  assert.deepEqual(ids(cache, "m2"), []);
  assert.equal(cache.size, 0);
});

test("a machine changed in place is not reported for its old machine; set again re-indexes it", () => {
  const cache = new MachineIndexedAgentCache<Entry>();
  const entry = { id: "a", machineId: "m1" as string | null };
  cache.set("a", entry);
  entry.machineId = "m2";
  assert.deepEqual(ids(cache, "m1"), []);
  cache.set("a", entry);
  assert.deepEqual(ids(cache, "m2"), ["a"]);
});

test("still a Map: constructor entries, get/has and iteration", () => {
  const cache = new MachineIndexedAgentCache<Entry>([["a", { id: "a", machineId: "m1" }]]);
  assert.ok(cache instanceof Map);
  assert.equal(cache.get("a")?.machineId, "m1");
  assert.equal(cache.has("a"), true);
  assert.deepEqual([...cache.keys()], ["a"]);
  // Map's constructor runs set() before the index exists: index it on the next set.
  cache.set("a", cache.get("a")!);
  assert.deepEqual(ids(cache, "m1"), ["a"]);
});
