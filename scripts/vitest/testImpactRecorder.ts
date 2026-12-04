// Vitest setup file for test impact recording (scripts/devtrace/testImpact.ts).
// A config lists it only when RAFT_TEST_IMPACT=1, so a normal run never loads it.
//
// Per test file: V8 precise coverage with call counts starts when this file is
// loaded (before the test file is imported, so every module gets counters).
// beforeAll takes (and so resets) the counts, dropping what imports and test
// collection ran; afterAll (registered first, so with the default "stack" hook
// order it runs after the file's own afterAll hooks) takes the rest. Modules
// first loaded later (a dynamic import in a test, e.g. apiTest's app) are
// bracketed: the counts are taken when the outermost module evaluation starts
// and dropped when it ends, so what a module body runs while loading (its
// top-level calls into other modules, export reads) never counts. Same-thread
// inspector calls answer synchronously, so the takes sit exactly at those edges.
// The takes, not process boundaries, scope the data to this file; with the
// server's forks + isolate each file also has its own process. The result
// rides to the main process on the test module's meta (devTraceReporter.ts).
// Best effort: any failure leaves the test file untouched and records nothing.
import { Session } from "node:inspector";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterAll, beforeAll } from "vitest";
import {
  TEST_IMPACT_META_KEY,
  addExecuted,
  executedRecord,
  noteScriptLengths,
  type ExecutedSet,
  type ScriptLengths,
  type ScriptCoverage,
  type TestImpactMeta,
} from "../devtrace/testImpact";

const worktree = fileURLToPath(new URL("../..", import.meta.url));
const executed: ExecutedSet = new Map();
const lengths: ScriptLengths = new Map();
let session: Session | undefined;
let collectMs = 0;

function post(method: string, params?: object): unknown {
  if (!session) return undefined;
  let result: unknown;
  let failed = false;
  session.post(method, params, (error, value) => {
    if (error) failed = true;
    else result = value;
  });
  // Same-thread sessions answer synchronously; anything else is unusable here.
  if (failed || result === undefined) {
    session = undefined;
    return undefined;
  }
  return result;
}

// Transformed code of a module, from Vitest's module runner (to name export
// getters). Internal API: without it getters are recorded as anonymous.
function codeOf(absolutePath: string): string | undefined {
  try {
    const worker = (globalThis as { __vitest_worker__?: { evaluatedModules?: { idToModuleMap?: Map<string, { meta?: { code?: unknown } }> } } })
      .__vitest_worker__;
    const code = worker?.evaluatedModules?.idToModuleMap?.get(absolutePath)?.meta?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function take(keep: boolean): void {
  const started = performance.now();
  const taken = post("Profiler.takePreciseCoverage") as { result?: ScriptCoverage[] } | undefined;
  if (taken?.result) {
    noteScriptLengths(lengths, taken.result);
    if (keep) addExecuted(executed, taken.result, worktree, lengths, codeOf);
  }
  collectMs += performance.now() - started;
}

// The module runner evaluates each module as
// vm.runInThisContext("'use strict';async (...)=>{{<module>}}")(...).
const runInThisContext = vm.runInThisContext;
let depth = 0;
let bracketing = false;

function bracketedRunInThisContext(this: unknown, ...args: Parameters<typeof vm.runInThisContext>) {
  const evaluate: unknown = runInThisContext.apply(this, args);
  if (!bracketing || typeof evaluate !== "function" || typeof args[0] !== "string" || !args[0].startsWith("'use strict';async (")) {
    return evaluate;
  }
  return async function (this: unknown, ...moduleArgs: unknown[]) {
    if (depth++ === 0) take(true);
    try {
      return await (evaluate as (...a: unknown[]) => Promise<unknown>).apply(this, moduleArgs);
    } finally {
      if (--depth === 0) take(false);
    }
  };
}

try {
  session = new Session();
  session.connect();
  post("Profiler.enable");
  post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
} catch {
  session = undefined;
}

beforeAll(() => {
  take(false);
  if (session) {
    vm.runInThisContext = bracketedRunInThisContext as typeof vm.runInThisContext;
    bracketing = true;
  }
});

// Vitest requires a destructuring pattern for the (unused) hook context.
// eslint-disable-next-line no-empty-pattern
afterAll(({}, suite) => {
  bracketing = false;
  if (vm.runInThisContext === bracketedRunInThisContext) vm.runInThisContext = runInThisContext;
  if (!session) return;
  try {
    take(depth === 0);
    if (session) {
      const meta: TestImpactMeta = { executed: executedRecord(executed), collect_ms: Math.round(collectMs) };
      (suite.meta as Record<string, unknown>)[TEST_IMPACT_META_KEY] = meta;
    }
  } catch {
    // Nothing recorded for this file.
  } finally {
    post("Profiler.stopPreciseCoverage");
    post("Profiler.disable");
    try {
      session?.disconnect();
    } catch {
      // Best effort.
    }
    session = undefined;
  }
});
