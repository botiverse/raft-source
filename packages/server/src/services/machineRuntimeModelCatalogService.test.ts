import assert from "node:assert/strict";
import {
  RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH,
  RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS,
} from "@botiverse/raft-shared";
import {
  MachineRuntimeModelCatalogService,
  applyRuntimeModelCatalogReport,
  __clearMachineRuntimeModelCatalogLocalCacheForTests,
  type MachineRuntimeModelCatalogBackend,
} from "./machineRuntimeModelCatalogService";

function freshService() {
  __clearMachineRuntimeModelCatalogLocalCacheForTests();
  return new MachineRuntimeModelCatalogService(undefined, () => Date.UTC(2026, 8, 29, 9, 0, 0));
}

test("reports merge per runtime and read back whole", async () => {
  const service = freshService();
  assert.equal(await service.writeRuntime("machine-1", "codex", [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]), true);
  assert.equal(await service.writeRuntime("machine-1", "claude", [{ id: "opus", label: "Claude Opus" }]), true);
  const catalog = await service.read("machine-1");
  assert.deepEqual(catalog.runtimes.codex, {
    models: [{ id: "gpt-6-astra", label: "GPT-6-Astra" }],
    updatedAt: "2026-09-29T09:00:00.000Z",
  });
  assert.deepEqual(catalog.runtimes.claude?.models, [{ id: "opus", label: "Claude Opus" }]);
  assert.deepEqual(await service.read("machine-unknown"), { runtimes: {} });
});

test("a later report replaces the whole list for that runtime", async () => {
  const service = freshService();
  await service.writeRuntime("machine-2", "codex", [
    { id: "gpt-6-astra", label: "GPT-6-Astra" },
    { id: "gpt-5.6-sol", label: "GPT-5.6-Sol" },
  ]);
  await service.writeRuntime("machine-2", "codex", [{ id: "gpt-6-astra", label: "GPT-6 Astra" }]);
  const catalog = await service.read("machine-2");
  assert.deepEqual(catalog.runtimes.codex?.models, [{ id: "gpt-6-astra", label: "GPT-6 Astra" }]);
});

test("malformed reports keep the previous copy", async () => {
  const service = freshService();
  await service.writeRuntime("machine-3", "codex", [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  assert.equal(await service.writeRuntime("machine-3", "codex", []), false);
  assert.equal(await service.writeRuntime("machine-3", "codex", [{ id: "", label: "" }]), false);
  assert.equal(await service.writeRuntime("machine-3", "  ", [{ id: "a", label: "A" }]), false);
  const catalog = await service.read("machine-3");
  assert.deepEqual(catalog.runtimes.codex?.models, [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
});

test("concurrent runtime reports do not lose each other, even across instances", async () => {
  // Two service instances share the backend: a proactive frame on one replica
  // and an on-demand upsert on another must both survive (HSET per runtime).
  freshService();
  const onConnectReplica = new MachineRuntimeModelCatalogService(undefined, () => Date.UTC(2026, 8, 29, 9, 0, 0));
  const onDemandReplica = new MachineRuntimeModelCatalogService(undefined, () => Date.UTC(2026, 8, 29, 9, 0, 1));
  await Promise.all([
    onConnectReplica.writeRuntime("machine-4", "codex", [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]),
    onDemandReplica.writeRuntime("machine-4", "claude", [{ id: "opus", label: "Claude Opus" }]),
    onConnectReplica.writeRuntime("machine-4", "grok", [{ id: "grok-4.6", label: "Grok 4.6" }]),
  ]);
  const catalog = await onDemandReplica.read("machine-4");
  assert.deepEqual(Object.keys(catalog.runtimes).sort(), ["claude", "codex", "grok"]);
});

test("a runtime's own word that it has no models clears its list; the others keep theirs", async () => {
  const service = freshService();
  await service.writeRuntime("machine-5", "pi", [{ id: "anthropic/claude-opus", label: "Claude Opus · Anthropic" }]);
  await service.writeRuntime("machine-5", "codex", [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  assert.equal(await service.clearRuntime("machine-5", "pi"), true);
  const catalog = await service.read("machine-5");
  assert.equal(catalog.runtimes.pi, undefined, "no surface offers the signed-out provider's models");
  assert.deepEqual(catalog.runtimes.codex?.models, [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  await service.writeRuntime("machine-5", "pi", [{ id: "openrouter/x", label: "X · OpenRouter" }]);
  assert.deepEqual((await service.read("machine-5")).runtimes.pi?.models, [{ id: "openrouter/x", label: "X · OpenRouter" }], "a later sign-in brings a list back");
});

test("a Computer's catalog report clears a list only when authoritative, empty, and for a runtime that signs in per provider", async () => {
  const service = freshService();
  const seedLists = async () => {
    await service.writeRuntime("machine-6", "pi", [{ id: "anthropic/opus", label: "Opus · Anthropic" }]);
    await service.writeRuntime("machine-6", "codex", [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  };
  await seedLists();
  assert.equal(await applyRuntimeModelCatalogReport(service, "machine-6", { runtime: "codex", models: [], authoritative: true }), "kept", "Codex has one sign-in: its probes never clear");
  assert.equal(await applyRuntimeModelCatalogReport(service, "machine-6", { runtime: "pi", models: [] }), "kept", "a routine empty probe keeps the copy");
  assert.equal(await applyRuntimeModelCatalogReport(service, "machine-6", { runtime: "pi", models: [{ id: "x", label: "X" }], authoritative: true }), "written");
  assert.deepEqual((await service.read("machine-6")).runtimes.pi?.models, [{ id: "x", label: "X" }]);
  assert.deepEqual((await service.read("machine-6")).runtimes.codex?.models, [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  assert.equal(await applyRuntimeModelCatalogReport(service, "machine-6", { runtime: "pi", models: [], authoritative: true }), "cleared");
  assert.equal((await service.read("machine-6")).runtimes.pi, undefined);

  const calls: string[] = [];
  const spy = {
    writeRuntime: async (_machineId: string, runtime: string) => { calls.push(`write:${runtime}`); return true; },
    clearRuntime: async (_machineId: string, runtime: string) => { calls.push(`clear:${runtime}`); return true; },
  };
  await applyRuntimeModelCatalogReport(spy, "machine-7", { runtime: "pi", models: [], authoritative: true });
  await applyRuntimeModelCatalogReport(spy, "machine-7", { runtime: "claude", models: [], authoritative: true });
  assert.deepEqual(calls, ["clear:pi", "write:claude"], "the orchestrator's path: clear for Pi only");
});

test("rejects overlong, control-char, and prototype runtime keys on write and clear", async () => {
  const service = freshService();
  const maxKey = "r".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH);
  const tooLongKey = "r".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH + 1);

  assert.equal(await service.writeRuntime("machine-keys", maxKey, [{ id: "m1", label: "M1" }]), true);
  assert.equal(await service.writeRuntime("machine-keys", tooLongKey, [{ id: "m1", label: "M1" }]), false);
  assert.equal(await service.writeRuntime("machine-keys", "bad\u0000key", [{ id: "m1", label: "M1" }]), false);
  assert.equal(await service.writeRuntime("machine-keys", "__proto__", [{ id: "m1", label: "M1" }]), false);
  assert.equal(await service.writeRuntime("machine-keys", "constructor", [{ id: "m1", label: "M1" }]), false);
  assert.equal(await service.clearRuntime("machine-keys", tooLongKey), false);
  assert.equal(await service.clearRuntime("machine-keys", "__proto__"), false);

  const catalog = await service.read("machine-keys");
  assert.deepEqual(Object.keys(catalog.runtimes), [maxKey]);
});

test("caps distinct runtime keys per machine while allowing updates to existing keys", async () => {
  const service = freshService();
  for (let i = 0; i < RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS; i += 1) {
    assert.equal(
      await service.writeRuntime("machine-key-cap", `runtime-${i}`, [{ id: `m-${i}`, label: `M ${i}` }]),
      true,
    );
  }
  assert.equal(
    await service.writeRuntime("machine-key-cap", "runtime-overflow", [{ id: "m-over", label: "Over" }]),
    false,
    "new runtime key beyond the per-machine cap is rejected",
  );
  assert.equal(
    await service.clearRuntime("machine-key-cap", "runtime-overflow"),
    false,
    "clearing a brand-new runtime key beyond the cap does not grow the hash",
  );
  assert.equal(
    await service.writeRuntime("machine-key-cap", "runtime-0", [{ id: "m-0-v2", label: "M 0 v2" }]),
    true,
    "updating an existing runtime key at the cap still succeeds",
  );

  const catalog = await service.read("machine-key-cap");
  assert.equal(Object.keys(catalog.runtimes).length, RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS);
  assert.equal(catalog.runtimes["runtime-overflow"], undefined);
  assert.deepEqual(catalog.runtimes["runtime-0"]?.models, [{ id: "m-0-v2", label: "M 0 v2" }]);
});

test("caps total catalog bytes per machine without double-counting updates or blocking clears", async () => {
  __clearMachineRuntimeModelCatalogLocalCacheForTests();
  const service = new MachineRuntimeModelCatalogService(
    undefined,
    () => Date.UTC(2026, 8, 29, 9, 0, 0),
    { maxMachineBytes: 500 },
  );

  const makePayload = (prefix: string, size: number) => [
    { id: `${prefix}-id`, label: `${prefix}-${"x".repeat(size)}` },
  ];

  // ~210 bytes stored
  assert.equal(await service.writeRuntime("machine-bytes", "claude", makePayload("c1", 120)), true);
  // Updating the same runtime replaces its bytes instead of adding on top (~260 bytes total <= 500)
  assert.equal(await service.writeRuntime("machine-bytes", "claude", makePayload("c2", 170)), true);
  // Adding a second runtime that fits (~260 + ~170 = ~430 <= 500)
  assert.equal(await service.writeRuntime("machine-bytes", "pi", makePayload("p1", 80)), true);
  // A third runtime pushing total over 500 is rejected and keeps previous slices intact
  assert.equal(await service.writeRuntime("machine-bytes", "codex", makePayload("x1", 120)), false);
  // A single runtime over the machine cap on its own is rejected and keeps its prior copy
  assert.equal(await service.writeRuntime("machine-bytes", "claude", [
    { id: "big-1", label: "a".repeat(200) },
    { id: "big-2", label: "b".repeat(200) },
    { id: "big-3", label: "c".repeat(200) },
  ]), false);
  // Clearing an existing runtime still succeeds even when the machine is near the byte cap
  assert.equal(await service.clearRuntime("machine-bytes", "pi"), true);

  const catalog = await service.read("machine-bytes");
  assert.deepEqual(Object.keys(catalog.runtimes), ["claude"]);
  assert.equal(catalog.runtimes.claude?.models[0]?.id, "c2-id");
});

test("read defensively drops invalid keys and enforces key/byte bounds on pre-existing backend rows", async () => {
  const store = new Map<string, string>([
    ["__proto__", JSON.stringify({ models: [{ id: "bad", label: "Bad" }], updatedAt: "2026-12-15T00:00:00.000Z" })],
    ["x".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH + 5), JSON.stringify({ models: [{ id: "long", label: "Long" }], updatedAt: "2026-12-15T00:00:00.000Z" })],
    ["claude", JSON.stringify({ models: [{ id: "c", label: "a".repeat(120) }], updatedAt: "2026-12-15T00:00:00.000Z" })],
    ["codex", JSON.stringify({ models: [{ id: "x", label: "b".repeat(120) }], updatedAt: "2026-12-15T00:00:00.000Z" })],
    ["grok", JSON.stringify({ models: [{ id: "g", label: "c".repeat(120) }], updatedAt: "2026-12-15T00:00:00.000Z" })],
  ]);
  const backend: MachineRuntimeModelCatalogBackend = {
    async hGetAll() {
      return Object.fromEntries(store);
    },
    async hSet(_key, field, value) {
      store.set(field, value);
    },
  };
  const byKeyCount = new MachineRuntimeModelCatalogService(
    backend,
    () => Date.UTC(2026, 8, 29, 9, 0, 0),
    { maxRuntimeKeys: 2, maxMachineBytes: 10_000 },
  );
  assert.deepEqual(Object.keys((await byKeyCount.read("machine-dirty")).runtimes), ["claude", "codex"]);

  const byBytes = new MachineRuntimeModelCatalogService(
    backend,
    () => Date.UTC(2026, 8, 29, 9, 0, 0),
    { maxRuntimeKeys: 10, maxMachineBytes: 300 },
  );
  assert.deepEqual(Object.keys((await byBytes.read("machine-dirty")).runtimes), ["claude"]);
});

test("#proj-runtime:#165: persists truncated flag and deletes stale runtime slice cleanly", async () => {
  const service = freshService();
  assert.equal(
    await applyRuntimeModelCatalogReport(service, "machine-trunc", {
      runtime: "pi",
      models: [{ id: "openai/gpt-5", label: "GPT-5" }],
      truncated: true,
    }),
    "written",
  );
  assert.equal(
    await applyRuntimeModelCatalogReport(service, "machine-trunc", {
      runtime: "builtin",
      models: [{ id: "deepseek/deepseek-flash", label: "DeepSeek" }],
    }),
    "written",
  );
  const before = await service.read("machine-trunc");
  assert.equal(before.runtimes.pi?.truncated, true);
  assert.equal(before.runtimes.builtin?.truncated, undefined);

  assert.equal(await service.deleteRuntime("machine-trunc", "builtin"), true);
  const after = await service.read("machine-trunc");
  assert.equal(after.runtimes.builtin, undefined);
  assert.equal(after.runtimes.pi?.truncated, true);
});
