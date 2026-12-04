import assert from "node:assert/strict";
import { test } from "vitest";
import type { IntlShape } from "react-intl";
import { accountText, formatRuntimePlanHeading, formatRuntimePlanName } from "../accountText";

const formatMessage = ((descriptor: { id?: string }, values?: Record<string, string>) =>
  descriptor.id === "machine.runtimeUsage.planHeading" ? `${values?.plan} plan` : "Runtime account") as IntlShape["formatMessage"];

test("a runtime's plan display name (OAR 0.126) is shown as the runtime names it, never as the code behind it", () => {
  // Claude's Ultra plan has the native code `max`: from OAR 0.126 the plan is its display name.
  assert.equal(formatRuntimePlanName("Ultra"), "Ultra");
  assert.equal(formatRuntimePlanHeading("Ultra", formatMessage), "Ultra plan");
  assert.equal(formatRuntimePlanName("Google AI Ultra"), "Google AI Ultra");
  assert.equal(accountText({ maskedLabel: "a***@example.com", planLabel: "Ultra" }), "a***@example.com · Ultra");
});

test("a native plan code (Codex, an older Computer's Claude) still reads as a plan", () => {
  assert.equal(formatRuntimePlanName("max"), "Max");
  assert.equal(formatRuntimePlanName(" pro "), "Pro");
  assert.equal(formatRuntimePlanHeading("team", formatMessage), "Team plan");
  assert.equal(formatRuntimePlanName(""), null);
  assert.equal(formatRuntimePlanHeading(undefined, formatMessage), "Runtime account");
});
