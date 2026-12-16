import assert from "node:assert/strict";
import { test } from "vitest";
import { diagCgroupProbe } from "./nodeDiagCgroup";

const read = (files: Record<string, string>) => (path: string) => {
  if (Object.hasOwn(files, path)) return files[path];
  throw Object.assign(new Error(path), { code: "ENOENT" });
};
const periods = "nr_periods 0\nnr_throttled 0\n";
test("v2 identifies an already rooted mount without exporting identifiers", () => {
  const attrs = diagCgroupProbe(read({
    "/proc/self/cgroup": "0::/ecs/private",
    "/proc/self/mountinfo": "1 2 0:3 /ecs/private /sys/fs/cgroup ro - cgroup2 none ro",
    "/sys/fs/cgroup/cpu.stat": periods + "throttled_usec 0",
  }));
  assert.deepEqual(attrs, { cgroup_v2: "/sys/fs/cgroup/<member>/cpu.stat=ENOENT,root=usec,mount_root=same" });
});
test("v1 distinguishes a readable member from a different mount root", () => {
  const attrs = diagCgroupProbe(read({
    "/proc/self/cgroup": "2:cpu,cpuacct:/child",
    "/proc/self/mountinfo": "1 2 0:3 / /sys/fs/cgroup/cpu,cpuacct ro - cgroup none ro",
    "/sys/fs/cgroup/cpu,cpuacct/child/cpu.stat": periods + "throttled_time 0",
    "/sys/fs/cgroup/cpu,cpuacct/cpu.stat": "usage_usec 10",
  }));
  assert.match(attrs.cgroup_v1_cpu_cpuacct, /cpu.stat=ns,root=missing_periods,mount_root=different/);
  assert.equal(JSON.stringify(attrs).includes("child"), false);
});
test("permission failure forwards only errno", () => {
  assert.deepEqual(diagCgroupProbe(() => { throw Object.assign(new Error("private"), {code:"EACCES"}); }),
    { cgroup_membership: "EACCES" });
});
