// #proj-runtime:#88: multi-pool / multi-provider runtimes (Antigravity's
// Gemini vs Claude vs GPT pools; Pi/OpenCode/DSH `<provider>/<model>`
// prefixes) scope shared provider-limit holds to the failing quota pool
// instead of holding unrelated models on the same machine sign-in.
import assert from "node:assert/strict";
import {
  ProviderLimitLedger,
  isAccountUsageQuotaLookupEligible,
  isKimiManagedQuotaPool,
  providerLimitAppliesToPool,
  providerLimitCredentialKey,
  providerLimitModelOutputReleasesRecord,
  providerLimitPoolForConfig,
  providerLimitPoolForModel,
  providerLimitRecordPool,
  resolveKimiModelProviderFromToml,
  workerProviderLimitCredentialKey,
  type ProviderLimitBackoffRecord,
  type ProviderLimitChange,
} from "./providerLimitLedger";

const limit = (overrides: Partial<ProviderLimitBackoffRecord> = {}): ProviderLimitBackoffRecord => ({
  attempts: 1,
  reason: "rate_limited",
  untilMs: 10_000,
  providerLimitKind: "quota_exhausted",
  recordedAtMs: 1_000,
  ...overrides,
});

test("providerLimitPoolForModel splits Antigravity by model family and multi-provider runtimes by provider prefix", () => {
  assert.equal(providerLimitPoolForModel("antigravity", "claude-opus-5-5"), "claude");
  assert.equal(providerLimitPoolForModel("antigravity", "claude-sonnet-5-5"), "claude");
  assert.equal(providerLimitPoolForModel("antigravity", "gemini-4-neon"), "gemini");
  assert.equal(providerLimitPoolForModel("antigravity", "gemini-3.8-flash"), "gemini");
  assert.equal(providerLimitPoolForModel("antigravity", "google/gemini-2.5-pro"), "gemini");
  assert.equal(providerLimitPoolForModel("antigravity", "gpt-oss-120b-medium"), "gpt");
  assert.equal(providerLimitPoolForModel("antigravity", "o3-mini"), "gpt");
  assert.equal(providerLimitPoolForModel("antigravity", "default"), undefined);
  assert.equal(providerLimitPoolForModel("antigravity", null), undefined);
  assert.equal(providerLimitPoolForModel("antigravity", "custom-model-x"), "model:custom-model-x");

  assert.equal(providerLimitPoolForModel("pi", "anthropic/claude-opus-5-5"), "provider:anthropic");
  assert.equal(providerLimitPoolForModel("pi", "openai/gpt-5"), "provider:openai");
  assert.equal(providerLimitPoolForModel("opencode", "google/gemini-4-neon"), "provider:google");
  assert.equal(providerLimitPoolForModel("dsh", "deepseek-official/deepseek-flash"), "provider:deepseek-official");
  assert.equal(providerLimitPoolForModel("pi", "default"), undefined);

  // #proj-runtime:#102: Claude's per-model weekly window (only a hit on it is recorded there: providerLimitRecordPool).
  assert.equal(providerLimitPoolForModel("claude", "claude-opus-5-5"), "model:opus");
  assert.equal(providerLimitPoolForModel("claude", "fable"), "model:fable");
  assert.equal(providerLimitPoolForModel("claude", "default"), undefined, "#107: unknown model, no agent: only the sign-in's limits");
  assert.equal(providerLimitPoolForModel("claude", "default", "dora"), "self:dora", "#107: unknown model: its own pool");

  // Single-provider runtimes keep credential-wide limits (undefined pool).
  assert.equal(providerLimitPoolForModel("codex", "gpt-5.4"), undefined);
  assert.equal(providerLimitPoolForModel("grok", "grok-4.5"), undefined);
});

test("ProviderLimitLedger isolates quota pools on shared:antigravity while credentials_changed releases every pool", () => {
  const ledger = new ProviderLimitLedger();
  const events: ProviderLimitChange[] = [];
  ledger.subscribe((change) => events.push(change));

  const claudeLimit = limit({ pool: "claude", untilMs: 20_000, recordedAtMs: 1_000 });
  ledger.record("shared:antigravity", claudeLimit, { host: "oar", agentId: "agy-claude" });

  // Claude agents are held; Gemini and GPT agents on the same sign-in are not.
  assert.equal(ledger.get("shared:antigravity", 2_000, "claude")?.untilMs, 20_000);
  assert.equal(ledger.get("shared:antigravity", 2_000, "gemini"), undefined);
  assert.equal(ledger.get("shared:antigravity", 2_000, "gpt"), undefined);
  assert.equal(ledger.get("shared:antigravity", 2_000, undefined), undefined);

  // Gemini model output releasing only its own pool never clears Claude's hold.
  const releasedByGemini = ledger.releaseMatching(
    "shared:antigravity",
    "model_output",
    { host: "oar", agentId: "agy-gemini" },
    (record) => providerLimitAppliesToPool(record, "gemini"),
  );
  assert.equal(releasedByGemini.length, 0);
  assert.equal(ledger.get("shared:antigravity", 2_000, "claude")?.untilMs, 20_000);

  // Recording a separate Gemini limit tracks independently without colliding with Claude's attempts or deadline.
  ledger.record("shared:antigravity", limit({ pool: "gemini", untilMs: 15_000, recordedAtMs: 3_000 }), { host: "oar", agentId: "agy-gemini" });
  assert.equal(ledger.get("shared:antigravity", 4_000, "claude")?.untilMs, 20_000);
  assert.equal(ledger.get("shared:antigravity", 4_000, "gemini")?.untilMs, 15_000);

  // Web login / credential change releases every pool on the shared credential.
  const releasedAll = ledger.releaseMatching("shared:antigravity", "credentials_changed", { host: "legacy" });
  assert.equal(releasedAll.length, 2);
  assert.equal(ledger.has("shared:antigravity"), false);
  assert.equal(ledger.hasAny(), false);
  assert.equal(events.filter((e) => e.kind === "released").length, 2);
});

test("whole-credential limits (no pool) still apply to every pool and win when longer", () => {
  const ledger = new ProviderLimitLedger();
  ledger.record("shared:antigravity", limit({ untilMs: 30_000 }), { host: "oar", agentId: "agy-default" });
  assert.equal(ledger.get("shared:antigravity", 2_000, "gemini")?.untilMs, 30_000);
  assert.equal(ledger.get("shared:antigravity", 2_000, "claude")?.untilMs, 30_000);
  assert.equal(ledger.get("shared:antigravity", 2_000)?.untilMs, 30_000);

  // Longer pool-specific limit takes precedence for that pool.
  ledger.record("shared:antigravity", limit({ pool: "claude", untilMs: 50_000 }), { host: "oar", agentId: "agy-claude" });
  assert.equal(ledger.get("shared:antigravity", 2_000, "claude")?.untilMs, 50_000);
  assert.equal(ledger.get("shared:antigravity", 2_000, "gemini")?.untilMs, 30_000);
});

test("releaseMatching with nowMs prunes expired records instead of emitting spurious releases", () => {
  const ledger = new ProviderLimitLedger();
  const events: ProviderLimitChange[] = [];
  ledger.subscribe((change) => events.push(change));
  ledger.set("shared:antigravity", limit({ pool: "claude", untilMs: 10_000, recordedAtMs: 1_000 }));
  const pastMemory = 10_000 + 60 * 60_000;
  const released = ledger.releaseMatching("shared:antigravity", "model_output", { host: "oar" }, () => true, pastMemory);
  assert.equal(released.length, 0);
  assert.equal(events.length, 0);
  assert.equal(ledger.hasAny(), false);
});

test("#proj-runtime:#95: Kimi config.toml provider pools isolate distinct profiles/accounts while grouping models on the same provider", () => {
  const sampleToml = `
default_model = "kimi-code/k3.1-pro"

[providers."managed:kimi-code"]
type = "kimi"

[providers."kimi-code-ccs-928addb1"]
type = "kimi"

[models."kimi-code/k3.1-pro"]
provider = "managed:kimi-code"
model = "k3.1-pro"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"
model = "kimi-for-coding"

[models."kimi-code-ccs-928addb1"]
provider = "kimi-code-ccs-928addb1"
model = "k3.1-pro"

[models."kimi-code"]
provider = "managed:kimi-code"
model = "k3.1-pro"
`;

  // Models sharing managed:kimi-code (including default_model) map to the same pool.
  assert.equal(resolveKimiModelProviderFromToml("kimi-code/k3.1-pro", sampleToml), "provider:managed:kimi-code");
  assert.equal(resolveKimiModelProviderFromToml("kimi-code/kimi-for-coding", sampleToml), "provider:managed:kimi-code");
  assert.equal(resolveKimiModelProviderFromToml("kimi-code", sampleToml), "provider:managed:kimi-code");
  assert.equal(resolveKimiModelProviderFromToml("default", sampleToml), "provider:managed:kimi-code");
  assert.equal(resolveKimiModelProviderFromToml(undefined, sampleToml), "provider:managed:kimi-code");

  // Distinct provider profile maps to its own isolated pool (Hands bf60dfa9).
  assert.equal(resolveKimiModelProviderFromToml("kimi-code-ccs-928addb1", sampleToml), "provider:kimi-code-ccs-928addb1");

  // providerLimitPoolForConfig prefers config.toml, falls back to <prefix>/<leaf> when missing.
  const readToml = () => sampleToml;
  assert.equal(
    providerLimitPoolForConfig({ runtime: "kimi-sdk", model: "kimi-code-ccs-928addb1" }, { readKimiConfigToml: readToml }),
    "provider:kimi-code-ccs-928addb1",
  );
  assert.equal(
    providerLimitPoolForConfig({ runtime: "kimi-sdk", model: "kimi-code" }, { readKimiConfigToml: readToml }),
    "provider:managed:kimi-code",
  );
  assert.equal(
    providerLimitPoolForConfig({ runtime: "kimi-sdk", model: "kimi-code-ccs-928addb1/k3.1-pro" }, { readKimiConfigToml: () => null }),
    "provider:kimi-code-ccs-928addb1",
  );
  assert.equal(
    providerLimitPoolForConfig({ runtime: "kimi-sdk", model: "default" }, { readKimiConfigToml: () => null }),
    undefined,
  );

  assert.equal(isKimiManagedQuotaPool(undefined), true);
  assert.equal(isKimiManagedQuotaPool("provider:managed:kimi-code"), true);
  assert.equal(isKimiManagedQuotaPool("provider:kimi-code"), true);
  assert.equal(isKimiManagedQuotaPool("provider:kimi-code-ccs-928addb1"), false);

  // Ledger isolation: quota exhaustion on kimi-code-ccs-928addb1 never holds managed:kimi-code.
  const ledger = new ProviderLimitLedger();
  ledger.record("shared:kimi", limit({ pool: "provider:kimi-code-ccs-928addb1", untilMs: 20_000 }), { host: "legacy", agentId: "a1" });
  assert.equal(ledger.get("shared:kimi", 2_000, "provider:kimi-code-ccs-928addb1")?.untilMs, 20_000);
  assert.equal(ledger.get("shared:kimi", 2_000, "provider:managed:kimi-code"), undefined);

  // TOML edge cases: trailing comments, spaces around dots/brackets, single quotes, v2 runtimeConfig envVars.
  const trickyToml = `
default_model = 'acct-a/k3' # comment
[ models . 'acct-a/k3' ] # trailing comment
provider = 'provider-a'
[models."acct-b/k3"] # another comment
provider = "provider-b"
`;
  assert.equal(resolveKimiModelProviderFromToml("default", trickyToml), "provider:provider-a");
  assert.equal(resolveKimiModelProviderFromToml("acct-b/k3", trickyToml), "provider:provider-b");

  // v2 runtimeConfig envVars KIMI_CODE_HOME is resolved consistently.
  let seenHome = "";
  assert.equal(
    providerLimitPoolForConfig(
      {
        runtime: "kimi-sdk",
        model: "acct-b/k3",
        runtimeConfig: {
          version: 1,
          runtime: "kimi-sdk",
          model: { kind: "custom", name: "acct-b/k3" },
          mode: { kind: "default" },
          envVars: { KIMI_CODE_HOME: "/tmp/custom-kimi-home" },
        },
      },
      {
        readKimiConfigToml: (home) => {
          seenHome = home;
          return trickyToml;
        },
      },
    ),
    "provider:provider-b",
  );
  assert.equal(seenHome, "/tmp/custom-kimi-home");

  // Account-usage lookup eligibility: own folder stays eligible; API keys, custom providers, OAuth-host overrides, and non-managed Kimi pools are excluded.
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "default" }, "provider:managed:kimi-code"), true);
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "default", envVars: { KIMI_CODE_HOME: "/srv/kimi" } }, undefined), true);
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "default", envVars: { KIMI_API_KEY: "sk-1" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "default", envVars: { KIMI_MODEL_NAME: "m" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "default", envVars: { KIMI_CODE_BASE_URL: "https://custom.example" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("kimi", { runtime: "kimi-sdk", model: "kimi-code-ccs-928addb1" }, "provider:kimi-code-ccs-928addb1"), false);
  assert.equal(isAccountUsageQuotaLookupEligible("grok", { runtime: "grok", model: "default", envVars: { XAI_API_KEY: "xai-1" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("grok", { runtime: "grok", model: "default", envVars: { GROK_HOME: "/srv/grok" } }, undefined), true);
  assert.equal(isAccountUsageQuotaLookupEligible("antigravity", { runtime: "antigravity", model: "default" }, undefined), true);

  // #proj-runtime:#146: CLAUDE_CODE_OAUTH_TOKEN (and its FD form) bypasses on-disk OAuth and shared:claude.
  const claudeCfg = (envVars: Record<string, string> | null = null) => ({
    name: "a",
    displayName: "a",
    description: null,
    runtime: "claude",
    model: "sonnet",
    reasoningEffort: null,
    envVars,
    sessionId: null,
    serverUrl: "https://raft.example.test",
    authToken: "tok",
  });
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet" }, undefined), true);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CONFIG_DIR: "/srv/claude" } }, undefined), true);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CODE_OAUTH_TOKEN: "   " } }, undefined), true);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CONFIG_DIR: "/srv/claude", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "sk-ant-ort01-test" } }, undefined), false);
  assert.equal(isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet", envVars: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" } }, undefined), false);
  assert.equal(providerLimitCredentialKey("agent-default", claudeCfg()), "shared:claude");
  assert.equal(providerLimitCredentialKey("agent-whitespace", claudeCfg({ CLAUDE_CODE_OAUTH_TOKEN: "   " })), "shared:claude");
  assert.equal(
    providerLimitCredentialKey("agent-oauth-token", claudeCfg({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" })),
    "agent:agent-oauth-token",
  );
  assert.equal(
    providerLimitCredentialKey("agent-oauth-refresh", claudeCfg({ CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "sk-ant-ort01-test" })),
    "agent:agent-oauth-refresh",
  );
  assert.equal(
    providerLimitCredentialKey("agent-oauth-fd", claudeCfg({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" })),
    "agent:agent-oauth-fd",
  );
  assert.equal(
    workerProviderLimitCredentialKey("parent-agent", claudeCfg({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" }), true),
    "agent:parent-agent:worker:claude",
  );
});

test("#proj-runtime:#152: Claude slash-prefixed gateway models use their own provider pool, skip OAuth usage lookup, and peer model_output never releases transient_rate_limit", () => {
  assert.equal(providerLimitPoolForModel("claude", "zcode/GLM-5.4", "b8e6644b"), "provider:zcode");
  assert.equal(providerLimitPoolForModel("claude", "claude-sonnet-4-6", "a1"), "model:sonnet");
  assert.equal(
    providerLimitRecordPool("b8e6644b", { runtime: "claude", model: "zcode/GLM-5.4" }, undefined),
    "provider:zcode",
  );
  assert.equal(
    isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "zcode/GLM-5.4" }, "provider:zcode"),
    false,
  );
  assert.equal(
    isAccountUsageQuotaLookupEligible("claude", { runtime: "claude", model: "sonnet" }, "model:sonnet"),
    true,
  );

  // Shared ledger: peer model_output releases quota_exhausted, never another agent's transient_rate_limit.
  const ledger = new ProviderLimitLedger({ now: () => 1_000 });
  const stored = ledger.record(
    "shared:claude",
    limit({ providerLimitKind: "transient_rate_limit", recordedAtMs: 1_000, untilMs: 60_000 }),
    { host: "legacy", agentId: "agent-a" },
  );
  assert.equal(stored.sourceAgentId, "agent-a");
  assert.equal(
    providerLimitModelOutputReleasesRecord(stored, { agentId: "agent-b", pool: "model:sonnet", turnStartedAtMs: 2_000, keyKind: "shared" }),
    false,
    "peer model_output must not reset another agent's transient_rate_limit",
  );
  assert.equal(
    providerLimitModelOutputReleasesRecord(stored, { agentId: "agent-a", pool: "model:sonnet", turnStartedAtMs: 2_000, keyKind: "shared" }),
    true,
    "the throttled agent's own model_output clears its transient_rate_limit",
  );
  assert.equal(
    providerLimitModelOutputReleasesRecord(
      { ...stored, providerLimitKind: "quota_exhausted" },
      { agentId: "agent-b", pool: "model:sonnet", turnStartedAtMs: 2_000, keyKind: "shared" },
    ),
    true,
    "peer model_output still releases a shared quota_exhausted window",
  );
});
