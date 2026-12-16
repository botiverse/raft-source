import fs from "node:fs";

// One readback after the staging addon starts. Mirror cgroup_cpu.h candidates.
// Only fixed mount names and statuses leave this function, never the member path.
export function diagCgroupProbe(read = (file: string) => fs.readFileSync(file, "utf8")): Record<string, string> {
  const attrs: Record<string, string> = {};
  const code = (error: unknown) => {
    const value = (error as NodeJS.ErrnoException | null)?.code;
    return value && /^E[A-Z0-9]{1,24}$/.test(value) ? value : "unknown";
  };
  function stat(file: string) {
    try {
      const keys = new Set(read(file).split("\n").filter(line => /^\S+\s+\d+\s*$/.test(line)).map(line => line.split(/\s/)[0]));
      if (!keys.has("nr_periods") || !keys.has("nr_throttled")) return "missing_periods";
      if (keys.has("throttled_usec")) return "usec";
      return keys.has("throttled_time") ? "ns" : "missing_time";
    } catch (error) {
      return code(error);
    }
  }
  let groups: string;
  try {
    groups = read("/proc/self/cgroup");
  } catch (error) {
    return { cgroup_membership: code(error) };
  }
  let mounts: string[][] = [];
  try {
    mounts = read("/proc/self/mountinfo").split("\n").map(line => line.split(" "));
  } catch (error) {
    attrs.cgroup_mountinfo = code(error);
  }
  for (const line of groups.split("\n")) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line);
    if (!match) continue;
    const [, controllers, member] = match;
    if (controllers && !controllers.split(",").includes("cpu")) continue;
    if (member.split("/").includes("..")) {
      attrs.cgroup_membership = "unsupported";
      continue;
    }
    const candidates = controllers ? ["/cpu", "/cpu,cpuacct", "/cpuacct,cpu"] : [""];
    for (const suffix of candidates) {
      const root = "/sys/fs/cgroup" + suffix;
      const mount = mounts.find(fields => fields[4] === root);
      const scope = !mount ? "unknown" : mount[3] === member ? "same" : "different";
      const current = stat(root + (member === "/" ? "" : member) + "/cpu.stat");
      const base = member === "/" ? current : stat(root + "/cpu.stat");
      const key = controllers ? "v1_" + suffix.slice(1).replace(",", "_") : "v2";
      attrs["cgroup_" + key] = root + (member === "/" ? "" : "/<member>") +
        "/cpu.stat=" + current + ",root=" + base + ",mount_root=" + scope;
    }
  }
  if (!Object.keys(attrs).length) attrs.cgroup_membership = "no_cpu_controller";
  return attrs;
}
