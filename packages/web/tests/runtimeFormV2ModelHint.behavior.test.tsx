import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render } from "@testing-library/react";
import type { RuntimeFormV2Field, RuntimeFormV2Sources } from "@botiverse/raft-runtime-form";
import { RuntimeFormV2FieldControl } from "../src/components/agent/RuntimeFormV2FieldControl";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => cleanup());

const DEFAULT_MODEL_HINT = "Models available to this computer's Antigravity login.";

const MODEL_FIELD = {
  key: "model",
  kind: "select",
  required: true,
  advanced: false,
  label: "Model",
  hint: DEFAULT_MODEL_HINT,
  optionSourceId: "model",
  allowCustom: true,
  visibleWhen: [],
} as RuntimeFormV2Field;

const SOURCES: RuntimeFormV2Sources = {
  model: {
    sourceId: "model",
    kind: "select",
    pointer: "/model",
    options: [
      { value: "gemini-4-neon", label: "Gemini 4 Neon" },
      { value: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ],
    defaultValue: "gemini-4-neon",
  } as RuntimeFormV2Sources[string],
};

function renderModelField(runtimeId: string | undefined, model: string, error?: string) {
  return render(
    <TestIntlProvider>
      <RuntimeFormV2FieldControl
        runtimeId={runtimeId}
        field={MODEL_FIELD}
        sources={SOURCES}
        values={{ model }}
        onChange={() => {}}
        error={error}
        editing={false}
        retryingSourceIds={[]}
      />
    </TestIntlProvider>,
  );
}

test("#oar-raft:#59: Antigravity Orchestrator model shows slower mid-task reply hint in place of generic model hint", () => {
  const { container } = renderModelField("antigravity", "gemini-pro-orchestrator-neon");
  const text = container.textContent ?? "";
  assert.ok(text.includes("Mid-task messages hand back to the planner model before replying"));
  assert.ok(!text.includes(DEFAULT_MODEL_HINT));
});

test("#oar-raft:#59: single Antigravity model and other runtimes keep the generic model hint", () => {
  const single = renderModelField("antigravity", "gemini-4-neon");
  assert.ok((single.container.textContent ?? "").includes(DEFAULT_MODEL_HINT));
  assert.ok(!(single.container.textContent ?? "").includes("planner model"));
  cleanup();

  const otherRuntime = renderModelField("codex", "gemini-pro-orchestrator-neon");
  assert.ok((otherRuntime.container.textContent ?? "").includes(DEFAULT_MODEL_HINT));
  assert.ok(!(otherRuntime.container.textContent ?? "").includes("planner model"));
});

test("#oar-raft:#59: validation error still wins over the Orchestrator model hint", () => {
  const { container } = renderModelField("antigravity", "gemini-pro-orchestrator-neon", "Model is required");
  const text = container.textContent ?? "";
  assert.ok(text.includes("Model is required"));
  assert.ok(!text.includes("planner model"));
});
