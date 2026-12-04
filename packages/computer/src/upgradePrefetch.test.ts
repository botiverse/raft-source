// #140 PR 5: the Computer service's prefetch against a stand-in Hands, on
// real files. RED proofs: write the package straight to its final name and
// the interrupted download leaves a file the installer would take as
// complete; drop the digest check and a wrong package lands in the cache;
// write identity.json beside the support file and the installer's own
// record is pre-empted.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatComputerUpgradeDiskFullReason, computerUpgradeInstallerReportOfError } from "@botiverse/raft-shared";
import { recordRemoteUpgradeRefusal, readRemoteUpgradeReceiptFor } from "./externalInstaller";
import { withRefusalReceiptCode } from "./service";
import { ServiceClientError } from "./lib/types";
import { transferLine } from "./transferLine";
import {
  downloadVerified,
  prefetchUpgrade,
  resolvePrefetchManifest,
  upgradeDiskShortfall,
  type PrefetchFileIdentity,
} from "./upgradePrefetch";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const TARGET = "99.0.0";
const RELEASE = "rel-1";
const base = `https://hands.example/dl/raft-computer-cli/releases/${RELEASE}/linux-x64`;
const raw = Buffer.from("raw-binary-bytes".repeat(10));
const gz = Buffer.from("gzip-bytes".repeat(7));
const wasm = Buffer.from("wasm-bytes".repeat(3));
const env = { RAFT_COMPUTER_HANDS_ORIGIN: "https://hands.example" } as NodeJS.ProcessEnv;

function manifestBody(overrides: Record<string, unknown> = {}) {
  return {
    update_available: true,
    release: { id: RELEASE, version: TARGET },
    artifact: {
      platform: "linux", arch: "x64",
      download_url: base, sha256: sha(raw), size_bytes: raw.length,
      gzip: { download_url: `${base}.gz`, sha256: sha(gz), size_bytes: gz.length },
      photon_wasm: { download_url: `${base}?kind=photon-wasm`, sha256: sha(wasm), size_bytes: wasm.length },
    },
    ...overrides,
  };
}

function fakeHands(options: { body?: unknown; files?: Record<string, { status?: number; bytes?: Buffer; cfRay?: string }> } = {}) {
  const requests: string[] = [];
  const files: Record<string, { status?: number; bytes?: Buffer; cfRay?: string }> = {
    [`${base}.gz`]: { bytes: gz, cfRay: "8f1c2a3b4d5e6f70-SJC" },
    [`${base}?kind=photon-wasm`]: { bytes: wasm },
    ...options.files,
  };
  const fetchFn = (async (input: string) => {
    requests.push(input);
    if (input.includes("/updates/check")) return new Response(JSON.stringify(options.body ?? manifestBody()), { status: 200 });
    const file = files[input];
    if (!file) return new Response("missing", { status: 404 });
    return new Response(file.bytes ? new Uint8Array(file.bytes) : "", { status: file.status ?? 200, headers: file.cfRay ? { "cf-ray": file.cfRay } : {} });
  }) as never;
  return { fetchFn, requests };
}

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "raft-prefetch-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const installerDir = () => join(home, "computer", "installer");
function fakeInstaller(shaDir = "a".repeat(64)) {
  return async (stats: { bytes?: number; cached?: boolean; transfer?: string }) => {
    const dir = join(installerDir(), "bin", "linux-x64", shaDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "raft-computer-installer"), "bin");
    stats.cached = true;
    stats.bytes = 0;
    stats.transfer = "no cf-ray, HTTP 200, 120 bytes received, 3 ms";
    return { command: join(dir, "raft-computer-installer") };
  };
}

function input(fetchFn: never, overrides: Record<string, unknown> = {}) {
  return { slockHome: home, env, platform: "linux" as const, arch: "x64", fetchFn, targetVersion: TARGET, diskAvailableBytes: 10 * 1024 ** 3, resolveInstaller: fakeInstaller(), ...overrides };
}

test("the manifest is the installer's: exact version, this platform, files of the selected release only", async () => {
  const { fetchFn, requests } = fakeHands();
  const manifest = await resolvePrefetchManifest(TARGET, { env, platform: "linux", arch: "x64", fetchFn });
  assert.equal(manifest.gzip?.sha256, sha(gz));
  assert.equal(manifest.sidecar.url, `${base}?kind=photon-wasm`);
  const query = new URL(requests[0]!).searchParams;
  assert.equal(new URL(requests[0]!).pathname, "/public/v2/apps/raft-computer-cli/updates/check");
  assert.deepEqual(Object.fromEntries(query), { product_type: "cli-binary", current_version: "0.0.0", current_version_code: "0", platform: "linux", arch: "x64", version: TARGET });

  const reject = async (body: unknown, code: string) => {
    const hands = fakeHands({ body });
    await assert.rejects(resolvePrefetchManifest(TARGET, { env, platform: "linux", arch: "x64", fetchFn: hands.fetchFn }), (error: Error) => error.message.startsWith(code));
  };
  await reject(manifestBody({ release: { id: RELEASE, version: "99.0.1" } }), "prefetch_release_invalid");
  await reject({ ...manifestBody(), update_available: false }, "prefetch_release_invalid");
  const other = manifestBody();
  (other.artifact as Record<string, unknown>).download_url = "https://elsewhere.example/dl/raft-computer-cli/releases/rel-1/linux-x64";
  await reject(other, "prefetch_release_invalid");
  const huge = fakeHands({ body: { pad: "x".repeat(1024 * 1024) } });
  await assert.rejects(resolvePrefetchManifest(TARGET, { env, platform: "linux", arch: "x64", fetchFn: huge.fetchFn }), /too large/);
  await assert.rejects(resolvePrefetchManifest("../../etc", { env, platform: "linux", arch: "x64", fetchFn }), /prefetch_invalid_version/);
  await assert.rejects(resolvePrefetchManifest("1.2.3-01", { env, platform: "linux", arch: "x64", fetchFn }), /prefetch_invalid_version/);
});

test("a prefetch writes the package by its transfer digest and the bare support file, and runs nothing", async () => {
  const { fetchFn } = fakeHands();
  // Another version's package and a stale installer binary are there from before.
  mkdirSync(join(installerDir(), "prefetch", "98.0.0"), { recursive: true });
  writeFileSync(join(installerDir(), "prefetch", "98.0.0", "x"), "old");
  const day = 24 * 60 * 60;
  for (const [name, ageSeconds] of [["b".repeat(64), 2 * day], ["c".repeat(64), 60]] as const) {
    const dir = join(installerDir(), "bin", "linux-x64", name);
    mkdirSync(dir, { recursive: true });
    const at = Date.now() / 1000 - ageSeconds;
    utimesSync(dir, at, at);
  }
  // A support-file download cut off before.
  mkdirSync(join(installerDir(), "sidecars", TARGET), { recursive: true });
  writeFileSync(join(installerDir(), "sidecars", TARGET, ".photon_rs_bg.wasm.0123456789ab.part"), "half");
  const result = await prefetchUpgrade(input(fetchFn));
  assert.equal(result.outcome, "ok", JSON.stringify(result));
  assert.equal(result.bytes, gz.length + wasm.length);
  assert.equal(result.candidateDownload?.startsWith(`cf-ray 8f1c2a3b4d5e6f70-SJC, HTTP 200, ${gz.length} bytes received, `), true);
  assert.match(result.sidecarDownload ?? "", /^no cf-ray, HTTP 200, \d+ bytes received, \d+ ms$/);
  assert.equal(result.installerDownload, "no cf-ray, HTTP 200, 120 bytes received, 3 ms");
  assert.deepEqual(readFileSync(join(installerDir(), "prefetch", TARGET, sha(gz))), gz);
  assert.deepEqual(readdirSync(join(installerDir(), "prefetch")), [TARGET], "one target is kept");
  assert.deepEqual(readdirSync(join(installerDir(), "sidecars", TARGET)), ["photon_rs_bg.wasm"], "no identity.json: the installer writes it");
  assert.deepEqual(readdirSync(join(installerDir(), "bin", "linux-x64")).sort(), ["a".repeat(64), "c".repeat(64)], "the one just resolved and one used within a day are kept");

  // Everything already there: nothing downloaded again.
  const again = fakeHands();
  const second = await prefetchUpgrade(input(again.fetchFn));
  assert.deepEqual([second.outcome, second.reason, second.bytes], ["skipped", "cached", 0]);
  assert.equal(again.requests.filter((url) => !url.includes("/updates/check")).length, 0);
});

test("a download that does not match is never kept under its final name; the failure says how far it got", async () => {
  const wrong = fakeHands({ files: { [`${base}.gz`]: { bytes: Buffer.from("not-the-package") } } });
  const result = await prefetchUpgrade(input(wrong.fetchFn));
  assert.equal(result.outcome, "failed");
  assert.equal(result.errorCode, "prefetch_checksum_mismatch");
  assert.match(result.candidateDownload ?? "", /^no cf-ray, HTTP 200, 15 bytes received, \d+ ms$/);
  assert.deepEqual(readdirSync(join(installerDir(), "prefetch", TARGET)), [], "no file, and no temporary left behind");

  const missing = fakeHands({ files: { [`${base}.gz`]: { status: 404, cfRay: "abc-LHR" } } });
  const notFound = await prefetchUpgrade(input(missing.fetchFn));
  assert.equal(notFound.errorCode, "prefetch_download_failed");
  assert.match(notFound.candidateDownload ?? "", /^cf-ray abc-LHR, HTTP 404, 0 bytes received, \d+ ms$/);

  const refused = await downloadVerified({ url: "https://hands.example/x", sha256: sha("x"), size: 1 } as PrefetchFileIdentity, join(home, "x"), {
    fetchFn: (async () => { throw new TypeError("fetch failed"); }) as never,
  }).catch((error: { code: string; transfer: string }) => error);
  assert.equal((refused as { code: string }).code, "prefetch_download_failed");
  assert.match((refused as { transfer: string }).transfer, /^no response, 0 bytes received, \d+ ms$/);
});

test("the gates: not newer, not exact, low disk; no prune while an upgrade started", async () => {
  const { fetchFn, requests } = fakeHands();
  assert.equal((await prefetchUpgrade(input(fetchFn, { targetVersion: "1.0.0" }))).reason, "not_newer");
  assert.equal((await prefetchUpgrade(input(fetchFn, { targetVersion: "99.0.0/.." }))).reason, "invalid_version");
  assert.equal((await prefetchUpgrade(input(fetchFn, { diskAvailableBytes: 1024 ** 3 }))).reason, "low_disk");
  assert.equal(requests.length, 0, "nothing asked of Hands");

  mkdirSync(join(installerDir(), "prefetch", "98.0.0"), { recursive: true });
  const kept = await prefetchUpgrade(input(fetchFn, { mayPrune: () => false }));
  assert.equal(kept.outcome, "ok");
  assert.ok(existsSync(join(installerDir(), "prefetch", "98.0.0")), "an upgrade that started meanwhile may be reading it");
});

test("transfer lines: the installer's format, cf-ray only when it is a plain id", () => {
  assert.equal(transferLine({ status: 200, cfRay: "8f1c-SJC", bytes: 5, elapsedMs: 7.4 }), "cf-ray 8f1c-SJC, HTTP 200, 5 bytes received, 7 ms");
  assert.equal(transferLine({ status: 403, cfRay: "x y\n", bytes: 0, elapsedMs: 1 }), "no cf-ray, HTTP 403, 0 bytes received, 1 ms");
  assert.equal(transferLine({ status: null, cfRay: null, bytes: 0, elapsedMs: 30001 }), "no response, 0 bytes received, 30001 ms");
});

test("disk_full before spawn: needs the package four times plus headroom; unknown refuses nothing; the refusal carries its code", async () => {
  const { fetchFn } = fakeHands();
  const need = raw.length * 4 + 200 * 1024 * 1024;
  assert.deepEqual(await upgradeDiskShortfall({ env, platform: "linux", arch: "x64", fetchFn, targetVersion: TARGET, diskAvailableBytes: need - 1 }), { neededBytes: need, freeBytes: need - 1 });
  assert.equal(await upgradeDiskShortfall({ env, platform: "linux", arch: "x64", fetchFn, targetVersion: TARGET, diskAvailableBytes: need }), null);
  // Already prefetched: its bytes are on the disk and get linked, so they are not needed again.
  mkdirSync(join(installerDir(), "prefetch", TARGET), { recursive: true });
  writeFileSync(join(installerDir(), "prefetch", TARGET, sha(gz)), gz);
  assert.equal(await upgradeDiskShortfall({ slockHome: home, env, platform: "linux", arch: "x64", fetchFn, targetVersion: TARGET, diskAvailableBytes: need - gz.length }), null);
  assert.equal(await upgradeDiskShortfall({ env, platform: "linux", arch: "x64", fetchFn, targetVersion: TARGET, diskAvailableBytes: undefined }), null);
  const down = (async () => { throw new TypeError("fetch failed"); }) as never;
  assert.equal(await upgradeDiskShortfall({ env, platform: "linux", arch: "x64", fetchFn: down, targetVersion: TARGET, diskAvailableBytes: 1 }), null, "Hands unreachable: the installer judges");

  const reason = formatComputerUpgradeDiskFullReason({ neededBytes: need, freeBytes: 1 });
  await recordRemoteUpgradeRefusal(home, { requestId: "req-1", targetVersion: TARGET, reason, refusal: "disk_full" });
  const receipt = await readRemoteUpgradeReceiptFor(home, "req-1", TARGET);
  assert.deepEqual([receipt?.outcome, receipt?.code, receipt?.reason], ["failed", "disk_full", reason]);
  const relayed = await withRefusalReceiptCode(home, "req-1", TARGET, new ServiceClientError("UPGRADE_START_REJECTED", reason));
  assert.deepEqual(computerUpgradeInstallerReportOfError(relayed), { installerOutcome: "failed", installerCode: "disk_full" });
  // The same request failing later another way does not borrow the old code.
  assert.equal(computerUpgradeInstallerReportOfError(await withRefusalReceiptCode(home, "req-1", TARGET, new ServiceClientError("IPC_CLIENT_CLOSED", "closed"))), null);
  assert.equal(computerUpgradeInstallerReportOfError(await withRefusalReceiptCode(home, "req-1", TARGET, new ServiceClientError("UPGRADE_START_REJECTED", "something else"))), null);
  // Another refusal is relayed as it came.
  await recordRemoteUpgradeRefusal(home, { requestId: "req-2", targetVersion: TARGET, reason: "x", refusal: "external_supervisor" });
  assert.equal(computerUpgradeInstallerReportOfError(await withRefusalReceiptCode(home, "req-2", TARGET, new ServiceClientError("UPGRADE_START_REJECTED", "x"))), null);
});
