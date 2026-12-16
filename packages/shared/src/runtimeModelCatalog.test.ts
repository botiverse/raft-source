import assert from "node:assert/strict";
import { RUNTIMES } from "./runtimeCatalog";
import { RUNTIME_MODELS } from "./runtimeConfigEngine";
import {
  RUNTIME_MODEL_CATALOG_MAX_ENTRIES,
  RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES,
  RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH,
  RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS,
  safeParseRuntimeModelCatalogEntries,
  safeParseRuntimeModelCatalogKey,
} from "./runtimeModelCatalog";

test("a valid report is cleaned to id/label pairs", () => {
  assert.deepEqual(
    safeParseRuntimeModelCatalogEntries([
      { id: " gpt-6-astra ", label: " GPT-6 Astra " },
      { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", verified: "launchable" },
    ]),
    [
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
      { id: "gpt-5.6-sol", label: "GPT-5.6-Sol" },
    ],
  );
});

test("duplicate ids keep the last reported label", () => {
  assert.deepEqual(
    safeParseRuntimeModelCatalogEntries([
      { id: "a", label: "Old" },
      { id: "a", label: "New" },
    ]),
    [{ id: "a", label: "New" }],
  );
});

test("malformed, empty and oversized reports are rejected as a whole", () => {
  assert.equal(safeParseRuntimeModelCatalogEntries(undefined), null);
  assert.equal(safeParseRuntimeModelCatalogEntries([]), null);
  assert.equal(safeParseRuntimeModelCatalogEntries("nope"), null);
  assert.equal(safeParseRuntimeModelCatalogEntries([{ id: "", label: "x" }]), null);
  assert.equal(safeParseRuntimeModelCatalogEntries([{ id: "a", label: "" }]), null);
  assert.equal(safeParseRuntimeModelCatalogEntries([{ id: "a", label: "x".repeat(500) }]), null);
  assert.equal(
    safeParseRuntimeModelCatalogEntries(
      Array.from({ length: RUNTIME_MODEL_CATALOG_MAX_ENTRIES + 1 }, (_, index) => ({ id: `m${index}`, label: `M${index}` })),
    ),
    null,
  );
});

test("control characters are stripped from labels and drop ids carrying them", () => {
  assert.deepEqual(
    safeParseRuntimeModelCatalogEntries([
      { id: "gpt-6-astra", label: "GPT-6\u0000 Astra\n" },
      { id: "gpt\u0007bad", label: "Dropped" },
    ]),
    [{ id: "gpt-6-astra", label: "GPT-6 Astra" }],
  );
});

test("#proj-runtime:#164: full Built-in catalog fits within RUNTIME_MODEL_CATALOG_MAX_ENTRIES with zero drops", () => {
  const builtin = RUNTIME_MODELS.builtin ?? [];
  assert.ok(builtin.length > 300, "Built-in catalog has grown beyond the legacy 300 cap");
  assert.ok(
    builtin.length <= RUNTIME_MODEL_CATALOG_MAX_ENTRIES,
    `Built-in catalog (${builtin.length}) must fit within RUNTIME_MODEL_CATALOG_MAX_ENTRIES (${RUNTIME_MODEL_CATALOG_MAX_ENTRIES})`,
  );
  const parsed = safeParseRuntimeModelCatalogEntries(builtin);
  assert.ok(parsed);
  assert.equal(parsed.length, builtin.length);
  assert.ok(parsed.some((entry) => entry.id === "openrouter/openrouter/free"));
  const serializedBytes = Buffer.byteLength(
    JSON.stringify({ models: parsed, updatedAt: "2026-12-15T00:00:00.000Z" }),
    "utf8",
  );
  assert.ok(
    serializedBytes < RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES / 4,
    `Built-in catalog (${serializedBytes} B) should leave ample headroom inside RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES (${RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES} B)`,
  );
});

test("safeParseRuntimeModelCatalogKey enforces length, control-char, and prototype-key bounds", () => {
  assert.equal(safeParseRuntimeModelCatalogKey(" codex "), "codex");
  assert.equal(safeParseRuntimeModelCatalogKey("a".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH)), "a".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH));
  assert.equal(safeParseRuntimeModelCatalogKey("a".repeat(RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH + 1)), null);
  assert.equal(safeParseRuntimeModelCatalogKey(""), null);
  assert.equal(safeParseRuntimeModelCatalogKey("   "), null);
  assert.equal(safeParseRuntimeModelCatalogKey("codex\u0000"), null);
  assert.equal(safeParseRuntimeModelCatalogKey("codex\n"), null);
  assert.equal(safeParseRuntimeModelCatalogKey("__proto__"), null);
  assert.equal(safeParseRuntimeModelCatalogKey("constructor"), null);
  assert.equal(safeParseRuntimeModelCatalogKey("prototype"), null);
  assert.equal(safeParseRuntimeModelCatalogKey(42), null);

  assert.ok(
    RUNTIMES.length <= RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS,
    `Known runtimes (${RUNTIMES.length}) must fit within RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS (${RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS})`,
  );
  for (const runtime of RUNTIMES) {
    assert.equal(safeParseRuntimeModelCatalogKey(runtime.id), runtime.id);
  }
});
