import { PI_BUILTIN_PROVIDER_MODELS } from "@botiverse/raft-shared/src/runtimeConfigEngine";

let labelById: Map<string, string> | null = null;

/** Resolve a Pi Built-in model's catalog display label once this deferred chunk is loaded. */
export function lookupBuiltinModelLabel(modelId: string): string | null {
  if (!labelById) {
    labelById = new Map();
    for (const models of Object.values(PI_BUILTIN_PROVIDER_MODELS)) {
      for (const model of models) {
        if (model.label) labelById.set(model.id, model.label);
      }
    }
  }
  return labelById.get(modelId) ?? null;
}
