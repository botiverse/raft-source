import { join } from "node:path";
import { JUnitReporter } from "vitest/node";

// JUnit XML for Stamp's `ci report` (expensive never-failing test files,
// flaky cases). CI sets RAFT_VITEST_JUNIT_DIR on the test jobs and uploads
// that directory as an artifact named `stamp-test-report-*`. Unset (local
// runs, and every CI job that does not ask for it): nothing is added.
// One file per Vitest process, so the parallel package runs of a job and the
// several Vitest runs of one step never overwrite each other.

export const JUNIT_DIR_ENV = "RAFT_VITEST_JUNIT_DIR";

export function junitOutputFile(dir: string, packageName: string, pid = process.pid): string {
  const label = packageName.replace(/^@/, "").replace(/[^A-Za-z0-9._-]+/g, "-");
  return join(dir, `${label}-${pid}.xml`);
}

/** Adds Vitest's JUnit reporter when RAFT_VITEST_JUNIT_DIR is set. Never throws. */
export function addJunitReporter(
  config: { reporters: unknown[]; watch?: boolean },
  packageName: string,
  env: NodeJS.ProcessEnv,
): void {
  try {
    const dir = env[JUNIT_DIR_ENV]?.trim();
    if (!dir || config.watch || env.VITEST_WORKER_ID || env.VITEST_POOL_ID) return;
    if (config.reporters.some((entry) => entry instanceof JUnitReporter)) return;
    config.reporters.push(new JUnitReporter({ outputFile: junitOutputFile(dir, packageName) }));
  } catch {
    // A report is data only: it must never stop a test run.
  }
}
