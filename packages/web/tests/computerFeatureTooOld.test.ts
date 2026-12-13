// Pure unit tests for #proj-runtime:#150 (`computer_feature_too_old` upgrade
// resolution state machine and exact EN / zh-cn copy).
import assert from "node:assert/strict";
import { createIntl, createIntlCache } from "react-intl";
import { test } from "vitest";
import type { Readiness } from "@botiverse/raft-shared";

import { mergedMessages } from "../src/i18n/messages";
import {
  formatComputerFeaturePickerSentence,
  formatComputerFeatureTooOldDetail,
  resolveComputerFeatureUpgradeAction,
} from "../src/features/agent/computerFeatureUpgradeState";
import { formatAttentionItem, formatReadiness } from "../src/utils/readinessCopy";

test("resolveComputerFeatureUpgradeAction enforces Archer #1-#6 and Kirby state rules", () => {
  const base = {
    machineRowLoaded: true,
    machineOnline: true,
    canControl: true,
    minVersion: "1.25.8",
    currentVersion: "1.25.7",
    ownerName: "Olive",
  };
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: null, machineRowLoaded: false }),
    { kind: "reading" },
  );
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "reading" }, machineRowLoaded: false }),
    { kind: "reading" },
  );
  // Once the machine row is loaded, a missing computerVersion (raw daemon) falls back to openComputer / noControl so Change model is not dead-ended.
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "reading" }, machineRowLoaded: true }),
    { kind: "openComputer" },
  );
  // Prerelease Computer on dynamic Built-in mismatch (minVersion: null) can upgrade to release target.
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({
      ...base,
      minVersion: null,
      currentVersion: "1.54.0-staging.1",
      cardState: { kind: "oneClick", version: "1.54.0" },
    }),
    { kind: "oneClick", targetVersion: "1.54.0" },
  );
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "oneClick", version: "1.54.0" } }),
    { kind: "oneClick", targetVersion: "1.54.0" },
  );
  // Archer #3 & Tenny: target below minVersion never offers the button or tells someone to ask the owner.
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, canControl: false, cardState: { kind: "oneClick", version: "1.25.7" } }),
    { kind: "targetBelowMin" },
  );
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "upToDate" } }),
    { kind: "targetBelowMin" },
  );
  // Archer #6: viewer without control gets noControl + ownerName.
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, canControl: false, cardState: { kind: "oneClick", version: "1.54.0" } }),
    { kind: "noControl", ownerName: "Olive" },
  );
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "upgrading", version: "1.54.0" } }),
    { kind: "upgrading", targetVersion: "1.54.0" },
  );
  assert.deepEqual(
    resolveComputerFeatureUpgradeAction({ ...base, cardState: { kind: "managedByDesktop" } }),
    { kind: "managedByDesktop" },
  );
  for (const state of [
    { kind: "systemService" as const, version: "1.54.0" },
    { kind: "commands" as const, version: "1.54.0", sentence: "runCommands" as const },
    { kind: "manualUpgrade" as const, version: "1.54.0" },
    { kind: "reinstall" as const },
    { kind: "cannotCheck" as const },
  ]) {
    assert.deepEqual(
      resolveComputerFeatureUpgradeAction({ ...base, cardState: state }),
      { kind: "openComputer" },
      state.kind,
    );
  }
});

test("Kirby exact EN & zh-cn copy for blocked, Antigravity advisory, Built-in live advisory, openComputer ending, and picker lines", () => {
  const enIntl = createIntl({ locale: "en", messages: mergedMessages("en") }, createIntlCache());
  const zhIntl = createIntl({ locale: "zh-cn", messages: mergedMessages("zh-cn") }, createIntlCache());

  const blockedWithMin = {
    featureKind: "builtin_catalog_model" as const,
    runtime: "builtin",
    model: "minimax/MiniMax-M4",
    minVersion: "1.54.0",
    currentVersion: "1.52.0",
    managedByDesktop: false,
  };
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "blocked",
      params: blockedWithMin,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "minimax/MiniMax-M4 needs Raft Computer v1.54.0 or later; Mac mini has v1.52.0. Upgrade Mac mini or pick another model. Messages are kept and will be delivered.",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(zhIntl.formatMessage, {
      behaviour: "blocked",
      params: blockedWithMin,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "minimax/MiniMax-M4 需要 Raft Computer v1.54.0 或更高，Mac mini 现在是 v1.52.0。升级 Mac mini，或者换一个模型。消息会保留，之后送达。",
  );
  // Drop currentVersion clause when unknown.
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "blocked",
      params: { ...blockedWithMin, currentVersion: null },
      computerName: "Mac mini",
      resolution: { kind: "targetBelowMin" },
    }),
    "minimax/MiniMax-M4 needs Raft Computer v1.54.0 or later. No Raft Computer update supports this yet. Pick another model. Messages are kept and will be delivered.",
  );

  // Built-in live-session advisory copy (Kirby review #2): session keeps going until it ends.
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "advisory",
      params: blockedWithMin,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "minimax/MiniMax-M4 needs Raft Computer v1.54.0 or later; Mac mini has v1.52.0. This session keeps going; once it ends, the agent won't start again until Mac mini is upgraded.",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(zhIntl.formatMessage, {
      behaviour: "advisory",
      params: blockedWithMin,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "minimax/MiniMax-M4 需要 Raft Computer v1.54.0 或更高，Mac mini 现在是 v1.52.0。这次会话可以继续；结束后，Mac mini 升级之前 Agent 启动不了。",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "advisory",
      params: { ...blockedWithMin, minVersion: null },
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "minimax/MiniMax-M4 needs a newer Raft Computer; Mac mini has v1.52.0. This session keeps going; once it ends, the agent won't start again until Mac mini is upgraded.",
  );

  // Advisory Antigravity EN & zh-cn exact match, plus openComputer ending (Kirby review #3).
  const advisoryParams = {
    featureKind: "antigravity_model_selection" as const,
    runtime: "antigravity",
    model: "claude-opus-4-6-thinking",
    minVersion: "1.25.8",
    currentVersion: "1.25.7",
    managedByDesktop: false,
  };
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "advisory",
      params: advisoryParams,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "Antigravity CLI on Mac mini is using its default model, not the one you picked: picking a model needs Raft Computer v1.25.8 or later; it has v1.25.7.",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(zhIntl.formatMessage, {
      behaviour: "advisory",
      params: advisoryParams,
      computerName: "Mac mini",
      resolution: { kind: "oneClick", targetVersion: "1.54.0" },
    }),
    "Mac mini 上的 Antigravity CLI 现在用的是默认模型，不是你选的那个：选模型需要 Raft Computer v1.25.8 或更高，它现在是 v1.25.7。",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(enIntl.formatMessage, {
      behaviour: "advisory",
      params: advisoryParams,
      computerName: "Mac mini",
      resolution: { kind: "openComputer" },
    }),
    "Antigravity CLI on Mac mini is using its default model, not the one you picked: picking a model needs Raft Computer v1.25.8 or later; it has v1.25.7. See how to upgrade it on Mac mini's page.",
  );
  assert.equal(
    formatComputerFeatureTooOldDetail(zhIntl.formatMessage, {
      behaviour: "advisory",
      params: advisoryParams,
      computerName: "Mac mini",
      resolution: { kind: "openComputer" },
    }),
    "Mac mini 上的 Antigravity CLI 现在用的是默认模型，不是你选的那个：选模型需要 Raft Computer v1.25.8 或更高，它现在是 v1.25.7。去 Mac mini 的页面看怎么升级。",
  );

  // Picker line advisory EN & zh-cn exact match.
  assert.equal(
    formatComputerFeaturePickerSentence(enIntl.formatMessage, {
      behaviour: "advisory",
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      minVersion: "1.25.8",
      currentVersion: "1.25.7",
      computerName: "Mac mini",
      resolution: { kind: "managedByDesktop" },
    }),
    "Picking a model needs Raft Computer v1.25.8 or later; Mac mini has v1.25.7. Until it's upgraded, Antigravity CLI uses its default model. Update Raft Desktop on Mac mini.",
  );
  assert.equal(
    formatComputerFeaturePickerSentence(zhIntl.formatMessage, {
      behaviour: "advisory",
      runtime: "antigravity",
      model: "claude-opus-4-6-thinking",
      minVersion: "1.25.8",
      currentVersion: "1.25.7",
      computerName: "Mac mini",
      resolution: { kind: "noControl", ownerName: "Olive" },
    }),
    "选模型需要 Raft Computer v1.25.8 或更高，Mac mini 现在是 v1.25.7。升级之前 Antigravity CLI 会用默认模型。请 Mac mini 的所有者 Olive 升级它。",
  );

  // formatReadiness & formatAttentionItem support computer_feature_too_old cleanly.
  const builtInBlocked: Readiness = {
    state: "blocked",
    primary: {
      resource: { kind: "model", key: "agent:a1", model: "minimax/MiniMax-M4" },
      code: "computer_feature_too_old",
      behaviour: "blocked",
      since: 1_000,
      params: {
        featureKind: "builtin_catalog_model",
        runtime: "builtin",
        model: "minimax/MiniMax-M4",
        minVersion: null,
        currentVersion: "1.52.0",
        managedByDesktop: false,
      },
    },
    scope: "agent",
    actor: "computer_owner",
    actorName: "Olive",
    also: [],
  };
  const copy = formatReadiness(enIntl.formatMessage, builtInBlocked, "builtin", true);
  assert.equal(copy.title, "Computer update needed");
  const attn = formatAttentionItem(enIntl.formatMessage, {
    code: "computer_feature_too_old",
    resource: { kind: "model", key: "agent:a1", model: "minimax/MiniMax-M4" },
    actor: "computer_owner",
    actorName: "Olive",
    action: "update_computer",
    agentIds: ["a1"],
    agentCount: 1,
  });
  assert.equal(attn.title, "Computer update needed");
  assert.equal(attn.who, "Olive can update this computer");
});
