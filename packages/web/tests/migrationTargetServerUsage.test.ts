import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { agentRuntimeUsageAccount } from "@botiverse/raft-shared";
import type { RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";

import { DEFAULT_LOCALE } from "../src/i18n/locale";
import { mergedMessages } from "../src/i18n/messages";
import { runtimeUsageWindowsLine } from "../src/components/machine/runtimeUsageText";
import { parseMigrationTargetUsage } from "../src/components/agentMigration/targetEligibility";

// #wg-agent-migration:#46 (artin): Move to another computer showed no usage on
// any Antigravity computer: the row picked windows by name ("Current
// session", "Codex · 1 week", ...) and Antigravity names them by model group.
// The Server now sends each target's usage with the agent's windows already
// picked (agentRuntimeUsageAccount); the row shows them as given.

type Window = RuntimeAccountUsageSnapshot["accounts"][number]["windows"][number];

const intl = createIntl({ locale: "en", defaultLocale: DEFAULT_LOCALE, messages: mergedMessages("en") });

function snapshot(provider: RuntimeAccountUsageSnapshot["provider"], windows: Window[]): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: 2,
    provider,
    collectedAt: "2026-12-09T06:00:00.000Z",
    staleAfter: "2099-12-09T06:30:00.000Z",
    collectorVersion: "test",
    accounts: [{ accountKey: "a".repeat(64), planLabel: "Pro", health: "ok", windows }],
  } as RuntimeAccountUsageSnapshot;
}

function group(name: string, kind: "5h" | "Weekly", usedRatio: number): Window {
  return { id: `${name.split(" ")[0]!.toLowerCase()}_${kind.toLowerCase()}`, label: `${name} · ${kind}`, status: "ok", usedRatio, scope: { kind: "models", name } } as Window;
}

const antigravity = snapshot("antigravity", [
  group("Gemini Models", "5h", 0.07),
  group("Gemini Models", "Weekly", 0.3),
  group("Claude and GPT models", "5h", 0.4),
  group("Claude and GPT models", "Weekly", 0.9),
]);

function lineFor(snap: RuntimeAccountUsageSnapshot, agent: { runtime: string; model?: string | null }) {
  return runtimeUsageWindowsLine(agentRuntimeUsageAccount(snap, agent), intl.formatMessage, "en")?.text;
}

test("the Server's usage per target is read; an unreadable one is left out", () => {
  const account = agentRuntimeUsageAccount(antigravity, { runtime: "antigravity", model: "gemini-3.8-pro" })!;
  const parsed = parseMigrationTargetUsage({
    targets: [
      { machineId: "m1", eligibility: { ok: true, reasons: [] }, usage: { collectedAt: "2026-12-09T06:00:00.000Z", stale: false, account } },
      { machineId: "m2", eligibility: { ok: true, reasons: [] } },
      { machineId: "m3", eligibility: { ok: true, reasons: [] }, usage: { stale: "no" } },
    ],
  });
  assert.deepEqual([...parsed!.keys()], ["m1"]);
  assert.equal(runtimeUsageWindowsLine(parsed!.get("m1")!.account, intl.formatMessage, "en")?.text, "Pro · Gemini Models · 5h 7% used · Gemini Models · Weekly 30% used");
  assert.equal(parseMigrationTargetUsage({}), null);
});

test("Antigravity: the agent's model group's windows; its group unknown, the group with the most left", () => {
  assert.equal(lineFor(antigravity, { runtime: "antigravity", model: "claude-sonnet-4" }), "Pro · Claude and GPT models · 5h 40% used · Claude and GPT models · Weekly 90% used");
  assert.equal(lineFor(antigravity, { runtime: "antigravity", model: "default" }), "Pro · Gemini Models · 5h 7% used · Gemini Models · Weekly 30% used");
});

test("Claude and Codex read as before", () => {
  const claude = snapshot("claude", [
    { id: "s", label: "Current session", status: "ok", usedRatio: 0.28 },
    { id: "w", label: "Current week (all models)", status: "ok", usedRatio: 0.6 },
    { id: "f", label: "Current week (Fable)", status: "ok", usedRatio: 0.9 },
  ] as Window[]);
  assert.equal(lineFor(claude, { runtime: "claude" }), "Pro · 5h 28% used · Week 60% used", "a model's own window stays on the usage card");
  const codex = snapshot("codex", [
    { id: "a", label: "Codex · 5 hours", status: "ok", usedRatio: 0.2 },
    { id: "b", label: "Codex · 1 week", status: "ok", usedRatio: 0.5 },
  ] as Window[]);
  assert.equal(lineFor(codex, { runtime: "codex" }), "Pro · 5h 20% used · Week 50% used");
});
