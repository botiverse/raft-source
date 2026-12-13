// #wg-agent-migration:#33 (Artea approved v7) and #36: the Move dialog's list
// order inside a group (the four sorts), the runtime filter, and the Server's
// per-target answer read into a group and a line.
import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { test } from "vitest";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";
import {
  parseMigrationTargets,
  targetReasonText,
  targetVerdict,
} from "../src/components/agentMigration/targetEligibility";
import type { AgentMigrationTargetReason } from "@botiverse/raft-shared";
import {
  orderTargets,
  runtimeFilterIds,
  runtimeFilterKey,
  targetHasRuntime,
  targetRunsRuntime,
  targetRuntimeChoices,
} from "../src/components/agentMigration/targetOrder";
import type { TargetOrderFields, TargetSort } from "../src/components/agentMigration/targetOrder";

const target = (name: string, usageLeft: number | null, agentCount: number | null, readiness: TargetOrderFields["readiness"] = "ready"): TargetOrderFields =>
  ({ name, usageLeft, agentCount, readiness });

const TARGETS = [
  target("olive-studio", 0.85, 5),
  target("olive-pi", 0, 1), // its week used up
  target("lab-gpu-1", 0.4, 0),
  target("miles-dev", 0.9, 1, "warning"), // Claude Code signed out: a warning only
  target("tao-ws", null, 4), // usage not readable by this viewer
  target("old-laptop", 1, 0, "unavailable"), // offline, before the Server says why
];
const order = (sort: TargetSort) => orderTargets(TARGETS, sort).map((entry) => entry.name);

test("Recommended: usage left first, then fewest agents; a warning after the ready ones; used up and unavailable last", () => {
  assert.deepEqual(order("recommended"), ["lab-gpu-1", "olive-studio", "tao-ws", "olive-pi", "miles-dev", "old-laptop"]);
});

test("Most usage: the most left first; usage this viewer can't read after those with some left, before the used-up ones", () => {
  assert.deepEqual(order("usage"), ["miles-dev", "olive-studio", "lab-gpu-1", "tao-ws", "olive-pi", "old-laptop"]);
});

test("This device leads its group under every sort, unless it can't be chosen", () => {
  const withDevice = [...TARGETS, { ...target("olive-mbp", 0, 9), thisDevice: true }];
  for (const sort of ["recommended", "usage", "agents", "name"] as const) {
    assert.equal(orderTargets(withDevice, sort)[0]!.name, "olive-mbp", sort);
  }
  const offline = [...TARGETS, { ...target("olive-mbp", 1, 0, "unavailable"), thisDevice: true }];
  assert.equal(orderTargets(offline, "recommended").at(-1)!.name, "olive-mbp", "an offline This device ends the group like any row that can't be chosen");
});

test("Fewest agents and Name: one key each, ties by name; a row that can't be chosen still ends the group", () => {
  assert.deepEqual(order("agents"), ["lab-gpu-1", "miles-dev", "olive-pi", "tao-ws", "olive-studio", "old-laptop"]);
  assert.deepEqual(order("name"), ["lab-gpu-1", "miles-dev", "olive-pi", "olive-studio", "tao-ws", "old-laptop"]);
});

test("the runtime filter keeps a computer with a chosen runtime, and one with none at all", () => {
  assert.equal(targetHasRuntime(["claude", "codex"], ["claude"]), true);
  assert.equal(targetHasRuntime(["codex"], ["claude"]), false);
  assert.equal(targetHasRuntime(["codex"], ["claude", "codex"]), true);
  assert.equal(targetHasRuntime([], ["claude"]), true, "no runtime yet: shown, its setup is the reason");
});

test("a move keeps the agent's runtime: a computer without it can't take the agent", () => {
  assert.equal(targetRunsRuntime(["codex"], "claude"), false);
  assert.equal(targetRunsRuntime(["claude", "codex"], "claude"), true);
  assert.equal(targetRunsRuntime(["pi"], "pi-sdk"), true, "a Pi agent runs where pi is (the Server's legacy rule)");
  assert.equal(targetRunsRuntime([], "cursor"), true, "Cursor may come from the Server: not ruled out here");
});

test("the filter shows what can take a runtime, by the same rule: Cursor anywhere, a Pi (Legacy SDK) agent where pi or pi-sdk is", () => {
  assert.equal(targetHasRuntime(["claude"], ["cursor"]), true, "a Cursor agent's default filter hides no computer");
  assert.equal(targetHasRuntime(["pi"], ["pi-sdk"]), true, "a pi-sdk agent keeps its legacy pi computers");
  assert.equal(targetHasRuntime(["claude"], ["pi-sdk"]), false);
  const fleet = [{ runtimes: ["pi"] }, { runtimes: ["claude"] }, { runtimes: ["pi", "codex"] }];
  assert.deepEqual(targetRuntimeChoices("pi-sdk", fleet)[0], { runtime: "pi-sdk", runtimes: ["pi-sdk"], count: 2 });
  assert.deepEqual(targetRuntimeChoices("cursor", fleet)[0], { runtime: "cursor", runtimes: ["cursor"], count: 3 }, "counted by the filter's rule");
});

test("the filter offers the agent's runtime first, then the rest by how many computers have them", () => {
  const choices = targetRuntimeChoices("claude", [
    { runtimes: ["codex", "antigravity"] },
    { runtimes: ["codex"] },
    { runtimes: ["claude", "codex"] },
  ]);
  assert.deepEqual(choices, [
    { runtime: "claude", runtimes: ["claude"], count: 1 },
    { runtime: "codex", runtimes: ["codex"], count: 3 },
    { runtime: "antigravity", runtimes: ["antigravity"], count: 1 },
  ]);
  assert.deepEqual(targetRuntimeChoices("kimi", []), [{ runtime: "kimi", runtimes: ["kimi"], count: 0 }], "the agent's runtime is always offered");
});

// #proj-runtime:#124 Phase 3: `pi` ("Pi") and `pi-sdk` ("Pi (Legacy SDK)") have distinct
// display names, so each is its own filter entry; `pi-sdk` still counts legacy `pi` computers.
test("runtimes with distinct display names stay distinct entries: pi and pi-sdk are separate in Phase 3", () => {
  assert.equal(runtimeFilterKey("pi"), "pi");
  assert.equal(runtimeFilterKey("pi-sdk"), "pi-sdk", "Pi (Legacy SDK) has its own display name in Phase 3");
  assert.equal(runtimeFilterKey("builtin"), "builtin", "Built-in Pi is another name");
  assert.equal(runtimeFilterKey("something-new"), "something-new", "an id the catalog doesn't know is its own key");

  const apart = targetRuntimeChoices("claude", [{ runtimes: ["claude", "pi"] }, { runtimes: ["pi-sdk"] }, { runtimes: ["codex"] }]);
  assert.deepEqual(apart.filter((choice) => choice.runtimes.some((id) => id.startsWith("pi"))), [
    { runtime: "pi-sdk", runtimes: ["pi-sdk"], count: 2 },
    { runtime: "pi", runtimes: ["pi"], count: 1 },
  ], "pi-sdk matches both pi-sdk and legacy pi computers, while pi matches external pi CLI computers");
  const together = targetRuntimeChoices("claude", [{ runtimes: ["pi", "pi-sdk"] }, { runtimes: ["claude"] }]);
  assert.deepEqual(together.filter((choice) => choice.runtimes.some((id) => id.startsWith("pi"))), [
    { runtime: "pi", runtimes: ["pi"], count: 1 },
    { runtime: "pi-sdk", runtimes: ["pi-sdk"], count: 1 },
  ], "a computer with both ids is counted once per entry");

  const fleet = [{ runtimes: ["pi"] }, { runtimes: ["pi-sdk"] }, { runtimes: ["claude"] }];
  const choices = targetRuntimeChoices("pi-sdk", fleet);
  assert.equal(choices[0]?.runtime, "pi-sdk", "a pi-sdk agent's runtime is the Pi (Legacy SDK) entry, first");
  assert.deepEqual(choices.map((choice) => choice.runtime), ["pi-sdk", "claude", "pi"]);
  const chosen = runtimeFilterIds(choices, ["pi-sdk"]);
  assert.deepEqual(fleet.map((computer) => targetHasRuntime(computer.runtimes, chosen)), [true, true, false], "Pi (Legacy SDK) matches computers with pi-sdk or legacy pi");
});

test("the Server's answer: read from { targets }, anything else is no answer", () => {
  const parsed = parseMigrationTargets({
    targets: [
      { machineId: "m1", eligibility: { ok: true, reasons: [] } },
      { machineId: "m2", eligibility: { ok: false, reasons: [{ code: "SOMETHING_NEW", blocking: true, owner: { kind: "self" } }] } },
      { machineId: "m3", eligibility: { ok: true, reasons: [{ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "machineOwner", userId: "u1", name: "Miles" } }] } },
      { machineId: "bad" },
    ],
  });
  assert.ok(parsed);
  assert.deepEqual([...parsed.keys()], ["m1", "m2", "m3"]);
  assert.deepEqual(parsed.get("m3")?.reasons[0], { code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "machineOwner", userId: "u1", name: "Miles" } });
  assert.deepEqual(parsed.get("m2"), { ok: false, reasons: [] }, "a newer Server's reason is left out; its ok stays");
  assert.equal(parseMigrationTargets({}), null, "an older Server's body (or a test's {}) is no answer");
  assert.equal(parseMigrationTargets(null), null);
});

test("a verdict: the Server's ok decides the group, its first reason the line; offline here wins over an old ok", () => {
  const signedOut: AgentMigrationTargetReason = { code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "self" } };
  assert.deepEqual(targetVerdict({ ok: true, reasons: [] }, true), { blocked: false, reason: null, warning: null });
  assert.deepEqual(targetVerdict({ ok: true, reasons: [signedOut] }, true), { blocked: false, reason: null, warning: signedOut });
  // The Server's Move anyway lets every TARGET_RUNTIME_NOT_READY through: the payload says non-blocking, and the row follows it.
  const usageLimit: AgentMigrationTargetReason = { code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "usage_limit", owner: { kind: "self" } };
  assert.deepEqual(targetVerdict({ ok: true, reasons: [usageLimit] }, true), { blocked: false, reason: null, warning: usageLimit });
  const missing: AgentMigrationTargetReason = { code: "COMPUTER_CAPABILITY_INSUFFICIENT", blocking: true, detail: "runtime_missing", owner: { kind: "self" } };
  assert.deepEqual(targetVerdict({ ok: false, reasons: [missing, signedOut] }, true), { blocked: true, reason: missing, warning: null });
  assert.deepEqual(targetVerdict({ ok: false, reasons: [] }, true), { blocked: true, reason: null, warning: null }, "a reason this build doesn't know: blocked, no line");
  assert.equal(targetVerdict({ ok: true, reasons: [] }, false).reason?.code, "TARGET_COMPUTER_OFFLINE");
  assert.equal(targetVerdict(undefined, false).reason?.code, "TARGET_COMPUTER_OFFLINE", "a computer the answer doesn't list");
  assert.deepEqual(targetVerdict(undefined, true), { blocked: false, reason: null, warning: null });
});

test("each reason says the step and who can take it, in English and Chinese", () => {
  const intlEn = createIntl({ locale: "en", messages: en });
  const intlZh = createIntl({ locale: "zh-CN", messages: zhCn });
  const context = { runtimeName: "Claude Code", lastHeartbeat: new Date(Date.now() - 2 * 3_600_000).toISOString() };
  const miles = { kind: "machineOwner" as const, userId: "u1", name: "Miles" };
  const say = (reason: AgentMigrationTargetReason) => [
    targetReasonText(reason, context, intlEn.formatMessage),
    targetReasonText(reason, context, intlZh.formatMessage),
  ];
  assert.deepEqual(say({ code: "TARGET_COMPUTER_OFFLINE", blocking: true, owner: { kind: "self" } }), ["Offline · last seen 2 hours ago", "离线 · 2 小时前在线"]);
  assert.deepEqual(say({ code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", blocking: true, owner: { kind: "admin", userId: "u2", name: "Tao" } }),
    ["Computer update required · Tao can update it", "Computer 需要更新 · Tao 可以更新"]);
  assert.deepEqual(say({ code: "COMPUTER_CAPABILITY_INSUFFICIENT", blocking: true, detail: "runtime_missing", owner: { kind: "admin", userId: "u2", name: "Tao" } }),
    ["Claude Code isn't installed · Tao can install it", "没有装 Claude Code · Tao 可以安装"]);
  assert.deepEqual(say({ code: "COMPUTER_CAPABILITY_INSUFFICIENT", blocking: true, detail: "computer_too_old", owner: { kind: "self" } }),
    ["Computer update required · you can update it", "Computer 需要更新 · 你可以更新"]);
  assert.deepEqual(say({ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: miles }),
    ["Claude Code signed out · Miles can sign in", "Claude Code 未登录 · Miles 可以登录"]);
  assert.deepEqual(say({ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "signed_out", owner: { kind: "self" } }),
    ["Claude Code signed out · you can sign in", "Claude Code 未登录 · 你可以登录"]);
  assert.deepEqual(say({ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "rejected", owner: miles }),
    ["Claude Code account rejected · Miles can sign in again", "Claude Code 账号被拒 · Miles 可以重新登录"]);
  assert.deepEqual(say({ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "usage_limit", resetAt: new Date(Date.now() + 6 * 24 * 3_600_000).toISOString(), owner: miles }),
    ["Claude Code usage used up · back in 6 days", "Claude Code 额度用完 · 6 天后恢复"], "usage comes back by itself: no one is named");
  assert.deepEqual(say({ code: "TARGET_RUNTIME_NOT_READY", blocking: false, detail: "usage_limit", resetAt: new Date(Date.now() - 3_600_000).toISOString(), owner: miles }),
    ["Claude Code usage used up", "Claude Code 额度用完"], "a reset already past says no time");
  assert.deepEqual(say({ code: "TARGET_RUNTIME_DETECTION_PENDING", blocking: true, owner: { kind: "self" } }), ["Detecting Claude Code…", "正在检测 Claude Code…"]);
  assert.deepEqual(say({ code: "MIGRATION_TARGET_DISK_FULL", blocking: true, owner: { kind: "self" } }), ["Not enough disk space", "磁盘放不下"]);
  assert.deepEqual(say({ code: "TARGET_NEEDS_OWNER_ACTION", blocking: false, owner: miles }), ["Miles can fix it", "Miles 可以处理"]);
});
