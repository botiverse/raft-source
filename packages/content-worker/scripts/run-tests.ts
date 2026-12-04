import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs `@botiverse/raft-content-worker` `node:test` suites (`pnpm test`).
 *
 * Locally (outside CI), caps `node:test` concurrency to `--test-concurrency=1`
 * unless `RAFT_TEST_MAX_WORKERS` or an explicit `--test-concurrency` CLI flag
 * overrides it. Each worker suite launches its own Miniflare/`workerd` process,
 * so unbounded file-level concurrency on a shared host can exceed a 3 GiB
 * agent cgroup budget. CI leaves `node:test`'s default concurrency unchanged.
 */
export const DEFAULT_LOCAL_TEST_CONCURRENCY = 1;
export const TEST_CONCURRENCY_ENV = "RAFT_TEST_MAX_WORKERS";

const VALUE_FLAGS = new Set([
  "--test-concurrency",
  "--test-global-setup",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-timeout",
  "--test-rerun-failures",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--experimental-loader",
  "--experimental-test-tag-filter",
  "--watch-kill-signal",
  "--trace-require-module",
  "--import",
  "-r",
  "--require",
  "--conditions",
  "-C",
  "--loader",
]);

/** Matches `scripts/vitest/localRunLimits.ts`: CI when `CI=true`/`1` or `GITHUB_ACTIONS=true`. */
export function isCi(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true";
}

export function positiveIntegerEnv(name: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function hasExplicitConcurrencyFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--") break;
    if (arg === "--test-concurrency" || arg.startsWith("--test-concurrency=")) return true;
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("-")) break;
  }
  return false;
}

/**
 * Resolves the `--test-concurrency` cap to inject, or `undefined` to leave
 * Node's own flag/default in control.
 */
export function resolveTestConcurrency(args: readonly string[], env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (hasExplicitConcurrencyFlag(args)) return undefined;
  const override = positiveIntegerEnv(TEST_CONCURRENCY_ENV, env);
  if (override !== undefined) return override;
  if (isCi(env)) return undefined;
  return DEFAULT_LOCAL_TEST_CONCURRENCY;
}

/** Whether `args` already names one or more positional test files/patterns. */
export function hasPositionalTestArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--") return i + 1 < args.length;
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("-")) return true;
  }
  return false;
}

/** Sorted `test/*.test.ts` paths relative to `packageRoot`. */
export function discoverTestFiles(packageRoot: string): string[] {
  const testDir = join(packageRoot, "test");
  const files = readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `test/${entry.name}`)
    .sort();
  if (files.length === 0) {
    throw new Error(`No test/*.test.ts files found under ${testDir}`);
  }
  return files;
}

/** Builds the `node` argv for running `tsx` + `node:test`. */
export function buildNodeTestArgs(
  rawArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  discoveredFiles: readonly string[],
): string[] {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : [...rawArgs];
  const nodeArgs = ["--import", "tsx", "--test"];
  const concurrency = resolveTestConcurrency(args, env);
  if (concurrency !== undefined) {
    nodeArgs.push(`--test-concurrency=${concurrency}`);
  }
  nodeArgs.push(...args);
  if (!hasPositionalTestArgs(args)) {
    nodeArgs.push(...discoveredFiles);
  }
  return nodeArgs;
}

function main(): void {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const nodeArgs = buildNodeTestArgs(process.argv.slice(2), process.env, discoverTestFiles(packageRoot));
  const child = spawn(process.execPath, nodeArgs, { cwd: packageRoot, stdio: "inherit" });
  const forward = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  const detach = () => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  };
  child.on("error", (error) => {
    detach();
    throw error;
  });
  child.on("exit", (code, signal) => {
    detach();
    if (signal) {
      process.kill(process.pid, signal);
      process.exit(128 + (constants.signals[signal] ?? 0));
    }
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
