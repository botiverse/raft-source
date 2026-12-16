/**
 * Model-label catalog (task #700): one shared source for model display names.
 *
 * The daemon reports each runtime's model list (the runtime's own id + label
 * pairs); the server stores it per machine and serves it to every member, so
 * the runtime-config dropdown and every display surface (name rows, machine
 * page, panel badge, profile card) resolve the same (runtime, id) to the same
 * string.
 */

export interface RuntimeModelCatalogEntry {
  id: string;
  label: string;
}

export const RUNTIME_MODEL_CATALOG_MAX_ENTRIES = 5000;
/**
 * Computers <= 1.67.0 capped proactive `machine:runtime_models:catalog` frames
 * at 300 entries in `sanitizeCatalogModels`, which truncated the Built-in
 * catalog mid-OpenRouter and omitted every provider after it.
 *
 * Removal plan (2026-12-15, #proj-runtime:#165): delete this constant and the
 * `<= 1.67.0` 300-entry Built-in truncation heuristic + legacy per-Computer
 * `builtin` catalog compatibility path once Computers without
 * `builtin-optimistic-preset-models@1` (`<= 1.67.0`) fall below 1% of
 * connected machines in connection telemetry (measured from connection data,
 * not a calendar guess).
 */
export const LEGACY_DAEMON_MODEL_CATALOG_MAX_ENTRIES = 300;
export const RUNTIME_MODEL_CATALOG_MAX_ID_LENGTH = 200;
export const RUNTIME_MODEL_CATALOG_MAX_LABEL_LENGTH = 200;
/** Maximum distinct runtime keys stored in a single machine's model catalog. */
export const RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS = 32;
/** Maximum character length of a runtime key in a machine's model catalog. */
export const RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH = 64;
/** Maximum total serialized UTF-8 bytes stored across all runtimes for one machine. */
export const RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES = 2 * 1024 * 1024;

/**
 * Per-runtime slice of a machine's catalog.
 *
 * Invariant (#proj-runtime:#165): when `truncated === true`, `models` is an
 * incomplete prefix dropped at the sender's entry cap. A truncated list is
 * used ONLY for display names, NEVER to infer that an absent model is
 * unsupported.
 */
export interface MachineRuntimeModelCatalogEntry {
  models: RuntimeModelCatalogEntry[];
  /** Server receive time of the latest report for this runtime (ISO). */
  updatedAt: string;
  /** True when the daemon dropped valid entries past its cap; display-only, never authoritative for absence checks. */
  truncated?: true;
}

/** One machine's catalog: runtime id -> its model list. */
export interface MachineRuntimeModelCatalog {
  runtimes: Record<string, MachineRuntimeModelCatalogEntry>;
}

/**
 * The member-readable API shape: machine id -> that machine's catalog.
 * Deliberately only ids, labels and timestamps — no machine paths, provider
 * configuration or anything else from the computer.
 */
export interface ServerModelLabelCatalog {
  machines: Record<string, MachineRuntimeModelCatalog>;
}

/**
 * Strictly validate a report's model list. Cards are display-only data, so
 * anything malformed, duplicated or oversized is dropped instead of trusted;
 * a report with zero valid entries is rejected (null) and the server keeps
 * its previous copy.
 */
/** C0/C1 control characters. Mirrors the daemon-side sanitization: labels
 *  are cleaned, ids carrying control characters drop the whole entry. */
const CONTROL_CHAR_TEST = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const FORBIDDEN_RUNTIME_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Validate a runtime key before using it as a Redis hash field or JSON map key.
 * Rejects empty strings, control characters, prototype property names, and keys
 * longer than `RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH`.
 */
export function safeParseRuntimeModelCatalogKey(value: unknown): string | null {
  if (typeof value !== "string" || CONTROL_CHAR_TEST.test(value)) return null;
  const runtimeId = value.trim();
  if (!runtimeId || runtimeId.length > RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEY_LENGTH) return null;
  if (FORBIDDEN_RUNTIME_KEYS.has(runtimeId)) return null;
  return runtimeId;
}

export function safeParseRuntimeModelCatalogEntries(value: unknown): RuntimeModelCatalogEntry[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > RUNTIME_MODEL_CATALOG_MAX_ENTRIES) {
    return null;
  }
  const byId = new Map<string, RuntimeModelCatalogEntry>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || CONTROL_CHAR_TEST.test(id)) continue;
    const rawLabel = typeof record.label === "string" ? record.label : "";
    const label = rawLabel.replace(CONTROL_CHARS, "").trim();
    if (!label) continue;
    if (id.length > RUNTIME_MODEL_CATALOG_MAX_ID_LENGTH) continue;
    if (label.length > RUNTIME_MODEL_CATALOG_MAX_LABEL_LENGTH) continue;
    byId.set(id, { id, label });
  }
  return byId.size > 0 ? [...byId.values()] : null;
}
