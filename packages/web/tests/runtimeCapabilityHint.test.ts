import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { RUNTIME_RAFT_CAPABILITIES, RUNTIMES } from "@botiverse/raft-shared";
import { mergedMessages } from "../src/i18n/messages";
import { deprecatedRuntimeWarningId, isAntigravityOrchestratorModel, isLimitedRuntime, runtimeCapabilityHintId, runtimeModelHintId, runtimePickerGuidance } from "../src/utils/runtimeCapabilityHint";
import { flatRuntimePickerOptions, groupRuntimePickerRows } from "../src/components/agent/runtimePickerOptions";

const intl = createIntl({ locale: "en", messages: mergedMessages("en") });
const formatMessage = intl.formatMessage as Parameters<typeof runtimePickerGuidance>[2];

// Every runtime a picker offers, and what it says beside the name (cindyz, #triage:#524).
const EXPECTED: Record<string, { recommended: true } | { limited?: true; hint: string } | Record<string, never>> = {
  claude: { recommended: true },
  codex: { recommended: true },
  "kimi-sdk": {},
  pi: { hint: "runtime.capabilityHint.noSubagents" },
  builtin: { hint: "runtime.capabilityHint.noSubagents" },
  qoder: { hint: "runtime.capabilityHint.compactionUnreported" },
  grok: { hint: "runtime.capabilityHint.noSubagentsCompactionUnreported" },
  antigravity: { hint: "runtime.capabilityHint.noSubagentsCompactionUnreported" },
  qwen: { limited: true, hint: "runtime.capabilityHint.noSteeringCompactionUnreported" },
  cursor: { limited: true, hint: "runtime.capabilityHint.noSteeringNoSubagents" },
  opencode: { limited: true, hint: "runtime.capabilityHint.noSteeringNoSubagentsCompactionUnreported" },
  dsh: {},
  bottega: { hint: "runtime.capabilityHint.noSubagentsCompactionUnreported" },
  muse: { hint: "runtime.capabilityHint.compactionUnreported" },
  devin: { hint: "runtime.capabilityHint.noSubagentsCompactionUnreported" },
  "minimax-code": { limited: true, hint: "runtime.capabilityHint.noSteeringNoSubagentsCompactionUnreported" },
};

test("every non-deprecated runtime gets Recommended, or Limited and/or its expected hint, or nothing", () => {
  const offered = RUNTIMES.filter((runtime) => runtime.supported && !runtime.deprecated).map((runtime) => runtime.id);
  // A new runtime needs a line here, and copy if it lacks a capability.
  assert.deepEqual([...offered].sort(), Object.keys(EXPECTED).sort());
  for (const id of offered) {
    const expected = EXPECTED[id]!;
    const hintId = "hint" in expected ? expected.hint : null;
    if (!("recommended" in expected)) assert.equal(runtimeCapabilityHintId(id), hintId, id);
    const guidance = runtimePickerGuidance(id, false, formatMessage);
    assert.deepEqual(
      guidance,
      "recommended" in expected
        ? { recommended: true }
        : {
            ...("limited" in expected ? { limited: true } : {}),
            ...(hintId ? { hint: formatMessage({ id: hintId as never }) } : {}),
          },
      id,
    );
  }
});

test("Limited is exactly the runtimes without mid-turn steering; never a recommended one, nor one Raft doesn't know", () => {
  const limited = Object.keys(RUNTIME_RAFT_CAPABILITIES).filter((id) => isLimitedRuntime(id)).sort();
  assert.deepEqual(limited, ["copilot", "cursor", "gemini", "minimax-code", "opencode", "qwen"]);
  assert.equal(isLimitedRuntime("claude"), false);
  assert.equal(isLimitedRuntime("codex"), false);
  assert.equal(isLimitedRuntime("no-such-runtime"), false);
  assert.equal(isLimitedRuntime(""), false);
  assert.equal(runtimePickerGuidance("cursor", false, formatMessage).limited, true);
  assert.equal(runtimePickerGuidance("claude", false, formatMessage).limited, undefined);
  assert.equal(formatMessage({ id: "runtime.picker.limited" }), "Limited");
});

test("the hints are the approved English copy", () => {
  assert.equal(
    runtimePickerGuidance("cursor", false, formatMessage).hint,
    "Can't be redirected mid-task, and slower on complex tasks.",
  );
  assert.equal(
    runtimePickerGuidance("pi", false, formatMessage).hint,
    "Slower on complex tasks.",
  );
});

test("a runtime the server lists as deprecated keeps its deprecated label alone", () => {
  assert.deepEqual(runtimePickerGuidance("cursor", true, formatMessage), {});
  assert.deepEqual(runtimePickerGuidance("claude", true, formatMessage), {});
  assert.deepEqual(runtimePickerGuidance("copilot", true, formatMessage), {}, "no Limited either");
});

test("Pi (Legacy SDK) says it still runs and how to move to Pi or Built-in Pi (cs87, #triage:#793)", () => {
  const guidance = runtimePickerGuidance("pi-sdk", true, formatMessage, RUNTIME_RAFT_CAPABILITIES["pi-sdk"]);
  assert.deepEqual(Object.keys(guidance), ["hint"], "a hint only: no Recommended or Limited badge");
  assert.equal(guidance.hint, formatMessage({ id: "runtime.deprecatedHint.piSdk" }));
  for (const words of ["still runs", "pi CLI (v1.4.0 or later)", "Computer page", "npm install -g @earendil-works/pi-coding-agent", "Built-in Pi"]) {
    assert.ok(guidance.hint?.includes(words), words);
  }
  assert.notEqual(
    runtimePickerGuidance("pi-sdk", false, formatMessage, RUNTIME_RAFT_CAPABILITIES["pi-sdk"]).hint,
    guidance.hint,
    "only where the server lists it as deprecated",
  );

  assert.equal(deprecatedRuntimeWarningId("pi-sdk"), "agent.detail.piSdkRuntimeWarning");
  const warning = formatMessage({ id: deprecatedRuntimeWarningId("pi-sdk") });
  // One sentence (cindyz, cs87): it still works, and where to move.
  assert.equal(warning, "Legacy runtime. It still works. To move off it, switch to Built-in Pi or Pi.");
  assert.equal(deprecatedRuntimeWarningId("cursor"), "agent.detail.deprecatedRuntimeWarning", "other deprecated runtimes keep the generic warning");
});

test("picker options carry Recommended, Limited and the hint (for the field's description, not the option's) in grouped and flat lists", () => {
  const rows = [
    { value: "claude", label: "Claude Code", disabled: false, capabilityStatus: "available" as const, ...runtimePickerGuidance("claude", false, formatMessage) },
    { value: "cursor", label: "Cursor", disabled: false, capabilityStatus: "available" as const, ...runtimePickerGuidance("cursor", false, formatMessage) },
  ];
  const cursorHint = runtimePickerGuidance("cursor", false, formatMessage).hint;
  for (const options of [groupRuntimePickerRows(rows, { showAll: false, selectedValue: "claude", formatMessage }).options, flatRuntimePickerOptions(rows)]) {
    assert.deepEqual(options.map((option) => [option.value, option.recommended ?? false, option.limited ?? false, option.hint, option.description]), [
      ["claude", true, false, undefined, undefined],
      ["cursor", false, true, cursorHint, undefined],
    ]);
  }
});

test("#proj-runtime:#94: live raftCapabilities drive Limited and hints, and Recommended runtimes show hints only for machine-reported gaps", () => {
  // OpenCode on OAR steers mid-turn -> Limited badge clears and hint updates automatically.
  const opencodeOar = runtimePickerGuidance("opencode", false, formatMessage, {
    midTurnSteering: true,
    subagents: false,
    compactionReported: false,
    source: "machine",
  });
  assert.equal(opencodeOar.limited, undefined);
  assert.equal(
    opencodeOar.hint,
    formatMessage({ id: "runtime.capabilityHint.noSubagentsCompactionUnreported" }),
  );

  // Recommended runtime on default fallback keeps Recommended badge alone (no hint).
  const codexDefault = runtimePickerGuidance("codex", false, formatMessage, {
    midTurnSteering: true,
    subagents: true,
    compactionReported: false,
    source: "default",
  });
  assert.deepEqual(codexDefault, { recommended: true });

  // Recommended runtime whose Computer explicitly reports a missing capability keeps Recommended AND shows the hint.
  const codexOldComputer = runtimePickerGuidance("codex", false, formatMessage, {
    midTurnSteering: true,
    subagents: true,
    compactionReported: false,
    source: "machine",
  });
  assert.deepEqual(codexOldComputer, {
    recommended: true,
    hint: formatMessage({ id: "runtime.capabilityHint.compactionUnreported" }),
  });

  // Recommended runtime with all capabilities reported by machine stays hint-free.
  const claudeComplete = runtimePickerGuidance("claude", false, formatMessage, {
    midTurnSteering: true,
    subagents: true,
    compactionReported: true,
    source: "machine",
  });
  assert.deepEqual(claudeComplete, { recommended: true });

  // Deprecated runtime keeps only its deprecated label even when machine reports gaps.
  const deprecatedMachine = runtimePickerGuidance("gemini", true, formatMessage, {
    midTurnSteering: false,
    subagents: false,
    compactionReported: false,
    source: "machine",
  });
  assert.deepEqual(deprecatedMachine, {});
});

test("#oar-raft:#59: Antigravity Orchestrator models get a mid-task reply hint; single models and other runtimes get none", () => {
  for (const model of [
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
    "gemini-pro-orchestrator-g1-pro",
    "GEMINI-PRO-ORCHESTRATOR-NEON",
    "Orchestrator (Neon)",
    "Orchestrator",
  ]) {
    assert.equal(isAntigravityOrchestratorModel(model), true, model);
    assert.equal(runtimeModelHintId("antigravity", model), "runtime.modelHint.antigravityOrchestrator", model);
    assert.equal(runtimeModelHintId("codex", model), null, `non-antigravity: ${model}`);
    assert.equal(runtimeModelHintId(undefined, model), null, `undefined runtime: ${model}`);
  }
  for (const model of ["", "default", "gemini-4-neon", "gemini-4-hydrogen", "claude-opus-5-5", "my-orchestrator-helper"]) {
    assert.equal(isAntigravityOrchestratorModel(model), false, model);
    assert.equal(runtimeModelHintId("antigravity", model), null, model);
  }
});
