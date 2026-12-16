// #proj-runtime:#102, #proj-runtime:#161: Claude quota holds are always
// isolated per `(credential, model)` pool (or `self:<agentId>` when model is
// unknown), never broadcast across different models on the same sign-in.
import assert from "node:assert/strict";
import { utcInstantFromDate, type AccountUsageSnapshot } from "@botiverse/oar";
import {
  claudeAgentModelWindowName,
  claudeModelQuotaPool,
  claudeModelWindowName,
  claudeQuotaHitModelWindow,
  claudeQuotaScopeFor,
  claudeQuotaScopeForHold,
  claudeStructuredWindowName,
  claudeUnknownModelPool,
} from "./claudeModelQuota";
import {
  ProviderLimitLedger,
  providerLimitAppliesToPool,
  providerLimitPoolForAgent,
  providerLimitPoolForConfig,
  providerLimitRecordPool,
  type ProviderLimitBackoffRecord,
} from "./providerLimitLedger";
import { accountUsageQuotaStatus, fullWindowsResetAt } from "./runtimeAccountUsage/oarAdapter";
import { formatProviderLimitHeldDetail } from "./runtimeErrorDeliveryPolicy";

const NOW_MS = Date.parse("2026-11-24T08:05:00Z");
const RESET = "2026-11-24T18:59:59.000Z";

/** The incident's `oar account usage --json` (hetzner-ax42-maple, 11-24). */
function incidentSnapshot(overrides: { sevenDay?: number; fable?: number; rateLimited?: boolean } = {}): AccountUsageSnapshot {
  return {
    kind: "available",
    rateLimited: overrides.rateLimited ?? false,
    windows: [
      { label: "Current week (all models)", id: "seven_day", usedRatio: overrides.sevenDay ?? 0.77, resetsAt: utcInstantFromDate(new Date(RESET)), scope: { kind: "account" } },
      { label: "Current week (Fable)", id: "model_scoped:Fable", usedRatio: overrides.fable ?? 1, resetsAt: utcInstantFromDate(new Date(RESET)), scope: { kind: "model", name: "Fable" } },
    ],
  } as AccountUsageSnapshot;
}

function zephyrSnapshot(): AccountUsageSnapshot {
  return {
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "Current week (all models)", id: "seven_day", usedRatio: 0.4, resetsAt: utcInstantFromDate(new Date(RESET)), scope: { kind: "account" } },
      { label: "Current week (Zephyr)", id: "model_scoped:Zephyr", usedRatio: 1, resetsAt: utcInstantFromDate(new Date(RESET)), scope: { kind: "model", name: "Zephyr" } },
    ],
  } as AccountUsageSnapshot;
}

test("claudeModelWindowName & claudeAgentModelWindowName: known families normalize; future explicit models keep their id; default/opusplan/gateway stay undefined", () => {
  const familyCases: Array<[string | null | undefined, string | undefined]> = [
    ["fable", "Fable"],
    ["opus", "Opus"],
    ["sonnet", "Sonnet"],
    ["haiku", "Haiku"],
    ["Fable", "Fable"],
    ["opus[1m]", "Opus"],
    ["claude-fable-5-2", "Fable"],
    ["claude-opus-4-8", "Opus"],
    ["claude-opus-5-5", "Opus"],
    ["claude-sonnet-4-6", "Sonnet"],
    ["claude-3-5-sonnet-20241022", "Sonnet"],
    ["claude-haiku-4-5", "Haiku"],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "Sonnet"],
    ["Current week (Opus)", "Opus"],
    ["default", undefined],
    ["", undefined],
    [null, undefined],
    [undefined, undefined],
    ["opusplan", undefined],
    ["test-model", undefined],
    ["magnum-opusx", undefined],
  ];
  for (const [model, expected] of familyCases) assert.equal(claudeModelWindowName(model), expected, String(model));
  assert.equal(claudeModelQuotaPool("Fable"), "model:fable");

  // claudeAgentModelWindowName: known families normalize; unseen explicit models stay isolated in their own pool.
  assert.equal(claudeAgentModelWindowName("fable"), "Fable");
  assert.equal(claudeAgentModelWindowName("claude-opus-4-8"), "Opus");
  assert.equal(claudeAgentModelWindowName("zephyr"), "zephyr");
  assert.equal(claudeAgentModelWindowName("Mythos"), "mythos");
  assert.equal(claudeAgentModelWindowName("default"), undefined);
  assert.equal(claudeAgentModelWindowName("opusplan"), undefined);
  assert.equal(claudeAgentModelWindowName(""), undefined);
  assert.equal(claudeAgentModelWindowName("zcode/GLM-5.4"), undefined);
});

test("claudeQuotaHitModelWindow: structured seven_day_<model> only; never guesses from English prose or non-model types", () => {
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_opus" }), "Opus");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_sonnet" }), "Sonnet");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_fable" }), "Fable");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_zephyr" }), "zephyr");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_mythos" }), "mythos");
  assert.equal(claudeModelQuotaPool(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_zephyr" })!), claudeModelQuotaPool("Zephyr"));
  for (const type of ["five_hour", "seven_day", "overage", "seven_day_overage_included", "seven_day_cowork", "seven_day_overage", "seven_day_extra", "seven_day_all", "seven_day_oauth", "seven_day_oauth_apps"]) {
    assert.equal(claudeQuotaHitModelWindow({ rateLimitType: type }), undefined, type);
  }
  assert.equal(claudeQuotaHitModelWindow({}), undefined);
});

test("#proj-runtime:#161 providerLimitRecordPool: Claude always isolates to the agent's own (credential, model) pool, never whole-sign-in broadcast", () => {
  const fable = { runtime: "claude", model: "fable" };
  const opus = { runtime: "claude", model: "opus" };
  const mythos = { runtime: "claude", model: "mythos" };
  const unknown = { runtime: "claude", model: "default" };
  const gateway = { runtime: "claude", model: "zcode/GLM-5.4" };

  assert.equal(providerLimitPoolForConfig(fable), "model:fable");
  assert.equal(providerLimitRecordPool("frank", fable, { modelWindow: "Fable" }), "model:fable");
  // Even without modelWindow (e.g. seven_day_overage_included, five_hour, seven_day, or arbitrary error text):
  // stays in model:fable and NEVER broadcasts to Opus or other models.
  assert.equal(providerLimitRecordPool("frank", fable, {}), "model:fable");
  assert.equal(providerLimitRecordPool("frank", fable, undefined), "model:fable");
  assert.equal(providerLimitRecordPool("ivy", opus, {}), "model:opus");
  assert.equal(providerLimitRecordPool("m1", mythos, {}), "model:mythos");
  assert.equal(providerLimitRecordPool("gw", gateway, {}), "provider:zcode");

  // Unknown / default / opusplan models stay isolated to self:<agentId>.
  assert.equal(providerLimitRecordPool("dora", unknown, { modelWindow: "Fable" }), "self:dora");
  assert.equal(providerLimitRecordPool("dora", unknown, {}), "self:dora");
  assert.equal(providerLimitPoolForAgent("dora", unknown), claudeUnknownModelPool("dora"));
  assert.equal(providerLimitPoolForConfig(unknown), undefined, "no agent (preflight): no specific model pool");

  // Other runtimes unchanged.
  assert.equal(providerLimitRecordPool("p", { runtime: "pi", model: "anthropic/claude-opus" }, undefined), "provider:anthropic");
  assert.equal(providerLimitRecordPool("c", { runtime: "codex", model: "gpt-5.4" }, { modelWindow: "Opus" }), undefined);
});

test("an unknown-model agent's hold whose refusal named a structured window reads usage against that window", () => {
  const unknown = { runtime: "claude", model: "default" };
  const snapshot = incidentSnapshot();
  assert.deepEqual(claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" }), { modelWindow: "Fable" });
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" })), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" })), RESET);
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Opus" })), { kind: "clear" });
  assert.deepEqual(claudeQuotaScopeForHold(unknown, {}), {});
  assert.deepEqual(claudeQuotaScopeForHold(unknown, undefined), {});
  assert.deepEqual(claudeQuotaScopeForHold({ runtime: "claude", model: "opus" }, { modelWindow: "Fable" }), { modelWindow: "Opus" });
  assert.deepEqual(claudeQuotaScopeForHold({ runtime: "codex", model: "gpt-5.4" }, { modelWindow: "Fable" }), {});
});

test("usage classification: Opus is clear when only Fable is full; Fable and unseen Zephyr match their own windows; account windows hold every model", () => {
  const snapshot = incidentSnapshot();
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "opus" })), { kind: "clear" });
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "fable" })), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS, { modelWindow: "Fable" }), RESET);
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS), undefined, "the account's windows have room");
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS), { kind: "unusable" });
  assert.deepEqual(claudeQuotaScopeFor({ runtime: "codex", model: "gpt-5.4" }), {});
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "default" })), { kind: "unusable" });
  // Account-level windows still hold every model.
  assert.equal(accountUsageQuotaStatus(incidentSnapshot({ sevenDay: 1 }), NOW_MS, { modelWindow: "Opus" }).kind, "exhausted");
  assert.equal(accountUsageQuotaStatus(incidentSnapshot({ rateLimited: true }), NOW_MS, { modelWindow: "Opus" }).kind, "exhausted");
  // Unseen model (Zephyr) scopes cleanly without a hardcoded family table.
  assert.deepEqual(claudeQuotaScopeFor({ runtime: "claude", model: "zephyr" }), { modelWindow: "zephyr" });
  assert.deepEqual(accountUsageQuotaStatus(zephyrSnapshot(), NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "opus" })), { kind: "clear" });
  assert.deepEqual(accountUsageQuotaStatus(zephyrSnapshot(), NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "zephyr" })), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  // Versioned structured names normalize to the family pool.
  assert.equal(claudeStructuredWindowName("Opus 4.6"), "Opus");
  assert.equal(claudeModelQuotaPool(claudeStructuredWindowName("Fable 5.2")!), "model:fable");
  assert.equal(claudeModelQuotaPool(claudeStructuredWindowName("Mythos")!), "model:mythos");
  assert.equal(claudeStructuredWindowName("  "), undefined);
  assert.equal(claudeStructuredWindowName("*"), undefined);
  const versioned = incidentSnapshot();
  (versioned as unknown as { windows: Array<{ scope?: { kind: string; name?: string } }> }).windows[1]!.scope = { kind: "model", name: "Opus 4.6" };
  assert.equal(accountUsageQuotaStatus(versioned, NOW_MS, { modelWindow: "Opus" }).kind, "exhausted");
  assert.equal(accountUsageQuotaStatus(versioned, NOW_MS, { modelWindow: "Fable" }).kind, "clear");
});

test("the held status names the model's weekly window and its reset", () => {
  const detail = formatProviderLimitHeldDetail({ resetsAt: RESET, modelWindow: "Fable" });
  assert.equal(detail, `The weekly Fable usage limit of this agent's provider account is used up; its messages wait until it resets (agents on other models keep running) (limit resets at ${RESET})`);
  assert.equal(
    formatProviderLimitHeldDetail({ resetsAt: RESET, rateLimitType: "seven_day" }),
    `The weekly usage limit of this agent's provider account is used up; its messages wait until it resets (limit resets at ${RESET})`,
  );
});

test("#107 / #161: per-model and unknown-model pools never cross-lock each other on shared:claude", () => {
  const ledger = new ProviderLimitLedger();
  const key = "shared:claude" as const;
  const record = (pool: string | undefined, untilMs: number): ProviderLimitBackoffRecord => ({ attempts: 1, reason: "rate_limited", untilMs, providerLimitKind: "quota_exhausted", ...(pool ? { pool } : {}), recordedAtMs: NOW_MS });
  const dora = claudeUnknownModelPool("dora");
  ledger.record(key, record("model:fable", NOW_MS + 60_000), { host: "legacy" });
  ledger.record(key, record("model:sonnet", NOW_MS + 120_000), { host: "legacy" });
  assert.equal(ledger.get(key, NOW_MS, dora), undefined, "other agents' model windows: not held");
  assert.equal(ledger.get(key, NOW_MS, "model:opus"), undefined, "Opus is not held by Fable or Sonnet");
  assert.equal(ledger.get(key, NOW_MS, "model:fable")?.pool, "model:fable");
  // Unknown model's own hit holds only itself.
  ledger.record(key, record(dora, NOW_MS + 30_000), { host: "legacy", agentId: "dora" });
  assert.equal(ledger.get(key, NOW_MS, dora)?.pool, dora);
  assert.equal(ledger.get(key, NOW_MS, claudeUnknownModelPool("eve")), undefined, "another agent of unknown model: not held");
  assert.ok(!providerLimitAppliesToPool({ pool: "model:fable" }, dora));
  assert.ok(providerLimitAppliesToPool({}, dora));
  assert.ok(!providerLimitAppliesToPool({ pool: "model:fable" }, "model:opus"));
});

test("the agent's model is its hydrated runtime config's, not the legacy config.model", () => {
  const config = {
    runtime: "claude",
    model: "sonnet",
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: { kind: "default" },
      model: { kind: "custom", name: "claude-opus-4-6" },
      mode: { kind: "default" },
    },
  } as unknown as Parameters<typeof providerLimitPoolForConfig>[0];
  assert.equal(providerLimitPoolForConfig(config), "model:opus");
  assert.deepEqual(claudeQuotaScopeFor(config), { modelWindow: "Opus" });
  assert.equal(providerLimitRecordPool("a", config, { modelWindow: "Opus" }), "model:opus");
  assert.equal(providerLimitRecordPool("a", config, {}), "model:opus");
});
