import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger";
import { buildTarGz, type TarFixtureEntry } from "../testing/tarFixture";
import {
  CURSOR_SDK_INSTALL_EVENT,
  CURSOR_SDK_INSTALL_RETRY_AFTER_MS,
  CURSOR_SDK_MANIFEST,
  CURSOR_SDK_MARKER,
  CURSOR_SDK_MAX_CONSECUTIVE_INSTALL_FAILURES,
  CURSOR_SDK_OLD_VERSION_UNUSED_MS,
  CURSOR_SDK_STALE_MS,
  CURSOR_SDK_STALE_STAGING_MS,
  CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT,
  cursorSdkRequiredFreeBytes,
  reportCursorSdkStartSucceeded,
  cursorSdkHostRefusal,
  configureCursorSdk,
  cursorSdkSettled,
  cursorSdkStatus,
  cursorSdkSupportedTarget,
  ensureCursorSdkInstalled,
  isCursorSdkReady,
  readCursorSdkDiskStatus,
  reportCursorSdkStartFailure,
  resetCursorSdkForTests,
  verifyCursorSdk,
  verifyCursorSdkAtStartup,
  type CursorSdkConfig,
} from "./cursorSdk";
import { manifestSha256 } from "./cursorSdkManifest";
import { cursorSdkDaemonHooks } from "./cursorSdkWiring";
import type { CursorSdkInstallDeps } from "../agentHost/oarAgentHost";
import { cursorOarLaunch } from "../agentHost/oarCursorLaunch";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import { CURSOR_SDK_INSTALLING_AGENT_TEXT } from "./cursorSdkText";
import { CURSOR_SDK_ENTRY, CURSOR_SDK_PINS, CURSOR_SDK_REGISTRIES, CURSOR_SDK_VERSION, cursorSdkTargetFor, type CursorSdkPackagePin, type CursorSdkPin } from "./cursorSdkPins";
import { parseIntegrity } from "./download";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const VERSION = "9.9.9-test";
const SDK_SESSION = "agent-0b9e8f2a-5c1d-4e7f-9a3b-2d6c8e4f1a07";

interface FixtureFile {
  path: string;
  data: string;
  executable?: boolean;
}

interface FixturePackage {
  pin: CursorSdkPackagePin;
  tgz: Buffer;
}

function fixturePackage(name: string, files: FixtureFile[], extra: TarFixtureEntry[] = []): FixturePackage {
  const tgz = buildTarGz([
    ...files.map((file) => ({ name: `package/${file.path}`, data: file.data, mode: file.executable ? 0o755 : 0o644 })),
    ...extra,
  ]);
  const manifest = files.map((file) => ({ path: file.path, size: Buffer.byteLength(file.data), sha256: sha256(file.data), executable: file.executable === true }));
  return {
    tgz,
    pin: {
      name,
      version: VERSION,
      tarballPath: `/${name}/-/${name.split("/").at(-1)}-${VERSION}.tgz`,
      integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}`,
      size: tgz.length,
      tarBytes: zlib.gunzipSync(tgz).length,
      entries: files.length + extra.length,
      files: files.length,
      manifestSha256: manifestSha256(manifest),
      executables: files.filter((file) => file.executable).map((file) => file.path),
    },
  };
}

const SDK = fixturePackage("@cursor/sdk", [
  { path: "package.json", data: JSON.stringify({ name: "@cursor/sdk", type: "module" }) },
  { path: "dist/esm/index.js", data: "export const Cursor = {};\n" },
]);
const COMPANION = fixturePackage("@cursor/sdk-linux-x64", [
  { path: "package.json", data: JSON.stringify({ name: "@cursor/sdk-linux-x64" }) },
  { path: "bin/rg", data: "#!/bin/sh\necho rg\n", executable: true },
]);
const ZOD = fixturePackage("zod", [{ path: "index.js", data: "export const z = 1;\n" }]);
const PACKAGES = [SDK, COMPANION, ZOD];

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
/** Per registry ("r1", "r2"): the body for a path, or a status code. */
let serve: (registry: string, tarballPath: string) => Buffer | number;
let onRequest: (registry: string, tarballPath: string) => Promise<void> | void;
let requests: string[];
let baseUrl: string;
let raftHome: string;
let events: Array<{ name: string; attrs: Record<string, unknown>; status: string }>;
let clock: number;

function pin(packages: FixturePackage[] = PACKAGES): CursorSdkPin {
  return { version: VERSION, target: "linux-x64", packages: packages.map((p) => p.pin) };
}

function configure(extra: CursorSdkConfig = {}, packages: FixturePackage[] = PACKAGES): void {
  resetCursorSdkForTests({
    raftHome,
    pins: { "linux-x64": pin(packages) },
    registries: [`${baseUrl}/r1`, `${baseUrl}/r2`],
    platform: "linux",
    arch: "x64",
    nodeVersion: "22.13.0",
    now: () => clock,
    freeBytes: async () => 2 ** 40,
    recordEvent: (name, attrs, status) => events.push({ name, attrs, status }),
    ...extra,
  });
}

const handler: Handler = (req, res) => {
  const [, registry = "", ...rest] = (req.url ?? "").split("/");
  const tarballPath = `/${rest.join("/")}`;
  requests.push(`${registry}${tarballPath}`);
  void Promise.resolve(onRequest(registry, tarballPath)).then(() => {
    const body = serve(registry, tarballPath);
    if (typeof body === "number") {
      res.writeHead(body);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream", "cf-ray": "8c0ffee1234-SJC" });
    res.end(body);
  });
};

function servePackages(packages: FixturePackage[] = PACKAGES) {
  return (_registry: string, tarballPath: string): Buffer | number => packages.find((p) => p.pin.tarballPath === tarballPath)?.tgz ?? 404;
}

const runtimesDir = () => path.join(raftHome, "computer", "runtimes", "cursor");
const versionDir = () => path.join(runtimesDir(), VERSION);
const installEvents = () => events.filter((e) => e.name === CURSOR_SDK_INSTALL_EVENT);
const lastEvent = () => installEvents().at(-1)!.attrs;

beforeEach(async () => {
  raftHome = mkdtempSync(path.join(tmpdir(), "cursor-sdk-"));
  events = [];
  clock = Date.now();
  requests = [];
  serve = servePackages();
  onRequest = () => {};
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  configure();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(raftHome, { recursive: true, force: true });
  resetCursorSdkForTests();
});

describe("ensureCursorSdkInstalled", () => {
  it("lays out a flat node_modules from the verified tarballs, 0755 only for executables, manifest and marker beside it", async () => {
    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result).toEqual({ kind: "available", version: VERSION, dir: versionDir(), entry: path.join(versionDir(), ...CURSOR_SDK_ENTRY.split("/")) });
    expect(isCursorSdkReady()).toBe(true);
    expect(readFileSync(path.join(versionDir(), "node_modules/@cursor/sdk/dist/esm/index.js"), "utf8")).toBe("export const Cursor = {};\n");
    expect(statSync(path.join(versionDir(), "node_modules/@cursor/sdk-linux-x64/bin/rg")).mode & 0o777).toBe(0o755);
    expect(statSync(path.join(versionDir(), "node_modules/@cursor/sdk/package.json")).mode & 0o777).toBe(0o644);
    expect(existsSync(path.join(versionDir(), "node_modules/zod/index.js"))).toBe(true);
    expect(existsSync(path.join(versionDir(), CURSOR_SDK_MANIFEST))).toBe(true);
    expect(existsSync(path.join(versionDir(), CURSOR_SDK_MARKER))).toBe(true);
    // Nothing left beside the version dir: no staging, no .part.
    expect(readdirSync(runtimesDir())).toEqual([VERSION]);
    expect(requests).toEqual(PACKAGES.map((p) => `r1${p.pin.tarballPath}`));
    expect(lastEvent()).toMatchObject({ runtime: "cursor", install_source: "npm_pinned", trigger: "oar_launch", outcome: "installed", version: VERSION, http_status: 200, cf_ray: "8c0ffee1234-SJC" });
  });

  it("falls back to the second registry when the first serves bytes that do not match the pinned integrity", async () => {
    serve = (registry, tarballPath) => {
      const body = servePackages()(registry, tarballPath);
      if (registry === "r1" && tarballPath === COMPANION.pin.tarballPath && Buffer.isBuffer(body)) {
        const tampered = Buffer.from(body);
        tampered[tampered.length - 5] ^= 0xff;
        return tampered;
      }
      return body;
    };

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result.kind).toBe("available");
    expect(requests).toContain(`r2${COMPANION.pin.tarballPath}`);
    expect(lastEvent()).toMatchObject({ outcome: "installed", failed_candidates: expect.stringContaining("hash_mismatch") });
  });

  it("places nothing when no registry has the pinned bytes, and says why", async () => {
    serve = (registry, tarballPath) => (tarballPath === ZOD.pin.tarballPath ? Buffer.from("not the tarball") : servePackages()(registry, tarballPath));

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result).toMatchObject({ kind: "unavailable", cause: "install_failed", failure: { step: "verify_download", reason: "size_mismatch", retries: true } });
    expect(isCursorSdkReady()).toBe(false);
    expect(readdirSync(runtimesDir()).filter((name) => name !== ".install-status.json")).toEqual([]);
    expect(lastEvent()).toMatchObject({ outcome: "failed", step: "verify_download", package: "zod" });
    expect(await readCursorSdkDiskStatus(raftHome)).toEqual({ installing: false, failure: { step: "verify_download", reason: "size_mismatch" } });
    // A daemon restart ends the backoff: the failure is no longer shown.
    await verifyCursorSdkAtStartup();
    expect((await readCursorSdkDiskStatus(raftHome)).failure).toBeNull();
  });

  it.each([
    ["a traversal entry", { name: "package/../evil.js", data: "evil" }, "entry_path"],
    ["a symlink entry", { name: "package/link", type: "2", linkName: "/etc/passwd" }, "link"],
  ])("refuses %s even inside a tarball whose integrity is pinned", async (_label, entry, code) => {
    const bad = fixturePackage("zod", [{ path: "index.js", data: "x" }], [entry]);
    configure({}, [SDK, COMPANION, bad]);
    serve = servePackages([SDK, COMPANION, bad]);

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result).toMatchObject({ kind: "unavailable", cause: "install_failed", failure: { step: "unpack", reason: code } });
    expect(existsSync(path.join(runtimesDir(), "evil.js"))).toBe(false);
    expect(existsSync(versionDir())).toBe(false);
    expect(readdirSync(runtimesDir()).filter((name) => name !== ".install-status.json")).toEqual([]);
  });

  it("refuses a tarball whose files do not hash to the pinned manifest digest", async () => {
    configure({}, [SDK, COMPANION, { ...ZOD, pin: { ...ZOD.pin, manifestSha256: sha256("other") } }]);

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result).toMatchObject({ cause: "install_failed", failure: { step: "verify_files", reason: "manifest_mismatch" } });
    expect(existsSync(versionDir())).toBe(false);
  });

  it("takes the tree another daemon renamed into place first and verifies it", async () => {
    // A complete tree from "another daemon": installed in a second Raft home and copied in mid-install.
    const otherHome = mkdtempSync(path.join(tmpdir(), "cursor-sdk-other-"));
    configure({ raftHome: otherHome });
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    configure();
    onRequest = (_registry, tarballPath) => {
      if (tarballPath === ZOD.pin.tarballPath && !existsSync(versionDir())) {
        cpSync(path.join(otherHome, "computer", "runtimes", "cursor", VERSION), versionDir(), { recursive: true });
      }
    };

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result.kind).toBe("available");
    expect(installEvents().map((e) => e.attrs.outcome)).toContain("installed_elsewhere");
    expect(readdirSync(runtimesDir())).toEqual([VERSION]);
    rmSync(otherHome, { recursive: true, force: true });
  });

  it("shares one install between callers and downloads nothing once verified", async () => {
    const [a, b] = await Promise.all([ensureCursorSdkInstalled({ trigger: "oar_launch" }), ensureCursorSdkInstalled({ trigger: "oar_launch" })]);
    expect(a).toEqual(b);
    expect(requests).toHaveLength(PACKAGES.length);
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(requests).toHaveLength(PACKAGES.length);
  });

  it("backs off for an hour after a failure, and stops after the failure limit until the daemon restarts", async () => {
    serve = () => 503;
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    const afterFirst = requests.length;
    expect(cursorSdkStatus()).toMatchObject({ cause: "install_failed", failure: { step: "download", reason: "http_status", retries: true, retryAt: clock + CURSOR_SDK_INSTALL_RETRY_AFTER_MS } });

    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(requests.length).toBe(afterFirst);

    for (let i = 1; i < CURSOR_SDK_MAX_CONSECUTIVE_INSTALL_FAILURES; i += 1) {
      clock += CURSOR_SDK_INSTALL_RETRY_AFTER_MS + 1;
      await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    }
    const atLimit = requests.length;
    expect(cursorSdkStatus()).toMatchObject({ cause: "install_failed", failure: { retries: false } });
    clock += 10 * CURSOR_SDK_INSTALL_RETRY_AFTER_MS;
    serve = servePackages();
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(requests.length).toBe(atLimit);
  });

  it("needs free space for three times the tarballs before fetching anything", async () => {
    configure({ freeBytes: async () => 10 });
    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(result).toMatchObject({ cause: "install_failed", failure: { step: "space", reason: "no_space" } });
    expect(requests).toEqual([]);
  });

  it("removes stale staging dirs and temp files before installing, and leaves a fresh one alone", async () => {
    mkdirSync(runtimesDir(), { recursive: true });
    const stale = path.join(runtimesDir(), `.${VERSION}-111-aaaaaaaaaaaa.staging`);
    const fresh = path.join(runtimesDir(), `.${VERSION}-222-bbbbbbbbbbbb.staging`);
    // Another daemon's install that is still running but between heartbeats: older than a part file may be, younger than the staging bound.
    const quiet = path.join(runtimesDir(), `.${VERSION}-333-cccccccccccc.staging`);
    const part = path.join(runtimesDir(), ".cursor-sdk-111-aaaaaaaaaaaa-0.tgz.part");
    const statusTemp = path.join(runtimesDir(), ".install-status.json.111-aaaaaaaaaaaa.tmp");
    mkdirSync(path.join(stale, "node_modules"), { recursive: true });
    mkdirSync(fresh);
    mkdirSync(quiet);
    writeFileSync(part, "partial");
    writeFileSync(statusTemp, "{}");
    const old = new Date(clock - CURSOR_SDK_STALE_STAGING_MS - 60_000);
    const partOld = new Date(clock - CURSOR_SDK_STALE_MS - 60_000);
    utimesSync(stale, old, old);
    utimesSync(quiet, partOld, partOld);
    utimesSync(part, partOld, partOld);
    utimesSync(statusTemp, partOld, partOld);

    await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(part)).toBe(false);
    expect(existsSync(statusTemp)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(quiet), "a staging dir is kept until CURSOR_SDK_STALE_STAGING_MS").toBe(true);
    expect(lastEvent()).toMatchObject({ outcome: "installed", stale_parts_removed: 3 });
    expect((await readCursorSdkDiskStatus(raftHome)).installing).toBe(true);
  });
});

describe("platform gate", () => {
  it.each([["darwin", "arm64"], ["darwin", "x64"], ["win32", "x64"], ["win32", "arm64"]] as const)(
    "refuses on %s-%s before any file or network access",
    async (platform, arch) => {
      configure({ platform, arch });
      expect(cursorSdkSupportedTarget()).toBe(false);

      const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

      expect(result).toEqual({ kind: "unavailable", cause: "unsupported_platform" });
      expect(requests).toEqual([]);
      expect(existsSync(runtimesDir())).toBe(false);
      expect(lastEvent()).toMatchObject({ outcome: "unsupported", reason: "unsupported_platform" });

      // A daemon start on such a Computer says why, once, and touches nothing.
      events = [];
      const info = vi.spyOn(logger, "info");
      await verifyCursorSdkAtStartup();
      expect(info.mock.calls.map((call) => String(call[0]))).toContain("[Cursor SDK] not installed on this Computer: Cursor runs through the Cursor CLI on macOS and Windows; nothing to set up.");
      info.mockRestore();
      expect(installEvents().map((e) => e.attrs)).toEqual([expect.objectContaining({ trigger: "startup", outcome: "unsupported", reason: "unsupported_platform" })]);
      expect(cursorSdkHostRefusal()).toBe("unsupported_platform");
      expect(existsSync(runtimesDir())).toBe(false);
    },
  );

  it("refuses an unpinned Linux arch and a Node older than the SDK's floor", async () => {
    configure({ arch: "ia32" });
    expect(await ensureCursorSdkInstalled({ trigger: "oar_launch" })).toEqual({ kind: "unavailable", cause: "unsupported_target" });
    configure({ nodeVersion: "22.12.0" });
    expect(await ensureCursorSdkInstalled({ trigger: "oar_launch" })).toEqual({ kind: "unavailable", cause: "node_too_old" });
    expect(requests).toEqual([]);
    configure();
    expect(cursorSdkSupportedTarget()).toBe(true);
  });
});

describe("on-disk verify", () => {
  async function installed(): Promise<void> {
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    // A fresh process: nothing cached.
    configure();
    events = [];
  }

  it("is ready after a restart only by hashing the tree", async () => {
    await installed();
    expect(isCursorSdkReady()).toBe(false);
    await verifyCursorSdkAtStartup();
    expect(isCursorSdkReady()).toBe(true);
    expect(installEvents()).toEqual([]);
  });

  it("finds a same-size change to a file (hash, not stat)", async () => {
    await installed();
    const file = path.join(versionDir(), "node_modules/@cursor/sdk/dist/esm/index.js");
    const original = readFileSync(file);
    const changed = Buffer.from(original);
    changed[0] ^= 0x20;
    writeFileSync(file, changed);

    expect(await verifyCursorSdk()).toEqual({ kind: "unavailable", cause: "verify_failed" });
    expect(isCursorSdkReady()).toBe(false);
    expect(lastEvent()).toMatchObject({ outcome: "verify_failed", reason: "hash_mismatch" });
  });

  it("does not trust a manifest rewritten to match a changed file", async () => {
    await installed();
    const file = path.join(versionDir(), "node_modules/zod/index.js");
    writeFileSync(file, "export const z = 2;\n");
    const manifestPath = path.join(versionDir(), CURSOR_SDK_MANIFEST);
    const doc = JSON.parse(readFileSync(manifestPath, "utf8"));
    doc.packages.zod[0][2] = sha256("export const z = 2;\n");
    writeFileSync(manifestPath, JSON.stringify(doc));

    expect(await verifyCursorSdk()).toEqual({ kind: "unavailable", cause: "verify_failed" });
    expect(lastEvent()).toMatchObject({ reason: "manifest_mismatch" });
  });

  it.each([
    ["an extra file", () => writeFileSync(path.join(versionDir(), "node_modules/@cursor/sdk/dist/esm/extra.js"), "x"), "unexpected_entry"],
    ["a symlink in place of a file", () => {
      const file = path.join(versionDir(), "node_modules/zod/index.js");
      rmSync(file);
      symlinkSync("/etc/hostname", file);
    }, "symlink"],
    ["a lost execute bit", () => chmodSync(path.join(versionDir(), "node_modules/@cursor/sdk-linux-x64/bin/rg"), 0o644), "mode_mismatch"],
    ["a missing marker", () => rmSync(path.join(versionDir(), CURSOR_SDK_MARKER)), "marker_missing"],
  ])("refuses %s", async (_label, tamper, reason) => {
    await installed();
    tamper();
    expect((await verifyCursorSdk()).kind).toBe("unavailable");
    expect(lastEvent()).toMatchObject({ outcome: "verify_failed", reason });
  });

  it("replaces a tree that failed verify on the next install", async () => {
    await installed();
    writeFileSync(path.join(versionDir(), "node_modules/zod/index.js"), "changed");
    await verifyCursorSdk();
    requests = [];

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result.kind).toBe("available");
    expect(readFileSync(path.join(versionDir(), "node_modules/zod/index.js"), "utf8")).toBe("export const z = 1;\n");
    expect(requests).toHaveLength(PACKAGES.length);
    expect(readdirSync(runtimesDir())).toEqual([VERSION]);
  });

  it("removes other version dirs no daemon used for a day at daemon start, never the pinned one nor one in use", async () => {
    await installed();
    mkdirSync(path.join(runtimesDir(), "1.0.0", "node_modules"), { recursive: true });
    const unused = new Date(clock - CURSOR_SDK_OLD_VERSION_UNUSED_MS - 60_000);
    utimesSync(path.join(runtimesDir(), "1.0.0"), unused, unused);
    // Another daemon sharing this Raft home still runs children from 1.2.0 (it touched it within the day).
    mkdirSync(path.join(runtimesDir(), "1.2.0", "node_modules"), { recursive: true });
    const recent = new Date(clock - 60 * 60_000);
    utimesSync(path.join(runtimesDir(), "1.2.0"), recent, recent);
    const pinnedOld = new Date(clock - 3 * CURSOR_SDK_OLD_VERSION_UNUSED_MS);
    utimesSync(versionDir(), pinnedOld, pinnedOld);
    const outside = mkdtempSync(path.join(tmpdir(), "cursor-sdk-outside-"));
    writeFileSync(path.join(outside, "keep"), "keep");
    symlinkSync(outside, path.join(runtimesDir(), "linked"));

    await verifyCursorSdkAtStartup();

    expect(existsSync(path.join(runtimesDir(), "1.0.0"))).toBe(false);
    expect(existsSync(path.join(runtimesDir(), "1.2.0"))).toBe(true);
    expect(existsSync(versionDir())).toBe(true);
    expect(existsSync(path.join(outside, "keep"))).toBe(true);
    expect(isCursorSdkReady()).toBe(true);
    // In use by this daemon now: its mtime says so to other daemons' cleanup.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(clock - statSync(versionDir()).mtimeMs).toBeLessThan(5_000);
    rmSync(outside, { recursive: true, force: true });
  });

  it("leaves other version dirs alone after an install (only a daemon start removes them)", async () => {
    mkdirSync(path.join(runtimesDir(), "1.0.0"), { recursive: true });
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(existsSync(path.join(runtimesDir(), "1.0.0"))).toBe(true);
  });
});

describe("reportCursorSdkStartFailure", () => {
  it("marks not ready and downloads nothing until the tree changes", async () => {
    let flips: boolean[] = [];
    configure({ onReadyChange: (ready) => flips.push(ready) });
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    flips = [];

    reportCursorSdkStartFailure("ERR_DLOPEN_FAILED");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(isCursorSdkReady()).toBe(false);
    expect(flips).toEqual([false]);
    expect(cursorSdkStatus()).toMatchObject({ cause: "start_failed", failure: { step: "start", reason: "ERR_DLOPEN_FAILED", retries: false } });
    expect(lastEvent()).toMatchObject({ outcome: "start_failed", reason: "ERR_DLOPEN_FAILED" });
    requests = [];
    expect(await ensureCursorSdkInstalled({ trigger: "oar_launch" })).toMatchObject({ cause: "start_failed" });
    expect(await verifyCursorSdk()).toMatchObject({ cause: "start_failed" });
    expect(requests).toEqual([]);

    // Another tree in place (a new marker file): the hold ends, and that tree is verified.
    const marker = path.join(versionDir(), CURSOR_SDK_MARKER);
    const content = readFileSync(marker);
    rmSync(marker);
    writeFileSync(marker, content);
    // Same bytes can reuse the inode within one mtime tick (identity is
    // dev/ino/size/mtime), so give the new marker a distinct mtime.
    const later = new Date(Date.now() + 60_000);
    utimesSync(marker, later, later);
    expect((await verifyCursorSdk()).kind).toBe("available");
    expect(isCursorSdkReady()).toBe(true);
  });
});

describe("cursorSdkPins", () => {
  it("pins exactly the Linux targets, the SDK, its companion and the pure-JS closure, each with an npm integrity and a manifest digest", () => {
    expect(Object.keys(CURSOR_SDK_PINS).sort()).toEqual(["linux-arm64", "linux-x64"]);
    expect(cursorSdkTargetFor("darwin", "arm64")).toBeNull();
    expect(cursorSdkTargetFor("win32", "x64")).toBeNull();
    expect(cursorSdkTargetFor("linux", "arm64")).toBe("linux-arm64");
    expect(CURSOR_SDK_REGISTRIES).toEqual(["https://registry.npmjs.org", "https://registry.npmmirror.com"]);
    for (const [target, targetPin] of Object.entries(CURSOR_SDK_PINS)) {
      expect(targetPin!.version).toBe(CURSOR_SDK_VERSION);
      expect(targetPin!.packages.map((p) => p.name).sort()).toEqual([
        "@cursor/sdk",
        `@cursor/sdk-${target}`,
        "@statsig/client-core",
        "@statsig/js-client",
        "zod",
      ]);
      for (const p of targetPin!.packages) {
        expect(parseIntegrity(p.integrity).algorithm).toBe("sha512");
        expect(p.tarballPath.startsWith(`/${p.name}/-/`)).toBe(true);
        expect(p.tarballPath.endsWith(`-${p.version}.tgz`)).toBe(true);
        expect(p.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(p.size).toBeGreaterThan(0);
        expect(p.tarBytes).toBeGreaterThan(p.size);
        expect(p.files).toBeGreaterThan(0);
        expect(p.entries).toBeGreaterThanOrEqual(p.files);
      }
      const sdk = targetPin!.packages.find((p) => p.name === "@cursor/sdk")!;
      expect(sdk.version).toBe("1.5.3");
      const companion = targetPin!.packages.find((p) => p.name === `@cursor/sdk-${target}`)!;
      expect([...companion.executables].sort()).toEqual(["bin/cursorsandbox", "bin/rg"]);
      expect(targetPin!.packages.filter((p) => p !== companion).every((p) => p.executables.length === 0)).toBe(true);
    }
    expect(CURSOR_SDK_ENTRY).toBe("node_modules/@cursor/sdk/dist/esm/index.js");
  });

  it("pins the SDK version npm and Electron builds ship (the daemon's dependency, OAR's pin)", () => {
    const daemon = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies?: Record<string, string> };
    expect(daemon.dependencies?.["@cursor/sdk"]).toBe(CURSOR_SDK_VERSION);
  });
});

describe("#116 review fixes", () => {
  it("B1: every run that ends not ready calls onInstallFailed (a failed install, then a backoff-only run); a successful one does not", async () => {
    const failed: unknown[] = [];
    configure({ onInstallFailed: (failure) => failed.push(failure) });
    serve = () => 503;
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(failed).toEqual([expect.objectContaining({ step: "download", reason: "http_status", retries: true })]);
    // Within the backoff nothing is installed, but the run still ends not ready:
    // an agent told to wait while it ran hears what failed (the host wakes only waiting agents).
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(requests.filter((r) => r.endsWith(ZOD.pin.tarballPath))).toHaveLength(0);
    expect(failed).toHaveLength(2);

    failed.length = 0;
    configure({ onInstallFailed: (failure) => failed.push(failure) });
    serve = servePackages();
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    expect(failed).toHaveLength(0);
  });

  it("B1: an install lost after this daemon placed it calls onInstallFailed, even with the backoff now active", async () => {
    const failed: unknown[] = [];
    configure({ onInstallFailed: (failure) => failed.push(failure) });
    serve = servePackages();
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    rmSync(path.join(versionDir(), "node_modules/zod/index.js"));
    serve = () => 503;
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(failed).toHaveLength(1);
  });

  it("B1: the daemon's hooks wake waiting agents when the install is ready and when it fails, only with the OAR host", async () => {
    const calls: string[] = [];
    let enabled = true;
    let emitted = 0;
    const hooks = cursorSdkDaemonHooks({
      oarHostEnabled: () => enabled,
      emitReady: () => { emitted += 1; },
      agents: () => ({ cursorSdkReady: (v) => calls.push(`ready ${v}`), cursorSdkInstallFailed: (v) => calls.push(`failed ${v}`) }),
    });
    configure({ ...hooks });
    serve = () => 503;
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(calls).toEqual([`failed ${VERSION}`]);

    configure({ ...hooks });
    serve = servePackages();
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(calls).toEqual([`failed ${VERSION}`, `ready ${VERSION}`]);
    expect(emitted).toBe(1);

    enabled = false;
    configure({ ...hooks });
    await verifyCursorSdk();
    expect(calls).toHaveLength(2);
  });

  it("S2: transient child load failures latch the SDK off only after several in a row; a load that worked resets them", async () => {
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    for (let i = 1; i < CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT; i += 1) reportCursorSdkStartFailure("sdk_load_failed");
    expect(isCursorSdkReady()).toBe(true);
    expect(lastEvent()).toMatchObject({ outcome: "start_failed_transient", consecutive_failures: CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT - 1 });
    reportCursorSdkStartSucceeded();
    for (let i = 1; i < CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT; i += 1) reportCursorSdkStartFailure("sdk_load_failed");
    expect(isCursorSdkReady()).toBe(true);
    reportCursorSdkStartFailure("sdk_load_failed");
    expect(isCursorSdkReady()).toBe(false);
    expect(cursorSdkStatus()).toMatchObject({ cause: "start_failed" });
  });

  it("S2: a deterministic load failure (a module that will not load) latches at once", async () => {
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    reportCursorSdkStartFailure("ERR_MODULE_NOT_FOUND");
    expect(cursorSdkStatus()).toMatchObject({ cause: "start_failed" });
  });

  it("S3: a running install keeps its staging dir fresh while a download stalls", async () => {
    configure({ heartbeatMs: 10 });
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    let staging = "";
    onRequest = async (_registry, tarballPath) => {
      if (tarballPath !== ZOD.pin.tarballPath) return;
      staging = path.join(runtimesDir(), readdirSync(runtimesDir()).find((name) => name.endsWith(".staging"))!);
      const old = new Date(Date.now() - 60 * 60_000);
      utimesSync(staging, old, old);
      await new Promise((resolve) => setTimeout(resolve, 60));
      release();
    };
    const install = ensureCursorSdkInstalled({ trigger: "oar_launch" });
    await stalled;
    expect(Date.now() - statSync(staging).mtimeMs).toBeLessThan(5_000);
    expect((await install).kind).toBe("available");
  });

  it("N1: free space covers the tarballs and the unpacked tree, and the text says how much", async () => {
    const needed = cursorSdkRequiredFreeBytes(pin());
    expect(needed).toBeGreaterThan(PACKAGES.reduce((sum, p) => sum + p.pin.size + p.pin.tarBytes, 0));
    configure({ freeBytes: async () => needed - 1 });
    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    expect(result).toMatchObject({ cause: "install_failed", failure: { step: "space", reason: "no_space", requiredFreeMb: Math.ceil(needed / (1024 * 1024)) } });
    expect(requests).toEqual([]);
    expect((await readCursorSdkDiskStatus(raftHome)).failure).toMatchObject({ step: "space", requiredFreeMb: Math.ceil(needed / (1024 * 1024)) });
  });

  it("N2: a start right after the daemon starts sees the startup check running, never 'not installed'", async () => {
    const startup = verifyCursorSdkAtStartup();
    expect(cursorSdkStatus()).toMatchObject({ cause: "verifying" });
    await startup;
  });

  it("N5: the pinned executables must be the ones the archive marked executable", async () => {
    configure({}, [SDK, { ...COMPANION, pin: { ...COMPANION.pin, executables: [] } }, ZOD]);
    expect(await ensureCursorSdkInstalled({ trigger: "oar_launch" })).toMatchObject({ failure: { step: "verify_files", reason: "executables_mismatch" } });
  });

  it("N8: a tree failing the same way is traced once, not on every check", async () => {
    await ensureCursorSdkInstalled({ trigger: "oar_launch" });
    configure();
    events = [];
    writeFileSync(path.join(versionDir(), "node_modules/zod/index.js"), "export const z = 9;\n");
    await verifyCursorSdk();
    await verifyCursorSdk();
    expect(installEvents().filter((e) => e.attrs.outcome === "verify_failed")).toHaveLength(1);
  });
});

describe("#116 CTO review", () => {
  it("1: a bad tree replaced by another daemon's good one during our download is kept and used, never moved aside", async () => {
    // "Another daemon": a complete tree installed in a second Raft home.
    const otherHome = mkdtempSync(path.join(tmpdir(), "cursor-sdk-other-"));
    configure({ raftHome: otherHome });
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    const theirs = path.join(otherHome, "computer", "runtimes", "cursor", VERSION);
    // Ours: installed, then damaged: both daemons see it as bad.
    configure();
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    configure();
    writeFileSync(path.join(versionDir(), "node_modules/zod/index.js"), "damaged");
    expect(await verifyCursorSdk()).toMatchObject({ cause: "verify_failed" });
    // While we download, the other daemon finishes first: it moves the bad tree aside and places its good one.
    let theirMarker = -1;
    onRequest = (_registry, tarballPath) => {
      if (tarballPath !== ZOD.pin.tarballPath || theirMarker !== -1) return;
      rmSync(versionDir(), { recursive: true, force: true });
      cpSync(theirs, versionDir(), { recursive: true });
      theirMarker = statSync(path.join(versionDir(), CURSOR_SDK_MARKER)).ino;
    };

    const result = await ensureCursorSdkInstalled({ trigger: "oar_launch" });

    expect(result.kind).toBe("available");
    expect(statSync(path.join(versionDir(), CURSOR_SDK_MARKER)).ino, "their tree, in use, stayed in place").toBe(theirMarker);
    expect(readFileSync(path.join(versionDir(), "node_modules/zod/index.js"), "utf8")).toBe("export const z = 1;\n");
    expect(installEvents().map((e) => e.attrs.outcome)).toContain("installed_elsewhere");
    expect(readdirSync(runtimesDir()).filter((name) => name.startsWith("."))).toEqual([]);
    rmSync(otherHome, { recursive: true, force: true });
  });

  it("2: an SDK-session start that read 'verifying' and was told to wait is woken when another start's run ends on the backoff, once", async () => {
    // A tree this daemon placed and then lost: the next run ends on the backoff, with no download.
    expect((await ensureCursorSdkInstalled({ trigger: "oar_launch" })).kind).toBe("available");
    rmSync(path.join(versionDir(), "node_modules/zod/index.js"));
    expect(await verifyCursorSdk()).toMatchObject({ cause: "verify_failed" });
    const wakes: string[] = [];
    let host: { cursorSdkInstallFailed(version: string): void; cursorSdkReady(version: string): void } | null = null;
    configureCursorSdk(cursorSdkDaemonHooks({ oarHostEnabled: () => true, emitReady: () => {}, agents: () => host }));
    let firstRead = true;
    let runs = 0;
    const install: CursorSdkInstallDeps = {
      // The gate's first read lands while a verify runs.
      status: () => (firstRead ? ((firstRead = false), { kind: "unavailable", cause: "verifying" }) : cursorSdkStatus()),
      ensureInstalled: () => ensureCursorSdkInstalled({ trigger: "oar_launch" }),
      settled: async () => {
        await cursorSdkSettled();
        // Meanwhile another (CLI) start's run begins: its own verify is running when the gate reads again.
        runs += 1;
        void ensureCursorSdkInstalled({ trigger: "oar_launch" });
        await new Promise((resolve) => setImmediate(resolve));
      },
      reportStartFailure: reportCursorSdkStartFailure,
      reportStartSucceeded: reportCursorSdkStartSucceeded,
    };
    const h = await harness({
      deps: {
        prepareLaunch: async (ctx) => cursorOarLaunch(ctx, { env: { HOME: "/home/me", PATH: "/usr/bin", SHELL: "/bin/sh" } }),
        cursorSdkInstall: install,
        cursorAuthStatus: async () => ({ kind: "logged_in", source: "Cursor.auth.status" }),
        requestRuntimeInstalledWake: (agentId) => { wakes.push(agentId); },
      },
    });
    host = h.host;
    try {
      const first = await h.host.start(request({ config: makeConfig({ runtime: "cursor", sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
      expect(runs).toBe(1);
      expect(first.kind === "fallback" && first.failHere).toBe(CURSOR_SDK_INSTALLING_AGENT_TEXT);
      await until(() => wakes.length === 1, "woken when the run ended on the backoff");
      expect(cursorSdkStatus()).toMatchObject({ cause: "install_failed", failure: { reason: "lost_after_install" } });

      // The woken start: what failed, uncounted, and it does not wait again; nothing loops.
      const second = await h.host.start(request({ launchId: "launch-2", config: makeConfig({ runtime: "cursor", sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
      expect(second.kind === "fallback" && second.reason).toBe("cursor_sdk_install_failed");
      expect(second.kind === "fallback" && second.failHereReason).toBe("runtime_install_pending");
      await ensureCursorSdkInstalled({ trigger: "oar_launch" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(wakes).toEqual(["agent-1"]);
    } finally {
      await h.cleanup();
    }
  });
});
