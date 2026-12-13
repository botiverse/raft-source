import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

import {
  diagnosticsBundleName,
  exportDiagnostics,
  filterLogToWindow,
  maskHomeAccounts,
  RAFT_KEY_SURVIVOR,
  redactDiagnosticsJson,
  redactDiagnosticsText,
  resolveDiagnosticsWindow,
  statusForServer,
  type DiagnosticsManifest,
} from "./diagnosticsExport";
import { buildZip, prepareZipEntry } from "./diagnosticsZip";

/** A small reader for the archives we write: central directory → inflated entries, CRC checked. */
function readZip(buf: Buffer): Map<string, string> {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, "end of central directory");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const csize = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const localAt = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    assert.equal(buf.readUInt32LE(localAt), 0x04034b50);
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    assert.equal(method, 8);
    const data = inflateRawSync(buf.subarray(dataAt, dataAt + csize));
    assert.equal(crc32(data) >>> 0, crc, `crc of ${name}`);
    out.set(name, data.toString("utf8"));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "raft-diag-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function put(path: string, content: string, mtime?: Date): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  if (mtime) await utimes(path, mtime, mtime);
}

const NOW = new Date("2026-11-24T10:00:00Z");
const WINDOW = { from: new Date("2026-11-23T10:00:00Z"), to: NOW };
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const KEY = `sk_computer_${"ab12".repeat(16)}`;
const hex = (n: number) => n.toString(16).padStart(64, "0");
const statusSnapshot = async () => ({ loggedIn: false, slockHome: "/home/bob/.raft", apiKey: KEY });

describe("diagnostics zip writer", () => {
  test("entries round-trip through deflate with matching CRCs and UTF-8 names", () => {
    const zip = buildZip([
      prepareZipEntry({ name: "manifest.json", data: Buffer.from("{}\n"), modifiedAt: NOW }),
      prepareZipEntry({ name: "computer/run/service.log", data: Buffer.from("héllo\n".repeat(1000)), modifiedAt: NOW }),
    ]);
    const files = readZip(zip);
    assert.deepEqual([...files.keys()], ["manifest.json", "computer/run/service.log"]);
    assert.equal(files.get("computer/run/service.log"), "héllo\n".repeat(1000));
  });

  test("refuses entry names that could escape the extraction directory", () => {
    for (const name of ["/etc/passwd", "a/../../b", ""]) {
      assert.throws(() => prepareZipEntry({ name, data: Buffer.alloc(0), modifiedAt: NOW }));
    }
  });
});

describe("resolveDiagnosticsWindow", () => {
  test("defaults to the last 24 hours and accepts the --since choices", () => {
    assert.deepEqual(resolveDiagnosticsWindow({}, NOW), { from: new Date("2026-11-23T10:00:00Z"), to: NOW });
    assert.deepEqual(resolveDiagnosticsWindow({ since: "7d" }, NOW).from, new Date("2026-11-17T10:00:00Z"));
    assert.deepEqual(resolveDiagnosticsWindow({ since: "1h" }, NOW).from, new Date("2026-11-24T09:00:00Z"));
  });

  test("--from/--to need a zone, an order, and at most 14 days", () => {
    const w = resolveDiagnosticsWindow({ from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00+08:00" }, NOW);
    assert.equal(w.to.toISOString(), "2026-11-20T16:00:00.000Z");
    assert.equal(resolveDiagnosticsWindow({ to: "2026-11-21T00:00:00Z" }, NOW).from.toISOString(), "2026-11-20T00:00:00.000Z");
    const code = (fn: () => unknown) => {
      try { fn(); } catch (err) { return (err as { code?: string }).code; }
      return "none";
    };
    assert.equal(code(() => resolveDiagnosticsWindow({ since: "3d" }, NOW)), "DIAGNOSTICS_INVALID_WINDOW");
    assert.equal(code(() => resolveDiagnosticsWindow({ since: "1h", from: "2026-11-20T00:00:00Z" }, NOW)), "DIAGNOSTICS_INVALID_WINDOW");
    assert.equal(code(() => resolveDiagnosticsWindow({ from: "2026-11-20T00:00:00" }, NOW)), "DIAGNOSTICS_INVALID_WINDOW");
    assert.equal(code(() => resolveDiagnosticsWindow({ from: "2026-11-22T00:00:00Z", to: "2026-11-21T00:00:00Z" }, NOW)), "DIAGNOSTICS_INVALID_WINDOW");
    assert.equal(code(() => resolveDiagnosticsWindow({ from: "2026-11-01T00:00:00Z" }, NOW)), "DIAGNOSTICS_INVALID_WINDOW");
  });
});

describe("diagnostics redaction", () => {
  test("home account names become ~ on macOS, Linux and Windows, keeping the rest of the path", () => {
    assert.equal(maskHomeAccounts("open /home/bob/.raft/computer/run/service.log"), "open ~/.raft/computer/run/service.log");
    assert.equal(maskHomeAccounts("cwd=/Users/alice"), "cwd=~");
    assert.equal(maskHomeAccounts(String.raw`C:\Users\Bob Smith\AppData\Local\raft.exe failed`), String.raw`~\AppData\Local\raft.exe failed`);
    assert.equal(maskHomeAccounts(String.raw`{"path":"C:\\Users\\bob\\.raft"}`), String.raw`{"path":"~\\.raft"}`);
    assert.equal(maskHomeAccounts("c:/users/carol/x"), "~/x");
    const out = redactDiagnosticsText(String.raw`spawn C:\Users\dave\.raft\agents\a1\run.cmd ENOENT`);
    assert.ok(!out.includes("dave"), out);
    assert.ok(out.includes(String.raw`~\.raft\agents\a1\run.cmd`), out);
  });

  test("shared secret rules apply, URLs keep host and path, and a cut PEM block is masked", () => {
    const out = redactDiagnosticsText([
      "2026-11-24 09:00:00Z [INFO] Authorization: Bearer abcdefghijklmnop1234",
      `2026-11-24 09:00:01Z [INFO] key ${KEY}`,
      "2026-11-24 09:00:02Z [INFO] GET https://api.raft.example/v1/x?sig=SECRET123",
      "2026-11-24 09:00:03Z [INFO] mail bob@example.com",
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    ].join("\n"));
    assert.ok(!out.includes("abcdefghijklmnop1234"));
    assert.ok(!out.includes(KEY));
    assert.ok(out.includes("https://api.raft.example/v1/x?"), out);
    assert.ok(!out.includes("SECRET123"));
    assert.ok(!out.includes("bob@example.com"));
    assert.ok(!out.includes("MIIEvQ"));
  });

  test("JSON values under sensitive-looking keys are masked whole; other strings are redacted", () => {
    const out = redactDiagnosticsJson({
      apiKey: KEY,
      env: { OPENAI_API_KEY: "x", PATH: "/usr/bin" },
      accessToken: "t",
      nested: [{ password: "p", cwd: "/home/bob/work" }],
      hasToken: true,
      tokenCount: null,
      version: "1.25.15",
    });
    assert.deepEqual(out, {
      apiKey: "***REDACTED***",
      env: "***REDACTED***",
      accessToken: "***REDACTED***",
      nested: [{ password: "***REDACTED***", cwd: "~/work" }],
      hasToken: true,
      tokenCount: null,
      version: "1.25.15",
    });
  });
});

describe("leftover Raft key check", () => {
  test("real key formats are caught wherever they sit; plain identifiers are not", () => {
    const hex64 = "0123456789abcdef".repeat(4);
    for (const text of [
      `xsk_computer_${hex64}`,
      `id=sk_machine_${hex64}`,
      `token:sk_agent_${"9f".repeat(24)}`,
      // base64url, as the credential proxy mints it: `_` and `-` inside.
      "proxy sap_Ab3_-xY9zQ0_kLm-NoPq",
      "short sk_computer_ab12cd34",
    ]) assert.ok(RAFT_KEY_SURVIVOR.test(text), text);
    for (const text of ["task_agent_identifier", "disk_machine_count", "ask_daemon_status_ok", "sk_computer_", "sap_flow"]) {
      assert.ok(!RAFT_KEY_SURVIVOR.test(text), text);
    }
  });
});

describe("filterLogToWindow", () => {
  test("keeps dated lines in the window and their continuation lines", () => {
    const text = [
      "orphan before any timestamp",
      "2026-11-22 09:00:00Z [INFO] too old",
      "  at stack (old)",
      "2026-11-23T12:00:00.123Z [WARN] in window",
      "  at stack (kept)",
      "20261124T090000Z upgrade step",
      `2026-11-24 09:30:00Z ${"x".repeat(2500)}`,
    ].join("\n");
    const out = filterLogToWindow(text, WINDOW, NOW);
    assert.deepEqual(out.text.split("\n").slice(0, 3), [
      "2026-11-23T12:00:00.123Z [WARN] in window",
      "  at stack (kept)",
      "20261124T090000Z upgrade step",
    ]);
    assert.equal(out.linesKept, 4);
    assert.equal(out.linesOutsideWindow, 2);
    assert.equal(out.undatedLines, 1);
    assert.equal(out.linesCut, 1);
    assert.ok(out.text.includes("...[truncated]"));
  });

  test("a file with no timestamps at all is kept whole when written in the window", () => {
    assert.equal(filterLogToWindow("a\nb\n", WINDOW, NOW).linesKept, 2);
    assert.equal(filterLogToWindow("a\nb\n", WINDOW, new Date("2026-11-01T00:00:00Z")).linesKept, 0);
  });
});

async function seedComputer(home: string): Promise<string> {
  const c = join(home, "computer");
  const recent = new Date("2026-11-24T08:00:00Z");
  const old = new Date("2026-11-01T00:00:00Z");
  await put(join(c, "user-session.json"), JSON.stringify({ accessToken: "user-token-secret" }));
  await put(join(c, "run", "service.log"), [
    "2026-11-20 08:00:00Z [INFO] old service line",
    "2026-11-24 08:00:00Z [INFO] service started in /home/bob/.raft",
    "2026-11-24 08:00:01Z [WARN] token=supersecretvalue123",
    `2026-11-24 08:00:02Z [INFO] server ${S1} unlinked`,
  ].join("\n"), recent);
  await put(join(c, "run", "service.state.json"), JSON.stringify({ crashHistory: [{ at: "2026-11-24T07:00:00Z" }] }), old);
  await put(join(c, "run", "service.2026-11-23.log"), "2026-11-23 20:00:00Z [INFO] archived in window\n", recent);
  await put(join(c, "run", "service.2026-11-10.log"), "2026-11-10 20:00:00Z [INFO] archived long ago\n", old);
  await put(join(c, "upgrade.log"), `20261124T070000Z upgrade marker key=${KEY}\n`, recent);
  for (const id of [S1, S2]) {
    await put(join(c, "servers", id, "runner.log"), `2026-11-24 09:00:00Z [INFO] runner ${id} connected\n`, recent);
    await put(join(c, "servers", id, "runner.state.json"), JSON.stringify({ apiKey: KEY, serverId: id }), recent);
    await put(join(c, "servers", id, "health.json"), JSON.stringify({ ok: true }), old);
  }
  await put(join(c, "servers", S1, "runner.2026-11-23.log"), "2026-11-23 23:00:00Z [INFO] s1 archive\n", recent);
  // Receipts: 7, all old; the newest 5 go in anyway, the other two are outside the window.
  for (let i = 0; i < 7; i += 1) {
    await put(join(c, "installer", "receipts", `${hex(i + 1)}.json`), JSON.stringify({ state: "failed", i }), new Date(old.getTime() + i * 60_000));
  }
  await put(join(c, "installer", "operations", hex(9), "plan.json"), JSON.stringify({ step: "swap", from: "C:\\Users\\Eve\\x" }), recent);
  await put(join(c, "installer", "operations", hex(9), "artifact.bin"), "BINARY", recent);
  await put(join(c, "installer", "diagnostics", "cli-0f0e0d0c-0b0a-4908-8706-050403020100.json"), JSON.stringify({ error: "boom" }), recent);
  await put(join(c, "installer", "upgrade-trace", `${hex(10)}.jsonl`), `${JSON.stringify({ step: "a", reason: "ok" })}\nnot json\n`, recent);
  await put(join(c, "installer", "launches", `${hex(11)}.log`), "installer stdout without timestamps\n", recent);
  await put(join(c, "installer", "active.json"), JSON.stringify({ id: "op" }), old);
  // Machine-wide records that name a server (S-7).
  await put(join(c, "installer", "last-remote-upgrade.json"), JSON.stringify({ requestId: "r1", originServerId: S1 }), recent);
  await put(join(c, "installer", "bin", "raft-computer"), "BINARY", recent);
  await put(join(c, "quarantine", "x.log"), "nope", recent);
  await put(join(home, "agents", "a1", ".env"), "OPENAI_API_KEY=sk-live", recent);
  // Tenny's case: a link named like a whitelisted record, pointing at the key file.
  await symlink(join(c, "servers", S1, "runner.state.json"), join(c, "installer", "diagnostics", "x.json"));
  await symlink(join(c, "servers", S1, "runner.state.json"), join(c, "installer", "diagnostics", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.json"));
  await link(join(c, "servers", S2, "runner.state.json"), join(c, "installer", "diagnostics", "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee.json"));
  // A whole directory swapped for a link.
  const outside = join(home, "elsewhere");
  await put(join(outside, `${hex(12)}.jsonl`), JSON.stringify({ leaked: true }), recent);
  await symlink(outside, join(c, "installer", "upgrade-trace-link"));
  await rm(join(c, "installer", "launches"), { recursive: true });
  await mkdir(join(outside, "launches"), { recursive: true });
  await put(join(outside, "launches", `${hex(13)}.log`), "leaked launch log\n", recent);
  await symlink(join(outside, "launches"), join(c, "installer", "launches"));
  return c;
}

describe("exportDiagnostics", () => {
  test("bundles the whitelist only, redacted and windowed, with a manifest", () => withHome(async (home) => {
    const c = await seedComputer(home);
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    assert.equal(result.path, join(c, "diagnostics", diagnosticsBundleName(NOW)));
    assert.equal(result.path.endsWith("raft-computer-diagnostics-20261124T100000Z.zip"), true);
    if (process.platform !== "win32") assert.equal((await lstat(result.path)).mode & 0o777, 0o600);

    const zip = await readFile(result.path);
    const files = readZip(zip);
    const names = [...files.keys()].sort();
    assert.deepEqual(names, [
      "computer/installer/active.json",
      "computer/upgrade.log",
      "computer/installer/diagnostics/cli-0f0e0d0c-0b0a-4908-8706-050403020100.json",
      "computer/installer/last-remote-upgrade.json",
      "computer/installer/operations/" + hex(9) + "/plan.json",
      ...[3, 4, 5, 6, 7].map((i) => `computer/installer/receipts/${hex(i)}.json`),
      `computer/installer/upgrade-trace/${hex(10)}.jsonl`,
      "computer/run/service.2026-11-23.log",
      "computer/run/service.log",
      "computer/run/service.state.json",
      `computer/servers/${S1}/health.json`,
      `computer/servers/${S1}/runner.2026-11-23.log`,
      `computer/servers/${S1}/runner.log`,
      `computer/servers/${S2}/health.json`,
      `computer/servers/${S2}/runner.log`,
      "manifest.json",
      "status.json",
    ].sort());

    const all = [...files.values()].join("\n");
    for (const secret of [KEY, "user-token-secret", "supersecretvalue123", "bob", "Eve", "leaked", "sk-live", "BINARY"]) {
      assert.ok(!all.includes(secret), `bundle must not contain ${secret}`);
    }
    assert.ok(files.get("computer/run/service.log")!.includes("service started in ~/.raft"));
    assert.ok(!files.get("computer/run/service.log")!.includes("old service line"));
    assert.ok(files.get("status.json")!.includes('"apiKey": "***REDACTED***"'));

    const manifest = JSON.parse(files.get("manifest.json")!) as DiagnosticsManifest;
    assert.equal(manifest.kind, "raft-computer-diagnostics");
    assert.deepEqual(manifest.window, { from: "2026-11-23T10:00:00.000Z", to: "2026-11-24T10:00:00.000Z" });
    assert.equal(manifest.servers, "all");
    const skipped = Object.fromEntries(manifest.skipped.map((s) => [s.path, s.reason]));
    assert.equal(skipped["installer/diagnostics/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.json"], "symlink");
    assert.equal(skipped["installer/diagnostics/bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee.json"], "hard_link");
    assert.equal(skipped["installer/launches"], "symlink");
    assert.ok(files.get("computer/upgrade.log")!.includes("upgrade marker"));
    assert.equal(skipped[`installer/receipts/${hex(1)}.json`], "outside_window");
    assert.equal(skipped["installer/diagnostics/x.json"], undefined, "not a whitelisted name: never considered");
    const trace = manifest.files.find((f) => f.path.endsWith(".jsonl"))!;
    assert.equal(trace.unparseableJson, true);
    const serviceLog = manifest.files.find((f) => f.path === "run/service.log")!;
    assert.equal(serviceLog.linesOutsideWindow, 1);
    assert.ok(serviceLog.redactions >= 1);
  }));

  test("with a server only that server's directory goes in", () => withHome(async (home) => {
    await seedComputer(home);
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, serverId: S2, statusSnapshot });
    const names = [...readZip(await readFile(result.path)).keys()];
    assert.ok(names.includes(`computer/servers/${S2}/runner.log`));
    assert.ok(!names.some((n) => n.includes(S1)));
    assert.deepEqual(result.manifest.servers, [S2]);
    // S-7: the machine-wide logs and installer records name the other servers, so one server's bundle leaves them out.
    assert.deepEqual(names.filter((n) => /^computer\/(run\/service.*\.log|upgrade\.log|installer\/(last-remote-upgrade\.json|receipts|operations|diagnostics|upgrade-trace|launches))/.test(n)), []);
    assert.ok(!names.includes("computer/installer/last-remote-upgrade.json"));
    assert.ok(names.includes("computer/run/service.state.json"));
    assert.ok(names.includes("computer/installer/active.json"));
    assert.equal(result.manifest.machineWideLeftOut, true);
    assert.ok(!(await readFile(result.path)).includes(Buffer.from(S1)));
  }));

  test("with all servers the machine-wide logs and installer records go in", () => withHome(async (home) => {
    await seedComputer(home);
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    const names = [...readZip(await readFile(result.path)).keys()];
    for (const name of ["computer/run/service.log", "computer/upgrade.log", "computer/installer/last-remote-upgrade.json"]) assert.ok(names.includes(name), name);
    assert.ok(names.some((n) => n.startsWith("computer/installer/receipts/")));
    assert.equal(result.manifest.machineWideLeftOut, undefined);
  }));

  test("statusForServer leaves a snapshot without a servers list alone", () => {
    assert.deepEqual(statusForServer({ error: "x" }, S1), { error: "x" });
    assert.deepEqual(statusForServer({ servers: "nope" }, S1), { servers: "nope" });
    assert.equal(statusForServer(null, S1), null);
  });

  test("with a server the status snapshot lists only that server's row", () => withHome(async (home) => {
    await seedComputer(home);
    const twoServers = async () => ({
      loggedIn: true,
      servers: [
        { serverId: S1, serverSlug: "other-team", serverUrl: "https://other.example" },
        { serverId: S2, serverSlug: "this-team", serverUrl: "https://this.example" },
      ],
    });
    const scoped = await exportDiagnostics(home, { window: WINDOW, now: NOW, serverId: S2, statusSnapshot: twoServers, outPath: join(home, "scoped.zip") });
    const status = JSON.parse(readZip(await readFile(scoped.path)).get("status.json")!) as { servers: Array<{ serverId: string }>; loggedIn: boolean };
    assert.deepEqual(status.servers.map((row) => row.serverId), [S2]);
    assert.equal(status.loggedIn, true);
    const all = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot: twoServers, outPath: join(home, "all.zip") });
    const allStatus = JSON.parse(readZip(await readFile(all.path)).get("status.json")!) as { servers: unknown[] };
    assert.equal(allStatus.servers.length, 2);
  }));

  test("the size cap leaves out the oldest archives first and says so", () => withHome(async (home) => {
    const c = join(home, "computer");
    const line = (day: string) => `${day} 08:00:00Z [INFO] ${"z".repeat(1500)}\n`.repeat(40);
    await put(join(c, "run", "service.log"), line("2026-11-24"), NOW);
    for (const day of ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]) {
      await put(join(c, "run", `service.${day}.log`), line(day), NOW);
    }
    const result = await exportDiagnostics(home, {
      window: { from: new Date("2026-11-17T00:00:00Z"), to: NOW },
      now: NOW,
      statusSnapshot,
      caps: { maxUncompressedBytes: 200_000, reservedBytes: 0 },
    });
    const kept = result.manifest.files.map((f) => f.path);
    const capped = result.manifest.skipped.filter((s) => s.reason === "size_cap").map((s) => s.path);
    assert.deepEqual(kept, ["run/service.log", "run/service.2026-11-23.log", "run/service.2026-11-22.log"]);
    assert.deepEqual(capped, ["run/service.2026-11-21.log", "run/service.2026-11-20.log", "run/service.2026-11-19.log", "run/service.2026-11-18.log"]);
  }));

  test("only the newest 5 bundles stay in the default directory; other files there are untouched", () => withHome(async (home) => {
    const dir = join(home, "computer", "diagnostics");
    for (let i = 0; i < 6; i += 1) await put(join(dir, diagnosticsBundleName(new Date(Date.UTC(2026, 10, 1 + i)))), "old");
    await put(join(dir, "local-diagnostics-123.json"), "{}");
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    const left = (await readdir(dir)).sort();
    assert.equal(left.filter((n) => n.startsWith("raft-computer-diagnostics-")).length, 5);
    assert.ok(left.includes("local-diagnostics-123.json"));
    assert.ok(left.includes(diagnosticsBundleName(NOW)));
    assert.equal(result.pruned.length, 2);
    // A second export in the same second gets its own name.
    const again = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    assert.equal(again.path, join(dir, diagnosticsBundleName(NOW, 1)));
  }));

  test("--out: a directory takes the default name, an existing file is never overwritten", () => withHome(async (home) => {
    const outDir = join(home, "out");
    await mkdir(outDir);
    const toDir = await exportDiagnostics(home, { window: WINDOW, now: NOW, outPath: outDir, statusSnapshot });
    assert.equal(toDir.path, join(outDir, diagnosticsBundleName(NOW)));
    assert.deepEqual(toDir.pruned, []);
    await assert.rejects(
      exportDiagnostics(home, { window: WINDOW, now: NOW, outPath: toDir.path, statusSnapshot }),
      (err: unknown) => (err as { code?: string }).code === "DIAGNOSTICS_OUT_EXISTS",
    );
    const named = await exportDiagnostics(home, { window: WINDOW, now: NOW, outPath: join(outDir, "mine.zip"), statusSnapshot });
    assert.equal(named.path, join(outDir, "mine.zip"));
  }));

  test("--desktop-logs: only the allowed names from each given dir, links refused, same redaction", () => withHome(async (home) => {
    const logs = join(home, "Library", "Logs", "raft-desktop");
    const shipit = join(home, "Library", "Caches", "build.raft.desktop.ShipIt");
    // Raft Desktop's shell log format (apps/desktop/src/main/shellLog.ts): JSON lines led by `ts`.
    await put(join(logs, "desktop.log"), [
      JSON.stringify({ ts: "2026-11-20T09:00:00.000Z", level: "info", event: "too.old" }),
      JSON.stringify({ ts: "2026-11-24T09:00:00.000Z", level: "info", event: "opened", path: "/Users/carol/x", note: "token=abcdef123456 dvat_0f0e0d0c-0b0a-4908-8706-050403020100" }),
    ].join("\n"), NOW);
    await put(join(logs, "main.log"), "not allowed\n", NOW);
    await put(join(logs, "Cookies"), "cookie-jar", NOW);
    await put(join(shipit, "ShipIt_stderr.log"), "install failed\n", NOW);
    await symlink(join(home, "computer-secret.txt"), join(shipit, "ShipIt_stdout.log"));
    await put(join(home, "computer-secret.txt"), "secret\n", NOW);
    const linkedDir = join(home, "linked-logs");
    await symlink(logs, linkedDir);
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot, desktopLogDirs: [logs, shipit, linkedDir, join(home, "missing")] });
    const files = readZip(await readFile(result.path));
    const desktop = [...files.keys()].filter((n) => n.startsWith("desktop/")).sort();
    assert.deepEqual(desktop, ["desktop/0/desktop.log", "desktop/1/ShipIt_stderr.log"]);
    const text = files.get("desktop/0/desktop.log")!;
    assert.ok(!text.includes("carol") && !text.includes("abcdef123456") && !text.includes("dvat_0f0e"), text);
    assert.ok(!text.includes("too.old"), "JSON-line timestamps are filtered to the window");
    assert.equal(result.manifest.files.find((f) => f.path === "desktop/0/desktop.log")!.linesOutsideWindow, 1);
    const skipped = Object.fromEntries(result.manifest.skipped.map((s) => [s.path, s.reason]));
    assert.equal(skipped["desktop/1/ShipIt_stdout.log"], "symlink");
    assert.equal(skipped["desktop/2"], "symlink");
    assert.equal(skipped["desktop/3"], "missing");
    assert.equal(result.manifest.desktopLogDirs[0], "~/Library/Logs/raft-desktop".replace("~", maskHomeAccounts(home)));
  }));

  test("the bundle just written is never pruned, even when older ones carry later timestamps", () => withHome(async (home) => {
    const dir = join(home, "computer", "diagnostics");
    for (let i = 0; i < 5; i += 1) await put(join(dir, diagnosticsBundleName(new Date(Date.UTC(2027, 0, 1 + i)))), "future");
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    const left = await readdir(dir);
    assert.ok(left.includes(diagnosticsBundleName(NOW)));
    assert.equal(left.length, 5);
    assert.equal(result.pruned.length, 1);
  }));

  test("the library refuses a window the CLI parser would refuse, before writing anything", () => withHome(async (home) => {
    for (const window of [{ from: NOW, to: WINDOW.from }, { from: new Date("2026-08-01T00:00:00Z"), to: NOW }]) {
      await assert.rejects(exportDiagnostics(home, { window, now: NOW, statusSnapshot }), (err: unknown) => (err as { code?: string }).code === "DIAGNOSTICS_INVALID_WINDOW");
    }
    await assert.rejects(
      exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot, outPath: join(home, "no", "such", "dir", "x.zip") }),
      (err: unknown) => (err as { code?: string }).code === "DIAGNOSTICS_OUT_INVALID",
    );
  }));

  test("a record that does not fit is skipped and smaller ones after it still go in; same-day archives newest first", () => withHome(async (home) => {
    const c = join(home, "computer");
    await put(join(c, "run", "service.log"), `2026-11-24 08:00:00Z [INFO] ${"q".repeat(1500)}\n`.repeat(60), NOW);
    await put(join(c, "run", "service.2026-11-23.log"), "2026-11-23 20:00:00Z [INFO] bare\n", new Date("2026-11-23T21:00:00Z"));
    await put(join(c, "run", "service.2026-11-23.1.log"), "2026-11-23 22:00:00Z [INFO] dot one\n", new Date("2026-11-23T23:00:00Z"));
    const result = await exportDiagnostics(home, {
      window: WINDOW, now: NOW, statusSnapshot, caps: { maxUncompressedBytes: 50_000, reservedBytes: 0 },
    });
    assert.deepEqual(result.manifest.skipped, [{ path: "run/service.log", reason: "size_cap" }]);
    assert.deepEqual(result.manifest.files.map((f) => f.path), ["run/service.2026-11-23.1.log", "run/service.2026-11-23.log"]);
  }));

  test("works on a home with no Computer directory at all", () => withHome(async (home) => {
    const result = await exportDiagnostics(home, { window: WINDOW, now: NOW, statusSnapshot });
    assert.deepEqual([...readZip(await readFile(result.path)).keys()], ["manifest.json", "status.json"]);
  }));
});
