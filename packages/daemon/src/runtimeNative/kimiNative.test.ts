import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, lutimesSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildZip } from "../testing/zipFixture";
import {
  ensureKimiNativeInstalled,
  isKimiNativeReady,
  isKimiNativeSupportedTarget,
  KIMI_NATIVE_INSTALL_EVENT,
  KIMI_NATIVE_INSTALL_RETRY_AFTER_MS,
  KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES,
  KIMI_NATIVE_STALE_PART_MS,
  reportKimiNativeStartFailure,
  resetKimiNativeForTests,
  resolveKimiNative,
  verifyKimiNativeAtStartup,
  type KimiNativeEventAttrs,
} from "./kimiNative";
import { KIMI_NATIVE_PINS, type KimiNativePin } from "./kimiNativePins";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const VERSION = "9.9.9-test";
const BINARY = Buffer.concat([Buffer.from("#!/bin/sh\necho fake kimi\n"), randomBytes(64 * 1024)]);
const ZIP = buildZip([{ name: "kimi", data: BINARY }]);

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let handler: Handler;
let requests: number;
let baseUrl: string;
let raftHome: string;
let events: Array<{ name: string; attrs: KimiNativeEventAttrs; status: string }>;
let clock: number;

function pin(overrides: Partial<KimiNativePin> = {}): KimiNativePin {
  return {
    version: VERSION,
    target: "linux-x64",
    urls: [`${baseUrl}/kimi-code-linux-x64.zip`],
    zipSha256: sha256(ZIP),
    zipSize: ZIP.length,
    binaryName: "kimi",
    binarySha256: sha256(BINARY),
    binarySize: BINARY.length,
    ...overrides,
  };
}

function configure(p: KimiNativePin = pin(), extra: Parameters<typeof resetKimiNativeForTests>[0] = {}): void {
  resetKimiNativeForTests({
    raftHome,
    pins: { "linux-x64": p },
    platform: "linux",
    arch: "x64",
    now: () => clock,
    recordEvent: (name, attrs, status) => events.push({ name, attrs, status }),
    ...extra,
  });
}

const serveZip = (body: Buffer = ZIP, headers: Record<string, string> = {}): Handler => (_req, res) => {
  res.writeHead(200, { "content-type": "application/zip", "cf-ray": "8c0ffee1234-SJC", ...headers });
  res.end(body);
};

const runtimesDir = () => path.join(raftHome, "computer", "runtimes", "kimi");
const binaryPath = () => path.join(runtimesDir(), VERSION, "kimi");
const installEvents = () => events.filter((e) => e.name === KIMI_NATIVE_INSTALL_EVENT);
const lastEvent = () => installEvents().at(-1)!.attrs;

function leftovers(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(runtimesDir(), full));
    }
  };
  walk(runtimesDir());
  return out;
}

beforeEach(async () => {
  raftHome = mkdtempSync(path.join(tmpdir(), "kimi-native-"));
  events = [];
  clock = 1_000_000;
  requests = 0;
  handler = serveZip();
  server = createServer((req, res) => {
    requests += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  configure();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(raftHome, { recursive: true, force: true });
  resetKimiNativeForTests();
});

describe("ensureKimiNativeInstalled", () => {
  it("places the verified binary 0755, removes other version dirs (never through a symlink) and records the attempt", async () => {
    mkdirSync(path.join(runtimesDir(), "1.0.0"), { recursive: true });
    writeFileSync(path.join(runtimesDir(), "1.0.0", "kimi"), "old");
    const outside = mkdtempSync(path.join(tmpdir(), "kimi-native-outside-"));
    writeFileSync(path.join(outside, "keep"), "keep");
    symlinkSync(outside, path.join(runtimesDir(), "linked"));

    const result = await ensureKimiNativeInstalled({ trigger: "oar_launch" });

    expect(result).toEqual({ kind: "available", command: binaryPath(), version: VERSION });
    expect(isKimiNativeReady()).toBe(true);
    expect(statSync(binaryPath()).mode & 0o777).toBe(0o755);
    expect(sha256(await readAll(binaryPath()))).toBe(sha256(BINARY));
    expect(existsSync(path.join(runtimesDir(), "1.0.0"))).toBe(false);
    expect(existsSync(path.join(outside, "keep"))).toBe(true);
    expect(leftovers().filter((f) => f.endsWith(".part"))).toEqual([]);
    expect(lastEvent()).toMatchObject({
      runtime: "kimi",
      install_source: "native_pinned",
      trigger: "oar_launch",
      outcome: "installed",
      version: VERSION,
      http_status: 200,
      response: "received",
      cf_ray: "8c0ffee1234-SJC",
      bytes: ZIP.length,
    });
    rmSync(outside, { recursive: true, force: true });
  });

  it("checks the zip before unpacking: a wrong zip hash places and unpacks nothing", async () => {
    configure(pin({ zipSha256: "0".repeat(64) }));
    const result = await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(result).toEqual({ kind: "unavailable", cause: "not_installed" });
    expect(leftovers()).toEqual([]);
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "verify_zip", reason: "hash_mismatch", bytes: ZIP.length });
  });

  it("refuses a binary whose hash is not the pinned one and places nothing", async () => {
    configure(pin({ binarySha256: "0".repeat(64) }));
    await ensureKimiNativeInstalled({ trigger: "install_button" });
    expect(leftovers()).toEqual([]);
    expect(isKimiNativeReady()).toBe(false);
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "verify_binary", reason: "hash_mismatch", trigger: "install_button" });
  });

  it("records the HTTP status and cf-ray of a failed download", async () => {
    handler = (_req, res) => {
      res.writeHead(500, { "cf-ray": "abc123-LHR" });
      res.end("boom");
    };
    await ensureKimiNativeInstalled({ trigger: "server_push" });
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "download", reason: "http_status", http_status: 500, response: "received", cf_ray: "abc123-LHR" });
    expect(installEvents().at(-1)!.status).toBe("error");
  });

  it("falls back to the next candidate when the first one fails (Hands down, GitHub up)", async () => {
    handler = (req, res) => {
      if (req.url === "/hands/linux-x64") {
        res.writeHead(502);
        res.end("bad gateway");
        return;
      }
      serveZip()(req, res);
    };
    configure(pin({ urls: [`${baseUrl}/hands/linux-x64`, `${baseUrl}/kimi-code-linux-x64.zip`] }));
    const result = await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(result).toEqual({ kind: "available", command: binaryPath(), version: VERSION });
    expect(requests).toBe(2);
  });

  it("pins Hands first and the GitHub release second for every target", () => {
    for (const p of Object.values(KIMI_NATIVE_PINS)) {
      expect(p!.urls).toEqual([
        `https://hands.build/dl/raft-kimi-code-native/releases/77e1009d-4e09-4340-804b-79957fa3e469/${p!.target}`,
        `https://github.com/botiverse/kimi-code-sdk/releases/download/native%2Fv${p!.version}/kimi-code-${p!.target}.zip`,
      ]);
    }
  });

  it("says when no response came", async () => {
    configure(pin({ urls: ["http://127.0.0.1:1/kimi.zip"] }));
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "download", response: "none", bytes: 0 });
    expect(lastEvent().http_status).toBeUndefined();
  });

  it("stops reading past the pinned zip size", async () => {
    handler = serveZip(Buffer.concat([ZIP, Buffer.alloc(1024)]));
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "download", reason: "too_large" });
    expect(leftovers()).toEqual([]);
  });

  it("aborts a download that goes idle", async () => {
    configure(pin(), { downloadIdleTimeoutMs: 200 });
    handler = (_req, res) => {
      res.writeHead(200, { "content-length": String(ZIP.length) });
      res.write(ZIP.subarray(0, 100));
    };
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "download", reason: "idle", bytes: 100 });
    expect(leftovers()).toEqual([]);
  });

  it("is fire-and-forget safe: returns at once and is single-flight while the download hangs", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    handler = (_req, res) => {
      void released.then(() => serveZip()(_req, res));
    };
    const before = performance.now();
    const first = ensureKimiNativeInstalled({ trigger: "oar_launch" });
    const second = ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(performance.now() - before).toBeLessThan(50);
    expect(second).toBe(first);
    const raced = await Promise.race([first.then(() => "settled"), new Promise((resolve) => setTimeout(() => resolve("still downloading"), 100))]);
    expect(raced).toBe("still downloading");
    release();
    await expect(first).resolves.toMatchObject({ kind: "available" });
    expect(requests).toBe(1);
  });

  it("backs off an hour after a failure and stops after the consecutive-failure limit", async () => {
    handler = (_req, res) => {
      res.writeHead(503);
      res.end();
    };
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(requests).toBe(1);
    await expect(ensureKimiNativeInstalled({ trigger: "install_button" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
    expect(requests).toBe(1);
    for (let i = 1; i < KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES; i += 1) {
      clock += KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
      await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    }
    expect(requests).toBe(KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES);
    clock += 10 * KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
    handler = serveZip();
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
    expect(requests).toBe(KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES);
  });

  it("replaces a file that fails verification and that this process did not place, for any trigger", async () => {
    // A bad file left from before this daemon started.
    mkdirSync(path.dirname(binaryPath()), { recursive: true });
    writeFileSync(binaryPath(), randomBytes(BINARY.length));
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "hash_mismatch" });
    await expect(ensureKimiNativeInstalled({ trigger: "install_button" })).resolves.toMatchObject({ kind: "available" });
    expect(sha256(await readAll(binaryPath()))).toBe(sha256(BINARY));
    expect(lastEvent()).toMatchObject({ outcome: "installed", previous: "hash_mismatch" });
    expect(requests).toBe(1);
  });

  it("counts a placed file that goes missing before use as a failed install: no download again within the hour", async () => {
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toMatchObject({ kind: "available" });
    expect(requests).toBe(1);
    rmSync(binaryPath());
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
    await expect(ensureKimiNativeInstalled({ trigger: "install_button" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
    expect(requests).toBe(1);
    expect(installEvents().filter((e) => e.attrs.reason === "lost_after_install")).toHaveLength(1);
    expect(installEvents().find((e) => e.attrs.reason === "lost_after_install")!.attrs).toMatchObject({
      outcome: "failed",
      step: "verify_installed",
      previous: "not_installed",
      consecutive_failures: 1,
    });
  });

  it("treats a placed file that changes as lost too, and stops after the limit of losses in a row", async () => {
    for (let i = 0; i < KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES; i += 1) {
      await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toMatchObject({ kind: "available" });
      writeFileSync(binaryPath(), randomBytes(BINARY.length));
      await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
      clock += KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
    }
    expect(requests).toBe(KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES);
    clock += 10 * KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "install_backoff" });
    expect(requests).toBe(KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES);
  });

  it("ends the run of failures once a placed file verifies intact", async () => {
    for (let i = 0; i < KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES - 1; i += 1) {
      await ensureKimiNativeInstalled({ trigger: "oar_launch" });
      rmSync(binaryPath());
      await ensureKimiNativeInstalled({ trigger: "oar_launch" });
      clock += KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
    }
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    // A start resolves it: the file survived to be used.
    await expect(resolveKimiNative()).resolves.toMatchObject({ kind: "available" });
    rmSync(binaryPath());
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    clock += KIMI_NATIVE_INSTALL_RETRY_AFTER_MS;
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toMatchObject({ kind: "available" });
    expect(requests).toBe(KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES + 1);
  });

  it("downloads nothing for an unsupported target", async () => {
    configure(pin(), { platform: "win32", arch: "arm64" });
    expect(isKimiNativeSupportedTarget()).toBe(false);
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "unsupported_target" });
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "unsupported_target" });
    expect(requests).toBe(0);
  });
});

describe("stale temp files", () => {
  const old = () => new Date(Date.now() - KIMI_NATIVE_STALE_PART_MS - 60_000);
  function stale(file: string, data: Buffer | string = "x"): string {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    utimesSync(file, old(), old());
    return file;
  }

  it("removes old *.part files at daemon start, never a fresh one, a directory, or through a link", async () => {
    const root = runtimesDir();
    const staleZip = stale(path.join(root, ".kimi-9.9.9-test-123-abc.zip.part"));
    const staleBinary = stale(path.join(root, VERSION, ".kimi-123-abc.part"));
    const staleOtherVersion = stale(path.join(root, "1.0.0", ".kimi-1-a.part"));
    const fresh = path.join(root, ".kimi-9.9.9-test-456-def.zip.part");
    writeFileSync(fresh, "in flight");
    const dirPart = path.join(root, VERSION, ".dir.part");
    mkdirSync(dirPart);
    utimesSync(dirPart, old(), old());
    const unrelated = stale(path.join(root, VERSION, "notes.txt"));
    // A linked "version dir": its contents are never looked at.
    const outside = mkdtempSync(path.join(tmpdir(), "kimi-outside-"));
    const outsidePart = stale(path.join(outside, ".kimi-7-x.part"));
    symlinkSync(outside, path.join(root, "linked"));
    // A stale link named like a part: the link goes, its target stays.
    const target = stale(path.join(outside, "target"));
    const linkPart = path.join(root, ".kimi-9.9.9-test-789-0.zip.part");
    symlinkSync(target, linkPart);
    lutimesSync(linkPart, old(), old());

    await verifyKimiNativeAtStartup();

    for (const gone of [staleZip, staleBinary, staleOtherVersion, linkPart]) expect(existsSync(gone)).toBe(false);
    for (const kept of [fresh, dirPart, unrelated, outsidePart, target]) expect(existsSync(kept)).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("keeps a young part in a version dir", async () => {
    const fresh = path.join(runtimesDir(), VERSION, `.kimi-${process.pid + 1}-0123456789ab.part`);
    mkdirSync(path.dirname(fresh), { recursive: true });
    writeFileSync(fresh, "x");
    await verifyKimiNativeAtStartup();
    expect(existsSync(fresh)).toBe(true);
  });

  it("removes them before an install and records how many", async () => {
    stale(path.join(runtimesDir(), ".kimi-9.9.9-test-1-a.zip.part"), randomBytes(1024));
    stale(path.join(runtimesDir(), VERSION, ".kimi-1-a.part"));
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toMatchObject({ kind: "available" });
    expect(lastEvent()).toMatchObject({ outcome: "installed", stale_parts_removed: 2 });
    expect(leftovers()).toEqual([path.join(VERSION, "kimi")]);
  });
});

describe("resolveKimiNative", () => {
  it("re-hashes against the pinned sha256 on every call", async () => {
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "not_installed" });
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "available", command: binaryPath(), version: VERSION });
    expect(isKimiNativeReady()).toBe(true);

    // Same size, different bytes: only a hash notices.
    const tampered = Buffer.from(BINARY);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(binaryPath(), tampered);
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "hash_mismatch" });
    expect(isKimiNativeReady()).toBe(false);
    expect(lastEvent()).toMatchObject({ outcome: "verify_failed", step: "verify_installed", reason: "hash_mismatch" });
  });

  it("refuses a symlink at the path, even to the right bytes", async () => {
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    const real = path.join(raftHome, "real-kimi");
    writeFileSync(real, BINARY);
    rmSync(binaryPath());
    symlinkSync(real, binaryPath());
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "not_regular_file" });
    expect(isKimiNativeReady()).toBe(false);
  });

  it("answers not_installed when the file is gone", async () => {
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    rmSync(binaryPath());
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "not_installed" });
    expect(isKimiNativeReady()).toBe(false);
  });

  it("sets readiness at daemon start only from a file that verifies", async () => {
    await verifyKimiNativeAtStartup();
    expect(isKimiNativeReady()).toBe(false);
    expect(installEvents()).toEqual([]);
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    configure();
    expect(isKimiNativeReady()).toBe(false);
    await verifyKimiNativeAtStartup();
    expect(isKimiNativeReady()).toBe(true);
  });
});

describe("reportKimiNativeStartFailure", () => {
  it("marks not ready, records the cause and downloads nothing until a different file appears", async () => {
    await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    reportKimiNativeStartFailure("spawn_eperm\nblocked");
    expect(isKimiNativeReady()).toBe(false);
    expect(lastEvent()).toMatchObject({ outcome: "start_failed", step: "start", reason: "spawn_eperm blocked", version: VERSION });

    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "start_failed" });
    await expect(ensureKimiNativeInstalled({ trigger: "install_button" })).resolves.toEqual({ kind: "unavailable", cause: "start_failed" });
    // Quarantined/deleted by AV: still start_failed, no re-download loop.
    rmSync(binaryPath());
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toEqual({ kind: "unavailable", cause: "start_failed" });
    expect(requests).toBe(1);

    // A different file at the path (another runner reinstalled it) clears it.
    // Same bytes, so give it a distinct mtime: the identity is dev/ino/size/mtime,
    // and a file rewritten right after the delete can reuse the inode within the
    // same mtime tick (staging run 47090920300), which reads as the same file.
    writeFileSync(binaryPath(), BINARY);
    const later = new Date(Date.now() + 60_000);
    utimesSync(binaryPath(), later, later);
    await expect(resolveKimiNative()).resolves.toMatchObject({ kind: "available" });
  });

  it("notifies onReadyChange strictly on readiness transitions and isolates callback errors", async () => {
    const transitions: boolean[] = [];
    configure();
    const { configureKimiNative } = await import("./kimiNative");
    configureKimiNative({
      onReadyChange: (ready) => {
        transitions.push(ready);
        if (transitions.length === 1) throw new Error("sink boom");
      },
    });

    // Already false -> false: no notification.
    await expect(resolveKimiNative()).resolves.toEqual({ kind: "unavailable", cause: "not_installed" });
    expect(transitions).toEqual([]);

    // Install flips false -> true (callback error must not break install).
    await expect(ensureKimiNativeInstalled({ trigger: "oar_launch" })).resolves.toMatchObject({ kind: "available" });
    expect(transitions).toEqual([true]);

    // Already true -> true: no duplicate notification.
    await expect(resolveKimiNative()).resolves.toMatchObject({ kind: "available" });
    expect(transitions).toEqual([true]);

    // Start failure flips true -> false once; repeat failure stays false with no extra event.
    reportKimiNativeStartFailure("EACCES");
    reportKimiNativeStartFailure("EACCES");
    expect(transitions).toEqual([true, false]);
  });
});

// Real asset, local only: the pinned linux-x64 zip beside this worktree (never committed).
const realZip = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)), "kimi-native", "linux-x64.zip");
describe.skipIf(!existsSync(realZip))("real pinned linux-x64 zip", () => {
  it("installs through the strict reader and verifies", async () => {
    const real = KIMI_NATIVE_PINS["linux-x64"]!;
    handler = (_req, res) => {
      res.writeHead(200, { "content-length": String(real.zipSize) });
      createReadStream(realZip).pipe(res);
    };
    configure({ ...real, urls: [`${baseUrl}/kimi-code-linux-x64.zip`] });
    const result = await ensureKimiNativeInstalled({ trigger: "oar_launch" });
    expect(result).toEqual({ kind: "available", command: path.join(runtimesDir(), real.version, "kimi"), version: real.version });
    await expect(resolveKimiNative()).resolves.toMatchObject({ kind: "available" });
  }, 120_000);
});

async function readAll(file: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
