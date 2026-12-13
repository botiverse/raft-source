import assert from "node:assert/strict";
import { test } from "vitest";
import { applyCgroupMemoryBounds, parseDarwinVmStat, parseLinuxMeminfo, readCgroupMemoryBounds, readMachineMemoryStatus } from "./machineMemory";

test("Linux memory is MemAvailable over MemTotal, not MemFree", () => {
  const meminfo = [
    "MemTotal:       16303428 kB",
    "MemFree:          412376 kB",
    "MemAvailable:   11873544 kB",
    "Buffers:          302148 kB",
  ].join("\n");
  assert.deepEqual(parseLinuxMeminfo(meminfo), { availableBytes: 11873544 * 1024, totalBytes: 16303428 * 1024 });
});

test("meminfo without MemAvailable or with impossible values gives no report", () => {
  assert.equal(parseLinuxMeminfo("MemTotal:       16303428 kB\nMemFree:          412376 kB\n"), null);
  assert.equal(parseLinuxMeminfo("MemTotal:       100 kB\nMemAvailable:   200 kB\n"), null);
  assert.equal(parseLinuxMeminfo(""), null);
});

test("this machine reports a plausible memory status", async () => {
  const status = await readMachineMemoryStatus();
  assert.ok(status);
  assert.ok(status.totalBytes > 0 && status.availableBytes <= status.totalBytes);
});

const GIB = 1024 ** 3;

// A 24 GiB Apple silicon Mac, memory pressure green: Activity Monitor shows
// App ~8.3 GiB, Wired ~3.46 GiB, Compressed ~6.56 GiB, and ~4.8 GB of cached
// files; only 17400 pages (285 MB) are free.
const VM_STAT_24G = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               17400.",
  "Pages active:                            402311.",
  "Pages inactive:                          389877.",
  "Pages speculative:                         5021.",
  "Pages throttled:                              0.",
  "Pages wired down:                        226755.",
  "Pages purgeable:                          16051.",
  "\"Translation faults\":                 912837465.",
  "Pages copy-on-write:                   18273645.",
  "Pages zero filled:                    401827364.",
  "Pages reactivated:                     29384756.",
  "Pages purged:                           1928374.",
  "File-backed pages:                       294205.",
  "Anonymous pages:                         560000.",
  "Pages stored in compressor:             1503321.",
  "Pages occupied by compressor:            429916.",
  "Decompressions:                        38475612.",
  "Compressions:                          49283746.",
  "Pageins:                               19283746.",
  "Pageouts:                                 92837.",
  "Swapins:                                      0.",
  "Swapouts:                                     0.",
  "",
].join("\n");

test("macOS memory is total minus App + Wired + Compressed, not free pages", () => {
  const usedPages = (560000 - 16051) + 226755 + 429916;
  const status = parseDarwinVmStat(VM_STAT_24G, 24 * GIB);
  assert.deepEqual(status, { availableBytes: 24 * GIB - usedPages * 16384, totalBytes: 24 * GIB });
  // ~5.7 GiB available (~76% used), where os.freemem() would say 285 MB.
  assert.ok(status && status.availableBytes > 5.5 * GIB && status.availableBytes < 6 * GIB);
});

test("vm_stat used beyond total clamps to nothing available", () => {
  assert.deepEqual(parseDarwinVmStat(VM_STAT_24G, 8 * GIB), { availableBytes: 0, totalBytes: 8 * GIB });
});

test("malformed vm_stat gives no report", () => {
  assert.equal(parseDarwinVmStat("", 24 * GIB), null);
  assert.equal(parseDarwinVmStat(VM_STAT_24G.replace("page size of 16384 bytes", "page size unknown"), 24 * GIB), null);
  assert.equal(parseDarwinVmStat(VM_STAT_24G.replace(/^Pages occupied by compressor:.*$/m, ""), 24 * GIB), null);
  assert.equal(parseDarwinVmStat(VM_STAT_24G.replace("Anonymous pages:                         560000.", "Anonymous pages: lots"), 24 * GIB), null);
});

function exec(result: { stdout?: string; error?: Error; throws?: boolean }) {
  const calls: string[] = [];
  const run = (file: string, _args: readonly string[], _options: { timeout: number }, callback: (error: Error | null, stdout: string) => void) => {
    calls.push(file);
    if (result.throws) throw new Error("spawn failed");
    callback(result.error ?? null, result.stdout ?? "");
  };
  return { calls, run };
}

const FREE = 285_081_600;

test("darwin reads vm_stat; a failing or unparsable vm_stat falls back to os.freemem()", async () => {
  const base = { platform: "darwin" as const, totalmem: () => 24 * GIB, freemem: () => FREE };
  const ok = exec({ stdout: VM_STAT_24G });
  const status = await readMachineMemoryStatus({ ...base, execFile: ok.run });
  assert.deepEqual(ok.calls, ["/usr/bin/vm_stat"]);
  assert.deepEqual(status, parseDarwinVmStat(VM_STAT_24G, 24 * GIB));
  for (const failing of [exec({ error: new Error("timeout") }), exec({ throws: true }), exec({ stdout: "garbage" })]) {
    assert.deepEqual(await readMachineMemoryStatus({ ...base, execFile: failing.run }), { availableBytes: FREE, totalBytes: 24 * GIB });
  }
});

test("Windows reports os.freemem() and never runs vm_stat", async () => {
  const never = exec({ stdout: VM_STAT_24G });
  const status = await readMachineMemoryStatus({ platform: "win32", execFile: never.run, totalmem: () => 16 * GIB, freemem: () => 9 * GIB });
  assert.deepEqual(status, { availableBytes: 9 * GIB, totalBytes: 16 * GIB });
  assert.deepEqual(never.calls, []);
});

function files(entries: Record<string, string>) {
  return async (file: string) => entries[file] ?? null;
}

test("an Incus container's soft limit bounds the report: 16 GiB, not the host's 62", async () => {
  // Incus dev box: memory.high = 16 GiB on the container root, memory.max
  // unlimited, lxcfs shows the host's memory in /proc/meminfo.
  const bounds = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "0::/user.slice/user-1000.slice/user@1000.service/app.slice/raft-computer.service\n",
    "/sys/fs/cgroup/memory.max": "max\n",
    "/sys/fs/cgroup/memory.high": `${16 * GIB}\n`,
    "/sys/fs/cgroup/memory.current": `${3 * GIB}\n`,
  }));
  assert.deepEqual(bounds, [{ limitBytes: 16 * GIB, usageBytes: 3 * GIB }]);
  const status = applyCgroupMemoryBounds({ availableBytes: 60 * GIB, totalBytes: 62 * GIB }, bounds);
  assert.deepEqual(status, { availableBytes: 13 * GIB, totalBytes: 16 * GIB });
});

test("every finite limit up the tree counts; the tightest headroom wins", async () => {
  const bounds = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "0::/a/b\n",
    "/sys/fs/cgroup/a/b/memory.max": `${4 * GIB}\n`,
    "/sys/fs/cgroup/a/b/memory.high": "max\n",
    "/sys/fs/cgroup/a/b/memory.current": `${1 * GIB}\n`,
    "/sys/fs/cgroup/a/memory.max": `${8 * GIB}\n`,
    "/sys/fs/cgroup/a/memory.current": `${7 * GIB}\n`,
  }));
  assert.deepEqual(bounds, [
    { limitBytes: 4 * GIB, usageBytes: 1 * GIB },
    { limitBytes: 8 * GIB, usageBytes: 7 * GIB },
  ]);
  // b has 3 GiB of room, but a only 1 GiB: a new agent gets at most 1 GiB.
  assert.deepEqual(
    applyCgroupMemoryBounds({ availableBytes: 20 * GIB, totalBytes: 32 * GIB }, bounds),
    { availableBytes: 1 * GIB, totalBytes: 4 * GIB },
  );
});

test("cgroup v1 limit_in_bytes counts, its 'unlimited' value does not", async () => {
  const limited = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "12:pids:/x\n9:memory:/docker/abc\n",
    "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": `${2 * GIB}\n`,
    "/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes": `${512 * 1024 ** 2}\n`,
    "/sys/fs/cgroup/memory/docker/memory.limit_in_bytes": "9223372036854771712\n",
  }));
  assert.deepEqual(limited, [{ limitBytes: 2 * GIB, usageBytes: 512 * 1024 ** 2 }]);
});

test("no limits, or nothing readable, leaves meminfo as it is", async () => {
  const meminfo = { availableBytes: 10 * GIB, totalBytes: 16 * GIB };
  const bare = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "0::/user.slice\n",
    "/sys/fs/cgroup/user.slice/memory.max": "max\n",
    "/sys/fs/cgroup/user.slice/memory.high": "max\n",
  }));
  assert.deepEqual(bare, []);
  assert.deepEqual(await readCgroupMemoryBounds(files({})), []);
  assert.deepEqual(applyCgroupMemoryBounds(meminfo, []), meminfo);
  // A cgroup already past its limit has no headroom, never a negative one.
  assert.deepEqual(
    applyCgroupMemoryBounds(meminfo, [{ limitBytes: 4 * GIB, usageBytes: 5 * GIB }]),
    { availableBytes: 0, totalBytes: 4 * GIB },
  );
});

test("reclaimable file cache is not counted as used", async () => {
  const bounds = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "0::/\n",
    "/sys/fs/cgroup/memory.high": `${16 * GIB}\n`,
    "/sys/fs/cgroup/memory.current": `${15 * GIB}\n`,
    "/sys/fs/cgroup/memory.stat": `anon ${3 * GIB}\nfile ${12 * GIB}\ninactive_file ${10 * GIB}\nactive_file ${2 * GIB}\n`,
  }));
  assert.deepEqual(bounds, [{ limitBytes: 16 * GIB, usageBytes: 5 * GIB }]);
});

test("a hybrid host reads the v1 memory controller, not the empty v2 tree", async () => {
  const bounds = await readCgroupMemoryBounds(files({
    "/proc/self/cgroup": "12:memory:/docker/abc\n0::/docker/abc\n",
    "/sys/fs/cgroup/docker/abc/memory.max": `${1 * GIB}\n`,
    "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": `${2 * GIB}\n`,
    "/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes": `${1 * GIB}\n`,
    "/sys/fs/cgroup/memory/docker/abc/memory.stat": `inactive_file 9\ntotal_inactive_file ${512 * 1024 ** 2}\n`,
  }));
  assert.deepEqual(bounds, [{ limitBytes: 2 * GIB, usageBytes: 512 * 1024 ** 2 }]);
});

test("the walk stays inside the cgroup mount", async () => {
  const read: string[] = [];
  await readCgroupMemoryBounds(async (file) => {
    read.push(file);
    return file === "/proc/self/cgroup" ? "0::/\n" : null;
  });
  assert.deepEqual(read.filter((file) => !file.startsWith("/sys/fs/cgroup/") && file !== "/proc/self/cgroup"), []);
  const outside: string[] = [];
  await readCgroupMemoryBounds(async (file) => {
    outside.push(file);
    return file === "/proc/self/cgroup" ? "0::/../../host.slice\n" : null;
  });
  assert.deepEqual(outside, ["/proc/self/cgroup"]);
});
