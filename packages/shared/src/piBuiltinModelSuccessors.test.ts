import assert from "node:assert/strict";
import removals from "./piBuiltinModels.removals.json" with { type: "json" };
import { PI_BUILTIN_PROVIDER_MODELS_GENERATED } from "./piBuiltinModels.generated";
import { builtInModelSuccessor } from "./piBuiltinModelSuccessors";

const presetIds = new Set(Object.values(PI_BUILTIN_PROVIDER_MODELS_GENERATED).flatMap((models) => models.map((model) => model.id)));

test("a retired Built-in preset id starts on its recorded successor, which is a current preset", () => {
  // Offered by Raft until the pi SDK 0.86.0 bump (#8026); agents saved with it failed every start.
  assert.equal(builtInModelSuccessor("deepseek/deepseek-v4-flash"), "deepseek/deepseek-flash");
  assert.ok(presetIds.has("deepseek/deepseek-flash"));
  assert.ok(!presetIds.has("deepseek/deepseek-v4-flash"), "still a preset: no successor needed");
});

test("only `replaced-by` removals have a successor", () => {
  assert.equal(builtInModelSuccessor("deepseek/deepseek-v4-pro"), null, "a current preset");
  assert.equal(builtInModelSuccessor("openrouter/deepseek/deepseek-r1"), null, "retired with no drop-in successor");
  assert.equal(builtInModelSuccessor("not/a-model"), null);
});

test("no recorded successor is a dead id: every `replaced-by` target is a current preset", () => {
  // The launch path resolves a successor through the same registry as any other
  // id (pi.ts:2405), so a recorded target that has itself been retired turns the
  // fallback into the failed start it was meant to prevent. A later bump removed
  // openrouter/inclusionai/ling-3.0-flash-sante, which an earlier entry named.
  const dead = (removals.removed as ReadonlyArray<{ id: string; disposition: string; replacement?: string }>)
    .filter((removal) => removal.disposition === "replaced-by")
    .filter((removal) => !removal.replacement || !presetIds.has(removal.replacement))
    .map((removal) => removal.id);
  assert.deepEqual(dead, [], "these removed ids point at a successor that is no longer a preset");
});
