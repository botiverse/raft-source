import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialRuntimeFormV2Values, parseRuntimeFormV2 } from "@botiverse/raft-runtime-form";
import type { RuntimeFormV2Sources } from "@botiverse/raft-runtime-form";
import { applySuggestedRuntimeModel, withoutSuggestedRuntimeModel } from "../src/features/agent/suggestedRuntimeModel";

// A Create Agent card's suggestedModel / suggestedEffort (#triage:#822): set
// only where the chosen Computer + runtime offer them, the dialog's own
// default otherwise, never an error. Codex's real create form and sources:
// gpt-5.6-sol (default, efforts up to ultra), gpt-7-preview (low, medium,
// high, max; default high), gpt-6.2-sol (no effort list).

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../runtime-form/fixtures/${name}`, import.meta.url), "utf8")) as unknown;
const form = parseRuntimeFormV2(fixture("codex.form.v3.json"))!;
const sources = {
  model: fixture("codex.option-source.model.v3.json"),
  reasoningEffort: fixture("codex.option-source.reasoning-effort.v3.json"),
  speed: fixture("codex.option-source.speed.v3.json"),
  codexAccess: fixture("codex.option-source.codex-access.v3.json"),
} as RuntimeFormV2Sources;
const initial = initialRuntimeFormV2Values(form, sources);
const apply = (model?: string, effort?: string) => applySuggestedRuntimeModel(form, sources, initial, { model, effort });

test("the dialog's defaults without a suggestion", () => {
  assert.equal(initial.model, "gpt-5.6-sol");
  assert.equal(initial.reasoningEffort, "medium");
  assert.equal(applySuggestedRuntimeModel(form, sources, initial, undefined), initial);
});

test("an offered model is preselected, and an effort that model offers with it", () => {
  assert.deepEqual([apply("gpt-7-preview").model, apply("gpt-7-preview").reasoningEffort], ["gpt-7-preview", "high"], "the model's own default effort");
  assert.deepEqual([apply("gpt-7-preview", "max").model, apply("gpt-7-preview", "max").reasoningEffort], ["gpt-7-preview", "max"]);
});

test("an effort the model does not offer is dropped: the model's default stands", () => {
  const values = apply("gpt-7-preview", "ultra");
  assert.equal(values.model, "gpt-7-preview");
  assert.equal(values.reasoningEffort, "high");
});

test("a model the Computer + runtime don't list is not applied, though the field would take a typed id", () => {
  const values = apply("gpt-unknown-9");
  assert.equal(values.model, "gpt-5.6-sol");
  assert.equal(values.reasoningEffort, "medium");
});

test("an effort alone applies to the model the dialog starts on, if offered", () => {
  assert.deepEqual([apply(undefined, "low").model, apply(undefined, "low").reasoningEffort], ["gpt-5.6-sol", "low"]);
  assert.equal(apply(undefined, "minimal").reasoningEffort, "medium", "codex offers no minimal");
});

test("an unlisted model takes its effort with it: that effort was for that model", () => {
  assert.equal(apply("gpt-unknown-9", "ultra"), initial);
});

test("a listed model with no effort list takes the model; the effort has nowhere to go", () => {
  const values = apply("gpt-6.2-sol", "high");
  assert.equal(values.model, "gpt-6.2-sol");
  assert.notEqual(values.reasoningEffort, "high");
});

test("dropping the suggestion resets what it set, and keeps what the person changed", () => {
  const without = (values: typeof initial) => withoutSuggestedRuntimeModel(form, sources, values, { model: "gpt-7-preview", effort: "max" });
  const untouched = without(apply("gpt-7-preview", "max"));
  assert.deepEqual([untouched.model, untouched.reasoningEffort], ["gpt-5.6-sol", "medium"]);
  const personEffort = without({ ...apply("gpt-7-preview", "max"), reasoningEffort: "low" });
  assert.deepEqual([personEffort.model, personEffort.reasoningEffort], ["gpt-5.6-sol", "low"]);
  const personModel = without({ ...apply("gpt-7-preview", "max"), model: "gpt-6.2-sol" });
  assert.equal(personModel.model, "gpt-6.2-sol");
  const modelOnly = withoutSuggestedRuntimeModel(form, sources, apply("gpt-7-preview"), { model: "gpt-7-preview" });
  assert.deepEqual([modelOnly.model, modelOnly.reasoningEffort], ["gpt-5.6-sol", "medium"], "the suggested model's own default effort goes too");
});
