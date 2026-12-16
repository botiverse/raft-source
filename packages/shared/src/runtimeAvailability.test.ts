import assert from "node:assert/strict";
import {
  getCreatableRuntimeOptions,
  getExistingAgentRuntimeOptions,
  getMachineRuntimeDisplayOptions,
  getSetupRuntimeOptions,
  isRuntimeDeprecated,
  isRuntimeExperimental,
  isRuntimeRetired,
  formatRetiredRuntimeAgentLine,
  RETIRED_RUNTIME_IDS,
  retiredRuntimeNeedsComputerUpdate,
  RUNTIMES,
  runtimeAvailabilitySuffix,
  type RuntimeInfo,
} from "./index";

const builtin = RUNTIMES.find((r) => r.id === "builtin")!;
const kimiSdk = RUNTIMES.find((r) => r.id === "kimi-sdk")!;
const claude = RUNTIMES.find((r) => r.id === "claude")!;
const grok = RUNTIMES.find((r) => r.id === "grok")!;
const kimiCli = RUNTIMES.find((r) => r.id === "kimi")!;

test("in-process runtimes are Built-in Pi and Kimi Code (no CLI binary)", () => {
  assert.equal(builtin.displayName, "Built-in Pi");
  assert.equal(builtin.binary, "");
  assert.equal(kimiSdk.binary, "");
  assert.notEqual(claude.binary, "");
  assert.notEqual(kimiCli.binary, "");
});

test("Grok Build and Built-in Pi follow Claude Code and Codex CLI in picker order", () => {
  assert.deepEqual(RUNTIMES.slice(0, 4).map((runtime) => runtime.displayName), [
    "Claude Code",
    "Codex CLI",
    "Grok Build",
    "Built-in Pi",
  ]);
});

test("an unreported in-process runtime says '(update computer)', not '(not installed)'", () => {
  // The reported bug: machine on an old daemon (e.g. 0.63.7) that doesn't report
  // `builtin` showed "Built-in Pi (not installed)". There is nothing to install for
  // an in-process runtime — the computer/daemon just predates it, so prompt an
  // update. Gating is unchanged (it stays unavailable/disabled); only the wording.
  for (const r of [builtin, kimiSdk]) {
    assert.deepEqual(runtimeAvailabilitySuffix(r, []), { kind: "updateComputer" }, `${r.id} unreported → update-computer`);
    assert.deepEqual(runtimeAvailabilitySuffix(r, ["claude"]), { kind: "updateComputer" });
    // ...and no suffix once the daemon reports it.
    assert.deepEqual(runtimeAvailabilitySuffix(r, [r.id]), { kind: "none" });
  }
});

test("the observed machine asymmetry: machine.runtimes has kimi-sdk but not builtin", () => {
  // xxchan's 0.63.7 machine: daemon reported kimi-sdk but not builtin.
  const machineRuntimes = ["kimi-sdk", "claude"];
  assert.deepEqual(runtimeAvailabilitySuffix(builtin, machineRuntimes), { kind: "updateComputer" });
  assert.deepEqual(runtimeAvailabilitySuffix(kimiSdk, machineRuntimes), { kind: "none" }); // reported → available
  assert.deepEqual(runtimeAvailabilitySuffix(claude, machineRuntimes), { kind: "none" }); // reported → available
});

test("local CLI runtimes still say '(not installed)' when undetected", () => {
  for (const r of [claude, grok, kimiCli]) {
    assert.deepEqual(runtimeAvailabilitySuffix(r, []), { kind: "notInstalled" }, `${r.id} undetected → not-installed`);
    assert.deepEqual(runtimeAvailabilitySuffix(r, [r.id]), { kind: "none" });
  }
});

test("unsupported runtimes say '(coming soon)' regardless of binary/report", () => {
  const comingSoonInProcess: RuntimeInfo = { id: "future-inproc", displayName: "Future", abbreviation: "FI", binary: "", supported: false };
  const comingSoonCli: RuntimeInfo = { id: "future-cli", displayName: "Future CLI", abbreviation: "FC", binary: "future", supported: false };
  assert.deepEqual(runtimeAvailabilitySuffix(comingSoonInProcess, []), { kind: "comingSoon" });
  assert.deepEqual(runtimeAvailabilitySuffix(comingSoonCli, []), { kind: "comingSoon" });
});

test("deprecated runtimes stay known but are hidden from new/setup/display option helpers", () => {
  assert.deepEqual(RUNTIMES.filter((runtime) => runtime.deprecated).map((runtime) => runtime.id), ["kimi", "copilot", "gemini", "pi-sdk"]);
  assert.deepEqual(getCreatableRuntimeOptions().filter((runtime) => runtime.deprecated).map((runtime) => runtime.id), []);
  assert.deepEqual(getSetupRuntimeOptions().filter((runtime) => runtime.deprecated).map((runtime) => runtime.id), []);
  assert.deepEqual(getMachineRuntimeDisplayOptions().filter((runtime) => runtime.deprecated).map((runtime) => runtime.id), []);

  assert.equal(getExistingAgentRuntimeOptions("claude").some((runtime) => runtime.id === "gemini"), false);
  assert.equal(getExistingAgentRuntimeOptions("gemini").some((runtime) => runtime.id === "gemini"), true);
  assert.equal(getExistingAgentRuntimeOptions("claude").some((runtime) => runtime.id === "pi-sdk"), false);
  assert.equal(getExistingAgentRuntimeOptions("pi-sdk").some((runtime) => runtime.id === "pi-sdk"), true);
});

test("Antigravity is not deprecated: offered for new agents, switches, setup and display", () => {
  assert.equal(isRuntimeDeprecated("antigravity"), false);
  assert.equal(getCreatableRuntimeOptions().some((runtime) => runtime.id === "antigravity"), true);
  assert.equal(getSetupRuntimeOptions().some((runtime) => runtime.id === "antigravity"), true);
  assert.equal(getMachineRuntimeDisplayOptions().some((runtime) => runtime.id === "antigravity"), true);
  assert.equal(getExistingAgentRuntimeOptions("claude").some((runtime) => runtime.id === "antigravity"), true);
});

for (const runtimeId of ["copilot"]) {
  test(`${runtimeId} remains available only to agents already using it`, () => {
    assert.equal(isRuntimeDeprecated(runtimeId), true);
    assert.equal(getCreatableRuntimeOptions().some((runtime) => runtime.id === runtimeId), false);
    assert.equal(getSetupRuntimeOptions().some((runtime) => runtime.id === runtimeId), false);
    assert.equal(getMachineRuntimeDisplayOptions().some((runtime) => runtime.id === runtimeId), false);
    assert.equal(getExistingAgentRuntimeOptions("claude").some((runtime) => runtime.id === runtimeId), false);
    assert.equal(getExistingAgentRuntimeOptions(runtimeId).some((runtime) => runtime.id === runtimeId && runtime.supported), true);
  });
}

test("Antigravity CLI, Qwen Code, Qoder, DeepSeek Harness, Bottega, Muse Code, Devin CLI and MiniMax Code are experimental; no other runtime is", () => {
  assert.deepEqual(RUNTIMES.filter((runtime) => isRuntimeExperimental(runtime.id)).map((runtime) => runtime.id).sort(), ["antigravity", "bottega", "devin", "dsh", "minimax-code", "muse", "qoder", "qwen"]);
  // Flag-gated default-off runtimes stay out of the bundled Computer-page fallback while the server catalog loads.
  assert.deepEqual(RUNTIMES.filter((runtime) => runtime.flagGated).map((runtime) => runtime.id).sort(), ["bottega", "devin", "minimax-code", "muse"]);
  assert.equal(getMachineRuntimeDisplayOptions().some((runtime) => runtime.flagGated), false);
});

test("retired runtimes are exactly the old Kimi CLI, Gemini CLI and Copilot CLI, each also deprecated; Kimi Code is not retired", () => {
  assert.deepEqual([...RETIRED_RUNTIME_IDS], ["kimi", "gemini", "copilot"]);
  for (const id of RETIRED_RUNTIME_IDS) {
    assert.equal(isRuntimeRetired(id), true, id);
    assert.equal(isRuntimeDeprecated(id), true, `${id} is deprecated too`);
  }
  for (const runtime of RUNTIMES.filter((r) => !(RETIRED_RUNTIME_IDS as readonly string[]).includes(r.id))) {
    assert.equal(isRuntimeRetired(runtime.id), false, runtime.id);
  }
  assert.equal(isRuntimeRetired(null), false);
  assert.equal(isRuntimeRetired(undefined), false);
});

test("the line another agent reads about a retired-runtime agent", () => {
  assert.equal(
    formatRetiredRuntimeAgentLine("scout", "Gemini CLI"),
    "@scout can't start: Gemini CLI is no longer supported. Its owner has to switch its runtime; until then, what you send waits unread.",
  );
});

test("update the Computer first only when it is too old for the suggested replacement (Kimi Code), as the pickers' (update computer) says", () => {
  // A Computer that reports no Kimi Code predates it (in-process: every Computer that has it reports it).
  assert.equal(retiredRuntimeNeedsComputerUpdate("kimi", ["kimi", "claude"]), true);
  assert.equal(retiredRuntimeNeedsComputerUpdate("kimi", ["kimi", "kimi-sdk"]), false);
  // Antigravity not reported may just not be installed: never "too old".
  assert.equal(retiredRuntimeNeedsComputerUpdate("gemini", ["gemini"]), false);
  // No suggested replacement, no Computer, or no report: not decided.
  assert.equal(retiredRuntimeNeedsComputerUpdate("copilot", ["copilot"]), false);
  assert.equal(retiredRuntimeNeedsComputerUpdate("kimi", null), false);
  assert.equal(retiredRuntimeNeedsComputerUpdate("kimi", undefined), false);
});
