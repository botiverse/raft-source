// #proj-runtime:#102: a full Claude per-model window (Fable) holds only the
// agents on that model; the sign-in's account-level windows still hold all.
import assert from "node:assert/strict";
import { utcInstantFromDate, type AccountUsageSnapshot } from "@botiverse/oar";
import {
  claudeModelQuotaPool,
  claudeModelWindowName,
  claudeQuotaHitModelWindow,
  claudeQuotaScopeFor,
  claudeQuotaScopeForHold,
  claudeStructuredWindowName,
  claudeUnknownModelPool,
  rescopeClaudeQuotaToModelWindows,
} from "./claudeModelQuota";
import {
  ProviderLimitLedger,
  providerLimitAppliesToPool,
  providerLimitEvidencePool,
  providerLimitPoolForAgent,
  providerLimitPoolForConfig,
  providerLimitRecordPool,
  type ProviderLimitBackoffRecord,
} from "./providerLimitLedger";
import { accountUsageQuotaStatus, claudeModelScopedReading, fullWindowsResetAt } from "./runtimeAccountUsage/oarAdapter";
import { QUOTA_RESET_BACKOFF_MAX_MS, formatProviderLimitHeldDetail } from "./runtimeErrorDeliveryPolicy";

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

test("claudeModelWindowName: the agent's model (alias, full id, provider id, window name) to Claude's per-model window name", () => {
  const cases: Array<[string | null | undefined, string | undefined]> = [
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
    // Unknown: held by any of the sign-in's limits.
    ["default", undefined],
    ["", undefined],
    [null, undefined],
    [undefined, undefined],
    ["opusplan", undefined],
    ["test-model", undefined],
    ["magnum-opusx", undefined],
  ];
  for (const [model, expected] of cases) assert.equal(claudeModelWindowName(model), expected, String(model));
  assert.equal(claudeModelQuotaPool("Fable"), "model:fable");
});

test("claudeQuotaHitModelWindow: the window type names the model; else the refusal text; an account window is none", () => {
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_opus" }), "Opus");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_sonnet" }), "Sonnet");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_fable" }), "Fable");
  assert.equal(claudeQuotaHitModelWindow({ text: "You've reached your Fable limit. Switch to another model, or manage usage credits at claude.ai." }), "Fable");
  assert.equal(claudeQuotaHitModelWindow({ text: "You've reached your Opus limit" }), "Opus");
  // Account-level windows hold the whole sign-in.
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day", text: "You've reached your Fable limit" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "five_hour" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_overage_included" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ text: "You've reached your weekly limit" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ text: "You've hit your usage limit. Try again later." }), undefined);
  assert.equal(claudeQuotaHitModelWindow({}), undefined);
});

test("providerLimitRecordPool: a Claude hit is the sign-in's unless it names the agent's own model window; other runtimes unchanged", () => {
  const fable = { runtime: "claude", model: "fable" };
  assert.equal(providerLimitPoolForConfig(fable), "model:fable");
  assert.equal(providerLimitRecordPool("kirby", fable, { modelWindow: "Fable" }), "model:fable");
  assert.equal(providerLimitEvidencePool("kirby", fable, { modelWindow: "Fable" }), undefined, "a known model: one record");
  assert.equal(providerLimitRecordPool("kirby", fable, {}), undefined, "an account window or an unnamed one: the whole sign-in");
  assert.equal(providerLimitRecordPool("kirby", fable, { modelWindow: "Opus" }), undefined, "another model's window than the agent's: not trusted as scoped");
  // #proj-runtime:#107: an unknown model records a named window in its own pool, and the named window as evidence.
  const unknown = { runtime: "claude", model: "default" };
  assert.equal(providerLimitRecordPool("dora", unknown, { modelWindow: "Fable" }), "self:dora", "unknown model: only it waits");
  assert.equal(providerLimitEvidencePool("dora", unknown, { modelWindow: "Fable" }), "model:fable", "the refusal named Fable: Fable's agents wait too");
  assert.equal(providerLimitRecordPool("dora", unknown, {}), undefined, "unknown model, unnamed window: the whole sign-in");
  assert.equal(providerLimitEvidencePool("dora", unknown, {}), undefined);
  assert.equal(providerLimitPoolForAgent("dora", unknown), claudeUnknownModelPool("dora"));
  assert.equal(providerLimitPoolForConfig(unknown), undefined, "no agent (a preflight): only the sign-in's limits");
  assert.equal(providerLimitRecordPool("p", { runtime: "pi", model: "anthropic/claude-opus" }, undefined), "provider:anthropic");
  assert.equal(providerLimitRecordPool("c", { runtime: "codex", model: "gpt-5.4" }, { modelWindow: "Opus" }), undefined);
  assert.equal(providerLimitEvidencePool("c", { runtime: "codex", model: "gpt-5.4" }, { modelWindow: "Opus" }), undefined);
});

test("an unknown-model agent's hold whose refusal named a window reads usage against that window", () => {
  const unknown = { runtime: "claude", model: "default" };
  const snapshot = incidentSnapshot();
  // Named Fable: Fable's reset is its end (with the account's), not "unusable" for ever.
  assert.deepEqual(claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" }), { modelWindow: "Fable" });
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" })), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Fable" })), RESET);
  // Named Opus while only Fable is full: clear.
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeForHold(unknown, { modelWindow: "Opus" })), { kind: "clear" });
  // Nothing named: as before.
  assert.deepEqual(claudeQuotaScopeForHold(unknown, {}), {});
  assert.deepEqual(claudeQuotaScopeForHold(unknown, undefined), {});
  // A known model keeps its own window; another runtime gets none.
  assert.deepEqual(claudeQuotaScopeForHold({ runtime: "claude", model: "opus" }, { modelWindow: "Fable" }), { modelWindow: "Opus" });
  assert.deepEqual(claudeQuotaScopeForHold({ runtime: "codex", model: "gpt-5.4" }, { modelWindow: "Fable" }), {});
});

test("the incident's reading: an Opus agent's quota is clear, a Fable agent's is used up until the Fable reset; without a model it stays unusable", () => {
  const snapshot = incidentSnapshot();
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "opus" })), { kind: "clear" });
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "fable" })), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS, { modelWindow: "Fable" }), RESET);
  assert.equal(fullWindowsResetAt(snapshot, NOW_MS), undefined, "the account's windows have room");
  // Unchanged: no model, another runtime.
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS), { kind: "unusable" });
  assert.deepEqual(claudeQuotaScopeFor({ runtime: "codex", model: "gpt-5.4" }), {});
  assert.deepEqual(accountUsageQuotaStatus(snapshot, NOW_MS, claudeQuotaScopeFor({ runtime: "claude", model: "default" })), { kind: "unusable" });
  // The account's own window full still holds every model.
  assert.equal(accountUsageQuotaStatus(incidentSnapshot({ sevenDay: 1 }), NOW_MS, { modelWindow: "Opus" }).kind, "exhausted");
  assert.equal(accountUsageQuotaStatus(incidentSnapshot({ rateLimited: true }), NOW_MS, { modelWindow: "Opus" }).kind, "exhausted");
});

test("claudeModelScopedReading: the full per-model windows while the account has room; nothing when the account is full or a full window is not one model's", () => {
  assert.deepEqual(claudeModelScopedReading(incidentSnapshot(), NOW_MS), { fullModelWindows: [{ name: "Fable", pool: "model:fable", resetsAt: RESET }] });
  assert.deepEqual(claudeModelScopedReading(incidentSnapshot({ fable: 0.5 }), NOW_MS), { fullModelWindows: [] });
  assert.equal(claudeModelScopedReading(incidentSnapshot({ sevenDay: 1 }), NOW_MS), undefined);
  assert.equal(claudeModelScopedReading(incidentSnapshot({ rateLimited: true }), NOW_MS), undefined);
  assert.equal(claudeModelScopedReading({ kind: "unsupported" } as AccountUsageSnapshot, NOW_MS), undefined);
  const group = incidentSnapshot();
  (group as unknown as { windows: unknown[] }).windows.push({ label: "Current week (all Claude)", usedRatio: 1, scope: { kind: "models", name: "Claude" } });
  assert.equal(claudeModelScopedReading(group, NOW_MS), undefined);
});

test("rescopeClaudeQuotaToModelWindows: the incident's whole-sign-in hold becomes Fable's until its reset; Opus is no longer held", () => {
  const ledger = new ProviderLimitLedger();
  const key = "shared:claude" as const;
  const whole: ProviderLimitBackoffRecord = {
    attempts: 3,
    reason: "rate_limited",
    untilMs: Date.parse(RESET),
    providerLimitKind: "quota_exhausted",
    resetsAt: RESET,
    recordedAtMs: NOW_MS - 10 * 60 * 60_000,
  };
  ledger.record(key, whole, { host: "legacy", agentId: "kirby" });
  assert.equal(ledger.get(key, NOW_MS, "model:opus")?.untilMs, Date.parse(RESET), "before: Ray on Opus is held");
  const changes: string[] = [];
  ledger.subscribe((change) => { changes.push(`${change.kind}:${"record" in change && "pool" in change.record ? change.record.pool ?? "" : ""}`); });

  const reading = claudeModelScopedReading(incidentSnapshot(), NOW_MS)!;
  const { recorded, released } = rescopeClaudeQuotaToModelWindows(ledger, key, reading.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "oar", agentId: "ray" } });
  assert.equal(recorded.length, 1);
  assert.equal(released.length, 1);
  assert.deepEqual(changes, ["recorded:model:fable", "released:"], "Fable's limit is recorded before the whole one ends");
  assert.equal(ledger.get(key, NOW_MS, "model:opus"), undefined, "Ray on Opus runs");
  assert.equal(ledger.get(key, NOW_MS, undefined), undefined, "the whole sign-in's hold is gone");
  assert.equal(ledger.get(key, NOW_MS, claudeUnknownModelPool("dora")), undefined, "#107: an agent of unknown model is not held by Fable's window");
  const fable = ledger.get(key, NOW_MS, "model:fable");
  assert.equal(fable?.untilMs, Date.parse(RESET), "Fable's agents wait until its window's reset");
  assert.equal(fable?.modelWindow, "Fable");
  assert.equal(fable?.attempts, 3);
  assert.equal(fable?.recordedAtMs, whole.recordedAtMs);

  // Again: nothing left to re-scope.
  assert.deepEqual(rescopeClaudeQuotaToModelWindows(ledger, key, reading.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "oar" } }), { recorded: [], released: [] });
});

test("rescopeClaudeQuotaToModelWindows: never a hit newer than the read, never without a full model window; a window without a reset waits at most the cap", () => {
  const key = "shared:claude" as const;
  const hit = (recordedAtMs: number): ProviderLimitBackoffRecord => ({ attempts: 1, reason: "rate_limited", untilMs: NOW_MS + 60_000, providerLimitKind: "quota_exhausted", recordedAtMs });
  const newer = new ProviderLimitLedger();
  newer.record(key, hit(NOW_MS + 1), { host: "legacy" });
  const reading = claudeModelScopedReading(incidentSnapshot(), NOW_MS)!;
  assert.deepEqual(rescopeClaudeQuotaToModelWindows(newer, key, reading.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS + 2, source: { host: "legacy" } }).released, []);
  const noneFull = new ProviderLimitLedger();
  noneFull.record(key, hit(NOW_MS - 1), { host: "legacy" });
  assert.deepEqual(rescopeClaudeQuotaToModelWindows(noneFull, key, [], { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "legacy" } }).released, []);
  assert.ok(noneFull.has(key));
  const noReset = new ProviderLimitLedger();
  noReset.record(key, hit(NOW_MS - 1), { host: "legacy" });
  rescopeClaudeQuotaToModelWindows(noReset, key, [{ name: "Fable", pool: "model:fable" }], { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "legacy" } });
  assert.equal(noReset.get(key, NOW_MS, "model:fable")?.untilMs, NOW_MS + QUOTA_RESET_BACKOFF_MAX_MS);
});

test("the held status names the model's weekly window and its reset", () => {
  const detail = formatProviderLimitHeldDetail({ resetsAt: RESET, modelWindow: "Fable" });
  assert.equal(detail, `The weekly Fable usage limit of this agent's provider account is used up; its messages wait until it resets (agents on other models keep running) (limit resets at ${RESET})`);
  // Unchanged without a model window.
  assert.equal(
    formatProviderLimitHeldDetail({ resetsAt: RESET, rateLimitType: "seven_day" }),
    `The weekly usage limit of this agent's provider account is used up; its messages wait until it resets (limit resets at ${RESET})`,
  );
});

test("#107: an agent of unknown Claude model inherits no other agent's model window; only the sign-in's limits and its own hit hold it", () => {
  const ledger = new ProviderLimitLedger();
  const key = "shared:claude" as const;
  const record = (pool: string | undefined, untilMs: number): ProviderLimitBackoffRecord => ({ attempts: 1, reason: "rate_limited", untilMs, providerLimitKind: "quota_exhausted", ...(pool ? { pool } : {}), recordedAtMs: NOW_MS });
  const dora = claudeUnknownModelPool("dora");
  ledger.record(key, record("model:fable", NOW_MS + 60_000), { host: "legacy" });
  ledger.record(key, record("model:sonnet", NOW_MS + 120_000), { host: "legacy" });
  assert.equal(ledger.get(key, NOW_MS, dora), undefined, "other agents' model windows: not held");
  assert.equal(ledger.get(key, NOW_MS, "model:opus"), undefined);
  assert.equal(ledger.get(key, NOW_MS, "model:fable")?.pool, "model:fable");
  // Its own hit holds it, and only it.
  ledger.record(key, record(dora, NOW_MS + 30_000), { host: "legacy", agentId: "dora" });
  assert.equal(ledger.get(key, NOW_MS, dora)?.pool, dora);
  assert.equal(ledger.get(key, NOW_MS, claudeUnknownModelPool("eve")), undefined, "another agent of unknown model: not held");
  // The sign-in's own limit holds everyone.
  ledger.record(key, record(undefined, NOW_MS + 90_000), { host: "legacy" });
  assert.equal(ledger.get(key, NOW_MS, claudeUnknownModelPool("eve"))?.pool, undefined);
  assert.ok(!providerLimitAppliesToPool({ pool: "model:fable" }, dora));
  assert.ok(providerLimitAppliesToPool({}, dora));
  assert.ok(!providerLimitAppliesToPool({ pool: "model:fable" }, "model:opus"));
});

test("rescopeClaudeQuotaToModelWindows: a refusal that named an account window is not re-scoped; a newer pool hit keeps its time", () => {
  const key = "shared:claude" as const;
  const reading = claudeModelScopedReading(incidentSnapshot(), NOW_MS)!;
  const account = new ProviderLimitLedger();
  account.record(key, { attempts: 1, reason: "rate_limited", untilMs: NOW_MS + 60_000, providerLimitKind: "quota_exhausted", rateLimitType: "seven_day", recordedAtMs: NOW_MS - 1 }, { host: "legacy" });
  assert.deepEqual(rescopeClaudeQuotaToModelWindows(account, key, reading.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "legacy" } }).released, []);

  const both = new ProviderLimitLedger();
  both.record(key, { attempts: 1, reason: "rate_limited", untilMs: NOW_MS + 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: NOW_MS - 10_000 }, { host: "legacy" });
  both.record(key, { attempts: 1, reason: "rate_limited", untilMs: Date.parse(RESET), providerLimitKind: "quota_exhausted", pool: "model:fable", modelWindow: "Fable", recordedAtMs: NOW_MS - 1_000 }, { host: "legacy" });
  rescopeClaudeQuotaToModelWindows(both, key, reading.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "legacy" } });
  assert.equal(both.get(key, NOW_MS, "model:fable")?.recordedAtMs, NOW_MS - 1_000);
  assert.equal(both.get(key, NOW_MS, "model:opus"), undefined);
});

// Tenny's review: structured window names are taken as given, not from a family table.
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

test("an unseen model's window (Zephyr) from a reading or a rateLimitType is scoped to model:zephyr; the text source stays known families only", () => {
  // Classification: an Opus agent is clear; the unseen model's own reading is exhausted.
  assert.deepEqual(accountUsageQuotaStatus(zephyrSnapshot(), NOW_MS, { modelWindow: "Opus" }), { kind: "clear" });
  assert.deepEqual(accountUsageQuotaStatus(zephyrSnapshot(), NOW_MS, { modelWindow: "zephyr" }), { kind: "exhausted", fullWindowCount: 1, resetsAt: RESET });
  assert.deepEqual(claudeModelScopedReading(zephyrSnapshot(), NOW_MS), { fullModelWindows: [{ name: "Zephyr", pool: "model:zephyr", resetsAt: RESET }] });
  // Refusal: `seven_day_<x>` as given; one pool with the reading's "Zephyr".
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_zephyr" }), "zephyr");
  assert.equal(claudeModelQuotaPool(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_zephyr" })!), claudeModelQuotaPool("Zephyr"));
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_fable" }), "Fable", "a known family keeps Claude's spelling");
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_overage_included" }), undefined);
  // Text: known families only.
  assert.equal(claudeQuotaHitModelWindow({ text: "You've reached your Zephyr limit" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ text: "You've reached your weekly limit" }), undefined);
  // #107: an agent whose model is unmatched reads its own pool; its own hit naming zephyr is evidence for model:zephyr.
  assert.equal(providerLimitPoolForAgent("z", { runtime: "claude", model: "zephyr" }), "self:z");
  assert.equal(providerLimitEvidencePool("z", { runtime: "claude", model: "zephyr" }, { modelWindow: "zephyr" }), "model:zephyr");

  // Re-scope: a whole-sign-in hold becomes Zephyr's; Opus runs, and (#107) so does an unknown-model agent.
  const ledger = new ProviderLimitLedger();
  const key = "shared:claude" as const;
  ledger.record(key, { attempts: 1, reason: "rate_limited", untilMs: Date.parse(RESET), providerLimitKind: "quota_exhausted", recordedAtMs: NOW_MS - 1_000 }, { host: "legacy" });
  const { released } = rescopeClaudeQuotaToModelWindows(ledger, key, claudeModelScopedReading(zephyrSnapshot(), NOW_MS)!.fullModelWindows, { readStartedAtMs: NOW_MS, nowMs: NOW_MS, source: { host: "legacy" } });
  assert.equal(released.length, 1);
  assert.equal(ledger.get(key, NOW_MS, "model:opus"), undefined);
  assert.equal(ledger.get(key, NOW_MS, "model:zephyr")?.untilMs, Date.parse(RESET));
  assert.equal(ledger.get(key, NOW_MS, claudeUnknownModelPool("z")), undefined);
});

// Otter's review: structured names normalise through the known families first; the agent's model is its hydrated one.
test("structured window names: a known family with a version lands in its pool; a new family by its own name; non-model weekly types are not models", () => {
  assert.equal(claudeStructuredWindowName("Opus 4.6"), "Opus");
  assert.equal(claudeModelQuotaPool(claudeStructuredWindowName("Fable 5.2")!), "model:fable");
  assert.equal(claudeModelQuotaPool(claudeStructuredWindowName("Mythos")!), "model:mythos");
  assert.equal(claudeStructuredWindowName("  "), undefined);
  assert.equal(claudeStructuredWindowName("*"), undefined);
  const versioned = incidentSnapshot();
  (versioned as unknown as { windows: Array<{ scope?: { kind: string; name?: string } }> }).windows[1]!.scope = { kind: "model", name: "Opus 4.6" };
  assert.deepEqual(claudeModelScopedReading(versioned, NOW_MS)?.fullModelWindows.map((window) => window.pool), ["model:opus"]);
  assert.deepEqual(accountUsageQuotaStatus(versioned, NOW_MS, { modelWindow: "Opus" }).kind, "exhausted", "Opus 4.6's window is the Opus agent's own");
  assert.deepEqual(accountUsageQuotaStatus(versioned, NOW_MS, { modelWindow: "Fable" }).kind, "clear");
  for (const type of ["seven_day_cowork", "seven_day_overage", "seven_day_extra", "seven_day_all", "seven_day_oauth", "seven_day_oauth_apps", "seven_day_overage_included"]) {
    assert.equal(claudeQuotaHitModelWindow({ rateLimitType: type, text: "You've reached your Fable limit" }), undefined, type);
  }
  assert.equal(claudeQuotaHitModelWindow({ rateLimitType: "seven_day_mythos" }), "mythos");
});

test("limit text: 'reached' or 'hit', any case, known families only", () => {
  assert.equal(claudeQuotaHitModelWindow({ text: "You've hit your weekly limit" }), undefined, "the whole sign-in");
  assert.equal(claudeQuotaHitModelWindow({ text: "You've hit your usage limit" }), undefined);
  assert.equal(claudeQuotaHitModelWindow({ text: "You've hit your Fable limit" }), "Fable");
  assert.equal(claudeQuotaHitModelWindow({ text: "You've hit your Opus weekly limit · resets Nov 18" }), "Opus");
  assert.equal(claudeQuotaHitModelWindow({ text: "you've REACHED your weekly sonnet limit" }), "Sonnet");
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
  assert.equal(providerLimitRecordPool("a", config, { modelWindow: "Sonnet" }), undefined, "the legacy model's window is not this agent's");
});
