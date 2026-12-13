import { AsyncLocalStorage } from "node:async_hooks";

const activeQueryNameStore = new AsyncLocalStorage<string>();

/** Bind the logical query_name (e.g. from createTraceDbQueryTracer) for shadow telemetry. */
export function runWithShadowQueryName<T>(queryName: string, fn: () => T): T {
  return activeQueryNameStore.run(queryName, fn);
}

export function getActiveShadowQueryName(): string | undefined {
  return activeQueryNameStore.getStore();
}
