import assert from "node:assert/strict";
import { DAEMON_CAPABILITY_CODEX_ACCESS_V1, type RuntimeConfig } from "@botiverse/raft-shared";
import { CODEX_ACCESS_UNAVAILABLE_REFUSAL, codexAccessMoveRefusal, codexAccessSaveRefusal } from "./codexAccessGate";
import { buildRuntimeFormV2EditBody, withCodexAccessVisibility } from "./runtimeFormV2Registry";

const codex = (codexAccess?: "auto" | "inherit") => ({
  version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-5.5" }, mode: { kind: "default" }, reasoningEffort: null, envVars: null,
  ...(codexAccess ? { codexAccess } : {}),
}) as RuntimeConfig;
const flag = (on: boolean) => async () => on;
const reader = (capable: boolean | null) => ({
  machineCapabilityIfKnown: async (_machineId: string, capability: string) => (capability === DAEMON_CAPABILITY_CODEX_ACCESS_V1 ? capable : null),
});

test("task #113: saving a Codex access choice needs a Computer that advertises codex-access:v1", async () => {
  assert.equal(await codexAccessSaveRefusal(reader(false), "m", codex(), codex("auto"), flag(true)), null, "All Access always saves");
  assert.equal(await codexAccessSaveRefusal(reader(true), "m", codex("auto"), null, flag(true)), null);
  assert.equal((await codexAccessSaveRefusal(reader(false), "m", codex("auto"), codex("auto"), flag(true)))?.code, "codex_access_upgrade_required");
  assert.equal((await codexAccessSaveRefusal(reader(null), "m", codex("inherit"), codex("auto"), flag(true)))?.code, "codex_access_computer_unreachable");
  assert.equal(await codexAccessSaveRefusal(reader(null), "m", codex("auto"), codex("auto"), flag(true)), null, "an unreachable Computer keeps an unchanged choice editable");
  assert.equal((await codexAccessSaveRefusal(reader(true), null, codex("auto"), null, flag(true)))?.code, "codex_access_computer_required");
});

test("task #113: with codex_access_v0 off, only a new or changed choice is refused (keeping or clearing it saves)", async () => {
  const asked: string[] = [];
  const off = async () => { asked.push("flag"); return false; };
  assert.equal((await codexAccessSaveRefusal(reader(true), "m", codex("auto"), null, off))?.code, "codex_access_unavailable");
  assert.equal((await codexAccessSaveRefusal(reader(true), "m", codex("inherit"), codex("auto"), off))?.code, "codex_access_unavailable");
  assert.equal(CODEX_ACCESS_UNAVAILABLE_REFUSAL.error, "This Codex access choice isn't available on this server yet.");
  asked.length = 0;
  assert.equal(await codexAccessSaveRefusal(reader(true), "m", codex("auto"), codex("auto"), off), null, "an unchanged stored choice keeps saving");
  assert.equal(await codexAccessSaveRefusal(reader(false), "m", codex(), codex("auto"), off), null, "clearing to All Access saves");
  assert.deepEqual(asked, [], "the flag is read only for a new or changed choice");
  assert.equal((await codexAccessSaveRefusal(reader(false), "m", codex("auto"), codex("auto"), off))?.code, "codex_access_upgrade_required", "capability checks still apply");
});

test("task #113: withCodexAccessVisibility strips the Access field only when hidden", () => {
  const edit = buildRuntimeFormV2EditBody("codex", codex("auto"))!;
  assert.ok(edit.dataSchema.properties.codexAccess, "the codex form has the field");
  assert.equal(withCodexAccessVisibility(edit, true), edit);
  const hidden = withCodexAccessVisibility(edit, false);
  assert.equal(hidden.dataSchema.properties.codexAccess, undefined);
  assert.ok(!(hidden.dataSchema.required ?? []).includes("codexAccess"));
  assert.ok(!(hidden.uiSchema?.order ?? []).includes("codexAccess"));
  assert.equal(hidden.uiSchema?.localization?.codexAccess, undefined);
  assert.equal(hidden.optionSources?.codexAccess, undefined);
  assert.equal((hidden as { values?: Record<string, unknown> }).values?.codexAccess, undefined);
  assert.ok(!JSON.stringify(hidden).includes("codexAccess"), "no trace of the field");
  assert.ok(edit.dataSchema.properties.codexAccess, "the input is not changed");
});

test("task #113: moving an agent with a Codex access choice fails closed unless the target advertises codex-access:v1", async () => {
  assert.equal(await codexAccessMoveRefusal(reader(null), "t", codex()), null);
  assert.equal(await codexAccessMoveRefusal(reader(true), "t", codex("auto")), null);
  assert.equal((await codexAccessMoveRefusal(reader(false), "t", codex("auto")))?.code, "codex_access_upgrade_required");
  assert.equal((await codexAccessMoveRefusal(reader(null), "t", codex("inherit")))?.code, "codex_access_upgrade_required");
  assert.equal((await codexAccessMoveRefusal(undefined, "t", codex("inherit")))?.code, "codex_access_upgrade_required");
});
