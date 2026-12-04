import { describe, expect, it } from "vitest";
import { JUnitReporter } from "vitest/node";
import { addJunitReporter, junitOutputFile } from "./junitReport";

describe("addJunitReporter", () => {
  it("adds nothing unless RAFT_VITEST_JUNIT_DIR is set", () => {
    const config = { reporters: [] as unknown[] };
    addJunitReporter(config, "@botiverse/raft-server", {});
    addJunitReporter(config, "@botiverse/raft-server", { RAFT_VITEST_JUNIT_DIR: "  " });
    expect(config.reporters).toEqual([]);
  });

  it("adds one JUnit reporter in the main process, never in workers or watch mode", () => {
    const env = { RAFT_VITEST_JUNIT_DIR: "/tmp/stamp-test-report" };
    const config = { reporters: [] as unknown[] };
    addJunitReporter(config, "@botiverse/raft-server", env);
    addJunitReporter(config, "@botiverse/raft-server", env);
    expect(config.reporters).toHaveLength(1);
    expect(config.reporters[0]).toBeInstanceOf(JUnitReporter);

    const worker = { reporters: [] as unknown[] };
    addJunitReporter(worker, "@botiverse/raft-server", { ...env, VITEST_WORKER_ID: "1" });
    const watch = { reporters: [] as unknown[], watch: true };
    addJunitReporter(watch, "@botiverse/raft-server", env);
    expect(worker.reporters).toEqual([]);
    expect(watch.reporters).toEqual([]);
  });

  it("names one file per package and process", () => {
    expect(junitOutputFile("/r", "@botiverse/raft-server", 42)).toBe("/r/botiverse-raft-server-42.xml");
    expect(junitOutputFile("/r", "raft:repo-scripts", 7)).toBe("/r/raft-repo-scripts-7.xml");
  });
});
