import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exportDiagnostics, type ExportDiagnosticsOptions, type ExportDiagnosticsResult } from "./diagnosticsExport";
import {
  DIAGNOSTICS_REPORT_ISSUE_LOCK_STALE_MS,
  DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR,
  exportReportIssueDiagnostics,
  reportIssueDiagnosticsDir,
} from "./diagnosticsReportIssueExport";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-24T10:00:00Z");
const WINDOW = { from: new Date("2026-11-24T00:00:00Z"), to: NOW };

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "raft-diag-ri-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A packer that records its options and writes a small file where it was told. */
function fakePacker(calls: ExportDiagnosticsOptions[]) {
  return async (_home: string, opts: ExportDiagnosticsOptions): Promise<ExportDiagnosticsResult> => {
    calls.push(opts);
    await writeFile(opts.outPath!, "PK-fake", { flag: "wx", mode: 0o600 });
    return {
      path: opts.outPath!,
      zipBytes: 7,
      manifest: { servers: opts.serverId ? [opts.serverId] : "all", skipped: [] } as unknown as ExportDiagnosticsResult["manifest"],
      pruned: [],
    };
  };
}

describe("exportReportIssueDiagnostics", () => {
  test("packs only the bound server's runner logs into a private zip that cleanup removes", () => withHome(async (home) => {
    for (const id of [S1, S2]) {
      await mkdir(join(home, "computer", "servers", id), { recursive: true });
      await writeFile(join(home, "computer", "servers", id, "runner.log"), `2026-11-24 09:00:00Z [INFO] runner ${id} up\n`);
    }
    const result = await exportReportIssueDiagnostics(home, S2, WINDOW, {
      now: () => NOW,
      exportImpl: (h, opts) => exportDiagnostics(h, { ...opts, statusSnapshot: async () => ({}) }),
    });
    assert.ok(result.ok);
    const dir = reportIssueDiagnosticsDir(home);
    assert.equal(join(result.path, ".."), dir);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(result.path)).mode & 0o777, 0o600);
    const zip = await readFile(result.path, "latin1");
    assert.ok(zip.includes(`computer/servers/${S2}/runner.log`));
    assert.ok(!zip.includes(S1), "another server's directory never goes in");
    assert.deepEqual(result.manifest.servers, [S2]);
    assert.equal(result.truncated, false);
    // Not in the user's own diagnostics/ directory (its last-5 list is theirs).
    assert.deepEqual(await readdir(join(home, "computer", "diagnostics")).catch(() => []), []);
    await result.cleanup();
    await result.cleanup();
    assert.deepEqual(await readdir(dir), ["history.json"]);
  }));

  test("passes the window and the bound server id, never a path from outside or desktop log dirs", () => withHome(async (home) => {
    const calls: ExportDiagnosticsOptions[] = [];
    const result = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker(calls) });
    assert.ok(result.ok);
    await result.cleanup();
    assert.equal(calls.length, 1);
    const { outPath, ...rest } = calls[0]!;
    assert.deepEqual(rest, { window: WINDOW, serverId: S1, now: NOW });
    assert.match(outPath!, /diagnostics-report-issue[/\\]bundle-[0-9a-f-]{36}\.zip$/);
  }));

  test("rejects a server id that is not a UUID", () => withHome(async (home) => {
    await assert.rejects(exportReportIssueDiagnostics(home, "../other", WINDOW, { now: () => NOW, exportImpl: fakePacker([]) }));
  }));

  test(`at most ${DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR} per rolling hour, machine-wide`, () => withHome(async (home) => {
    let nowMs = NOW.getTime();
    const deps = { now: () => new Date(nowMs), exportImpl: fakePacker([]) };
    for (let i = 0; i < DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR; i += 1) {
      // Alternate servers: the budget is the machine's, not one runner's.
      const ok = await exportReportIssueDiagnostics(home, i % 2 ? S1 : S2, WINDOW, deps);
      assert.ok(ok.ok);
      await ok.cleanup();
      nowMs += 60_000;
    }
    const refused = await exportReportIssueDiagnostics(home, S1, WINDOW, deps);
    assert.deepEqual(refused, { ok: false, code: "diagnostics_rate_limited", retryAfterMs: 60 * 60_000 - 3 * 60_000 });
    nowMs = NOW.getTime() + 60 * 60_000 + 1;
    const again = await exportReportIssueDiagnostics(home, S1, WINDOW, deps);
    assert.ok(again.ok);
    await again.cleanup();
  }));

  test("a failed pack still counts and leaves no zip behind", () => withHome(async (home) => {
    const failing = async (_h: string, opts: ExportDiagnosticsOptions): Promise<ExportDiagnosticsResult> => {
      await writeFile(opts.outPath!, "partial");
      throw new Error("disk full");
    };
    for (let i = 0; i < DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR; i += 1) {
      await assert.rejects(exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: failing }), /disk full/);
    }
    assert.deepEqual(await readdir(reportIssueDiagnosticsDir(home)), ["history.json"]);
    const refused = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.equal(refused.ok, false);
  }));

  test("refuses a second request while one is packing or uploading", () => withHome(async (home) => {
    const first = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.ok(first.ok);
    const second = await exportReportIssueDiagnostics(home, S2, WINDOW, { now: () => NOW, exportImpl: fakePacker([]), pid: 424242, isAlive: () => true });
    assert.deepEqual(second, { ok: false, code: "diagnostics_busy" });
    // The first request's zip is still there for its upload.
    await stat(first.path);
    await first.cleanup();
    const third = await exportReportIssueDiagnostics(home, S2, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.ok(third.ok);
    await third.cleanup();
  }));

  test("concurrent requests in one process: exactly one packs", () => withHome(async (home) => {
    const results = await Promise.all([S1, S2, S1].map((id) => exportReportIssueDiagnostics(home, id, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) })));
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => !r.ok && r.code), ["diagnostics_busy", "diagnostics_busy"]);
    for (const r of results) if (r.ok) await r.cleanup();
  }));

  test("a lock left by a dead process or older than the stale bound is taken over; leftovers are removed", () => withHome(async (home) => {
    const dir = reportIssueDiagnosticsDir(home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const leftover = join(dir, "bundle-00000000-0000-4000-8000-000000000000.zip");
    await writeFile(leftover, "old");
    await writeFile(join(dir, "packing.lock"), JSON.stringify({ pid: 999999, startedAt: NOW.getTime(), nonce: "n1" }));
    const dead = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]), isAlive: () => false });
    assert.ok(dead.ok);
    await assert.rejects(stat(leftover));
    await dead.cleanup();

    await writeFile(join(dir, "packing.lock"), JSON.stringify({ pid: 999999, startedAt: NOW.getTime() - DIAGNOSTICS_REPORT_ISSUE_LOCK_STALE_MS - 1, nonce: "n2" }));
    const old = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]), isAlive: () => true });
    assert.ok(old.ok);
    await old.cleanup();

    await writeFile(join(dir, "packing.lock"), JSON.stringify({ pid: 999999, startedAt: NOW.getTime(), nonce: "n1" }));
    const live = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]), isAlive: () => true });
    assert.deepEqual(live, { ok: false, code: "diagnostics_busy" });
  }));

  test("a lock this process did not take, under its own pid, is a previous service's leftover", () => withHome(async (home) => {
    const dir = reportIssueDiagnosticsDir(home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "packing.lock"), JSON.stringify({ pid: process.pid, startedAt: NOW.getTime(), nonce: "previous-service" }));
    const result = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.ok(result.ok);
    await result.cleanup();
  }));

  test("a corrupt lock is busy while fresh and taken over once old", () => withHome(async (home) => {
    const dir = reportIssueDiagnosticsDir(home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, "packing.lock");
    await writeFile(lock, "");
    await utimes(lock, NOW, NOW);
    const fresh = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.deepEqual(fresh, { ok: false, code: "diagnostics_busy" });
    const later = new Date(NOW.getTime() + 10_000);
    const old = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => later, exportImpl: fakePacker([]) });
    assert.ok(old.ok);
    await old.cleanup();
    assert.deepEqual((await readdir(dir)).sort(), ["history.json"]);
  }));

  test("an existing directory with a wider mode is made private", () => withHome(async (home) => {
    const dir = reportIssueDiagnosticsDir(home);
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
    const result = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
    assert.ok(result.ok);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    await result.cleanup();
  }));

  test("a release racing a new request never leaves two holders", () => withHome(async (home) => {
    // The budget is reset every round: this is about the lock only.
    const deps = () => ({ now: () => NOW, exportImpl: fakePacker([]) });
    for (let round = 0; round < 40; round += 1) {
      await rm(join(reportIssueDiagnosticsDir(home), "history.json"), { force: true });
      const first = await exportReportIssueDiagnostics(home, S1, WINDOW, deps());
      assert.ok(first.ok);
      const [, second] = await Promise.all([first.cleanup(), exportReportIssueDiagnostics(home, S2, WINDOW, deps())]);
      const third = await exportReportIssueDiagnostics(home, S1, WINDOW, deps());
      assert.ok(!(second.ok && third.ok), `round ${round}: two holders`);
      for (const r of [second, third]) if (r.ok) await r.cleanup();
    }
  }));

  test("setting the clock back does not reset the hourly budget", () => withHome(async (home) => {
    for (let i = 0; i < DIAGNOSTICS_REPORT_ISSUE_MAX_PER_HOUR; i += 1) {
      const ok = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => NOW, exportImpl: fakePacker([]) });
      assert.ok(ok.ok);
      await ok.cleanup();
    }
    const earlier = new Date(NOW.getTime() - 30 * 60_000);
    const refused = await exportReportIssueDiagnostics(home, S1, WINDOW, { now: () => earlier, exportImpl: fakePacker([]) });
    assert.equal(refused.ok, false);
    assert.ok(!refused.ok && refused.code === "diagnostics_rate_limited" && refused.retryAfterMs! <= 60 * 60_000);
  }));
});
