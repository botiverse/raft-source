import assert from "node:assert/strict";
import {
  STATIC_COMPUTER_FEATURE_FLOORS,
  computerUpgradeTargetReachesMin,
  computerVersionBelowMin,
  isComputerFeatureTooOldKind,
  staticComputerFeatureRequirementForAgent,
  staticComputerModelOptionMinVersion,
} from "./computerFeatureFloor";

test("static Antigravity model selection floor flags explicit models below 1.25.8 only", () => {
  assert.equal(STATIC_COMPUTER_FEATURE_FLOORS.length, 1);
  assert.equal(isComputerFeatureTooOldKind("antigravity_model_selection"), true);
  assert.equal(isComputerFeatureTooOldKind("builtin_catalog_model"), true);
  assert.equal(isComputerFeatureTooOldKind("other"), false);

  assert.deepEqual(
    staticComputerFeatureRequirementForAgent({
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      computerVersion: "1.25.7",
    }),
    {
      featureKind: "antigravity_model_selection",
      minVersion: "1.25.8",
      currentVersion: "1.25.7",
    },
  );

  // Release core of prerelease/staging builds matches evaluateComputerVersionGate semantics.
  assert.equal(
    staticComputerFeatureRequirementForAgent({
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      computerVersion: "1.25.8-staging.123",
    }),
    null,
  );
  assert.equal(
    staticComputerFeatureRequirementForAgent({
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      computerVersion: "1.25.8",
    }),
    null,
  );

  // Default / auto / empty model is unaffected; unknown version fails quiet; other runtimes unaffected.
  for (const model of [null, undefined, "", "  ", "default", "auto"]) {
    assert.equal(
      staticComputerFeatureRequirementForAgent({ runtime: "antigravity", model, computerVersion: "1.20.0" }),
      null,
      `model=${String(model)}`,
    );
  }
  assert.equal(
    staticComputerFeatureRequirementForAgent({ runtime: "antigravity", model: "claude-opus-4-6-thinking", computerVersion: null }),
    null,
  );
  assert.equal(
    staticComputerFeatureRequirementForAgent({ runtime: "antigravity", model: "claude-opus-4-6-thinking", computerVersion: "not-a-semver" }),
    null,
  );
  assert.equal(
    staticComputerFeatureRequirementForAgent({ runtime: "claude", model: "claude-opus-4-6", computerVersion: "1.20.0" }),
    null,
  );

  assert.equal(
    staticComputerModelOptionMinVersion({ runtime: "antigravity", model: "claude-opus-4-6-thinking", computerVersion: "1.25.7" }),
    "1.25.8",
  );
  assert.equal(
    staticComputerModelOptionMinVersion({ runtime: "antigravity", model: "claude-opus-4-6-thinking", computerVersion: "1.25.8" }),
    null,
  );
});

test("computerVersionBelowMin and computerUpgradeTargetReachesMin enforce Archer #3 target-version guard", () => {
  assert.equal(computerVersionBelowMin("1.25.7", "1.25.8"), true);
  assert.equal(computerVersionBelowMin("1.25.8", "1.25.8"), false);
  assert.equal(computerVersionBelowMin(null, "1.25.8"), false);

  // With a known minVersion: target must be >= minVersion.
  assert.equal(computerUpgradeTargetReachesMin("1.25.8", "1.25.8", "1.25.0"), true);
  assert.equal(computerUpgradeTargetReachesMin("1.53.0", "1.25.8", "1.25.0"), true);
  assert.equal(computerUpgradeTargetReachesMin("1.25.7", "1.25.8", "1.25.0"), false);
  assert.equal(computerUpgradeTargetReachesMin(null, "1.25.8", "1.25.0"), false);

  // Without a static minVersion (dynamic Built-in catalog mismatch): target must be > currentVersion (including prerelease -> release).
  assert.equal(computerUpgradeTargetReachesMin("1.54.0", null, "1.53.0"), true);
  assert.equal(computerUpgradeTargetReachesMin("1.54.0", null, "1.54.0-staging.1"), true);
  assert.equal(computerUpgradeTargetReachesMin("1.54.0-staging.2", null, "1.54.0-staging.1"), true);
  assert.equal(computerUpgradeTargetReachesMin("1.53.0", null, "1.53.0"), false);
  assert.equal(computerUpgradeTargetReachesMin("1.52.0", null, "1.53.0"), false);
  assert.equal(computerUpgradeTargetReachesMin("1.54.0", null, null), true);
  assert.equal(computerUpgradeTargetReachesMin(null, null, "1.53.0"), false);
});
