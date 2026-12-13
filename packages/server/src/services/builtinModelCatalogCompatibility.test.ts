import assert from "node:assert/strict";
import type { BuiltInRuntimeProviderId, RuntimeConfig } from "@botiverse/raft-shared";
import {
  BuiltInModelCatalogError,
  assertBuiltInPresetSupportedByCatalog,
  builtInCatalogSelection,
  builtInPresetSelectionChanged,
  filterBuiltInPiFormOptionSourceForCatalog,
} from "./builtinModelCatalogCompatibility";
import { buildBuiltInPiFormOptionSource } from "./runtimeFormDefinitionService";

const preset = (
  model: string,
  providerId: BuiltInRuntimeProviderId = "openrouter",
): RuntimeConfig => ({
  version: 1,
  runtime: "builtin",
  provider: { kind: "preset", providerId, apiKey: "secret" },
  model: { kind: "preset", id: model },
  mode: { kind: "default" },
  hostUserState: "forbidden",
});

const live = (models: string[], metadata = true) => ({
  kind: "live" as const,
  value: {
    models: models.map((id) => ({ id, label: id })),
    ...(metadata
      ? {
          catalog: {
            protocolVersion: 1 as const,
            runtime: "builtin" as const,
            runtimeVersion: "0.84.3",
          },
        }
      : {}),
  },
});

test("new Server rejects a legacy Built-in live list without provenance", () => {
  assert.throws(
    () =>
      assertBuiltInPresetSupportedByCatalog(
        preset("model-a"),
        live(["model-a"], false),
        {
          machineId: "machine-a",
          daemonVersion: "1.0.17",
          computerVersion: "1.0.17",
        },
      ),
    (error: unknown) =>
      error instanceof BuiltInModelCatalogError &&
      error.code === "builtin_catalog_capability_required" &&
      error.recovery === "upgrade_required",
  );
});

test("new Server allows only a model present in the target Built-in catalog", () => {
  const ticket = assertBuiltInPresetSupportedByCatalog(
    preset("model-a"),
    live(["model-a"]),
    {
      machineId: "machine-a",
      daemonVersion: "1.0.23",
      computerVersion: "1.0.23",
    },
  );
  assert.ok(ticket);
  assert.equal(ticket.requestedModel, "model-a");
  assert.equal(ticket.catalogRuntimeVersion, "0.84.3");

  assert.throws(
    () =>
      assertBuiltInPresetSupportedByCatalog(
        preset("deleted-model"),
        live(["model-a"]),
        {
          machineId: "machine-a",
          daemonVersion: "1.0.23",
          computerVersion: "1.0.23",
        },
      ),
    (error: unknown) =>
      error instanceof BuiltInModelCatalogError &&
      error.code === "builtin_model_unsupported_by_target" &&
      error.requestedModel === "deleted-model" &&
      error.recovery === "upgrade_or_reselect",
  );
});

test("only a Built-in preset identity change needs a new catalog authorization", () => {
  const current = preset("model-a");
  assert.equal(
    builtInPresetSelectionChanged(current, {
      ...current,
      reasoningEffort: "high",
    }),
    false,
    "reasoning-only edit preserves the already persisted selection",
  );
  assert.equal(
    builtInPresetSelectionChanged(current, {
      ...current,
      provider: { ...current.provider, apiKey: "rotated-secret" },
    } as RuntimeConfig),
    false,
    "credential-only edit does not change catalog identity",
  );
  assert.equal(builtInPresetSelectionChanged(current, preset("model-b")), true);
  assert.equal(
    builtInPresetSelectionChanged(current, preset("model-a", "deepseek")),
    true,
  );
});

test("a Built-in config that lost its provider is no catalog selection, and saving a provider over it reads as a change", () => {
  // Lenient hydration keeps a Built-in row with no provider (runtimeConfigLegacy.ts);
  // a settings save compares the new config against it.
  const { provider: _provider, ...providerless } = preset("model-a");
  const stored = providerless as unknown as RuntimeConfig;
  // Before: `provider.kind` threw a TypeError.
  assert.equal(builtInCatalogSelection(stored), null);
  assert.equal(builtInPresetSelectionChanged(stored, preset("model-a")), true);
  assert.equal(builtInPresetSelectionChanged(preset("model-a"), stored), false);
});

test("offline and timeout outcomes remain typed and never become empty catalogs", () => {
  for (const outcome of [
    { kind: "unsupported" as const },
    { kind: "error" as const, retryable: true },
  ]) {
    assert.throws(
      () =>
        assertBuiltInPresetSupportedByCatalog(preset("model-a"), outcome, {
          machineId: "machine-a",
          daemonVersion: "1.0.23",
          computerVersion: "1.0.23",
        }),
      (error: unknown) =>
        error instanceof BuiltInModelCatalogError &&
        error.code === "builtin_catalog_unavailable",
    );
  }
});

test("gateway configs stay outside the closed preset catalog", () => {
  const gateway: RuntimeConfig = {
    version: 1,
    runtime: "builtin",
    provider: {
      kind: "gateway",
      providerId: "openai-compatible",
      apiKey: "secret",
      baseUrl: "https://example.test",
      supportsImageInput: false,
    },
    model: { kind: "custom", name: "private-model" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  };
  assert.equal(
    assertBuiltInPresetSupportedByCatalog(
      gateway,
      { kind: "unsupported" },
      {
        machineId: "machine-a",
        daemonVersion: "1.0.17",
        computerVersion: "1.0.17",
      },
    ),
    null,
  );
});

test("machine-scoped form sources retain provider shape and filter preset models", () => {
  const provider = buildBuiltInPiFormOptionSource("provider");
  const models = buildBuiltInPiFormOptionSource("model");
  assert.ok(provider && models);
  const supported = new Set(["openrouter/deepseek/deepseek-v4-flash-0731"]);
  const filteredProvider = filterBuiltInPiFormOptionSourceForCatalog(
    provider,
    supported,
  );
  const filteredModels = filterBuiltInPiFormOptionSourceForCatalog(
    models,
    supported,
  );
  assert.equal(filteredProvider.kind, "select");
  if (filteredProvider.kind !== "select")
    assert.fail("expected provider source");
  assert.deepEqual(
    filteredProvider.options.map((option) => option.value),
    ["openrouter", "openai-compatible", "anthropic-compatible"],
  );
  assert.equal(filteredProvider.defaultValue, "openrouter");
  assert.equal(filteredModels.kind, "dependent_select");
  if (filteredModels.kind !== "dependent_select")
    assert.fail("expected dependent source");
  assert.deepEqual(
    Object.values(filteredModels.optionsByValue)
      .flat()
      .map((option) => option.value),
    ["openrouter/deepseek/deepseek-v4-flash-0731"],
  );
  assert.deepEqual(Object.keys(filteredModels.optionsByValue), [
    "openrouter",
    "openai-compatible",
    "anthropic-compatible",
  ]);
});

test("#wg-runtime-form:#33: older Computer without minimax/MiniMax-M4 hides it from dropdown and rejects both preset and custom-with-limits saves", () => {
  const models = buildBuiltInPiFormOptionSource("model");
  assert.ok(models && models.kind === "dependent_select");
  // Older Computer (e.g. 1.53.0): supports MiniMax-M3 and custom minimax model IDs, but not MiniMax-M4.
  const oldComputerModels = new Set(["minimax/MiniMax-M3", "minimax/MiniMax-M3.1-Flash"]);
  const filtered = filterBuiltInPiFormOptionSourceForCatalog(models, oldComputerModels, new Set(["minimax"]));
  assert.equal(filtered.kind, "dependent_select");
  if (filtered.kind !== "dependent_select") assert.fail("expected dependent_select");
  assert.deepEqual(
    (filtered.optionsByValue.minimax ?? []).map((o) => o.value),
    ["minimax/MiniMax-M3", "minimax/MiniMax-M3.1-Flash"],
  );

  const oldOutcome = {
    kind: "live" as const,
    value: {
      models: [
        { id: "minimax/MiniMax-M3", label: "MiniMax-M3" },
        { id: "minimax/MiniMax-M3.1-Flash", label: "MiniMax-M3.1-Flash" },
      ],
      catalog: {
        protocolVersion: 1 as const,
        runtime: "builtin" as const,
        runtimeVersion: "1.7.0",
        customModelProviderIds: ["minimax"],
      },
    },
  };
  const target = { machineId: "machine-old", daemonVersion: "1.53.0", computerVersion: "1.53.0" };

  // 1. Preset minimax/MiniMax-M4 rejected with upgrade prompt.
  assert.throws(
    () => assertBuiltInPresetSupportedByCatalog({
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
      model: { kind: "preset", id: "minimax/MiniMax-M4" },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    }, oldOutcome, target),
    (err: unknown) => err instanceof BuiltInModelCatalogError && err.code === "builtin_model_unsupported_by_target",
  );

  // 2. Same listed model stored as custom only because user overrode contextWindow is ALSO rejected on the older Computer.
  assert.throws(
    () => assertBuiltInPresetSupportedByCatalog({
      version: 1,
      runtime: "builtin",
      provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
      model: { kind: "custom", name: "MiniMax-M4", contextWindow: 500_000 },
      mode: { kind: "default" },
      hostUserState: "forbidden",
    }, oldOutcome, target),
    (err: unknown) => err instanceof BuiltInModelCatalogError && err.code === "builtin_model_unsupported_by_target",
  );

  // 3. Other server-listed models (not requiring M4's Computer-side contract) stored as
  // custom-for-limits on an older Computer that omits them stay startable, as do unlisted custom models.
  const otherListedWithLimits = assertBuiltInPresetSupportedByCatalog({
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
    model: { kind: "custom", name: "MiniMax-M2.7", contextWindow: 100_000 },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  }, oldOutcome, target);
  assert.ok(otherListedWithLimits);

  const unlisted = assertBuiltInPresetSupportedByCatalog({
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
    model: { kind: "custom", name: "MiniMax-Unlisted-Preview" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  }, oldOutcome, target);
  assert.ok(unlisted);

  // 4. Updated Computer reporting minimax/MiniMax-M4 accepts both preset and custom-with-limits.
  const newOutcome = {
    kind: "live" as const,
    value: {
      models: [
        { id: "minimax/MiniMax-M4", label: "MiniMax-M4" },
        { id: "minimax/MiniMax-M3", label: "MiniMax-M3" },
      ],
      catalog: {
        protocolVersion: 1 as const,
        runtime: "builtin" as const,
        runtimeVersion: "1.7.0",
        customModelProviderIds: ["minimax"],
      },
    },
  };
  assert.ok(assertBuiltInPresetSupportedByCatalog({
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
    model: { kind: "preset", id: "minimax/MiniMax-M4" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  }, newOutcome, target));
  assert.ok(assertBuiltInPresetSupportedByCatalog({
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "minimax", apiKey: "sk-test" },
    model: { kind: "custom", name: "MiniMax-M4", contextWindow: 500_000 },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  }, newOutcome, target));
});
