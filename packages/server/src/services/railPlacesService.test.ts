import assert from "node:assert/strict";
import { test } from "vitest";
import { parseRailPlacesInput } from "./railPlacesService";

test("a places write from an older bundle drops a retired place (Raft Code's `code`) instead of refusing the list", () => {
  assert.deepEqual(parseRailPlacesInput(["chat", "code", "tasks"]), { ok: true, keys: ["chat", "tasks"] });
  assert.equal((parseRailPlacesInput(["tasks", "wiki"]) as { ok: false; refusal: { code: string } }).refusal.code, "rail_place_unknown");
});
