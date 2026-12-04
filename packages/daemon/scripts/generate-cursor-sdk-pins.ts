/**
 * Generate `packages/daemon/src/runtimeNative/cursorSdkPins.ts`: the npm
 * tarballs the single-file (SEA) Computer installs to run Cursor through the
 * Cursor SDK on Linux (runtimeNative/cursorSdk.ts).
 *
 * For every package of the pinned set (below) it:
 * 1. reads the version's registry metadata from registry.npmjs.org and takes
 *    `dist.tarball` (its path) and `dist.integrity`;
 * 2. checks that integrity against this repo's pnpm-lock.yaml (the bytes the
 *    npm and Electron Computer builds already ship), when the lockfile has it;
 * 3. downloads the tarball, checks it against the integrity, and reads it
 *    through the daemon's own StrictTarReader (strictTar.ts), so a tarball the
 *    installer would refuse fails here first;
 * 4. records the tarball size, the inflated tar size and entry count (the
 *    installer's exact caps), the executables, and `manifestSha256`: the
 *    sha256 of the canonical per-file manifest (cursorSdkManifest.ts) that the
 *    installer and the startup verify compare against;
 * 5. checks that each package's `dependencies` (and the SDK's `zod` peer) are
 *    in the pinned set at a version that satisfies the declared range (the SDK
 *    declares connect as `^1.6.1`: the pin fixes the exact version);
 * 6. downloads the same path from registry.npmmirror.com and checks it hashes
 *    to the same integrity (a warning only: the mirror is a fallback whose
 *    bytes the installer checks anyway).
 *
 * Run (network needed): pnpm --filter @botiverse/raft-daemon generate:cursor-sdk-pins
 * A bump is a change to PACKAGES / COMPANIONS below plus a rerun, reviewed
 * like any code change. There is no CI publish job: nothing is mirrored or
 * repackaged, the Computer fetches npm's own tarballs.
 *
 * Do not edit cursorSdkPins.ts by hand.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { manifestFilesFromEntries, manifestSha256 } from "../src/runtimeNative/cursorSdkManifest";
import { StrictTarReader } from "../src/runtimeNative/strictTar";

const SDK_VERSION = "1.4.1";

/** Every target's packages besides its companion. The SDK first. */
const PACKAGES: ReadonlyArray<readonly [name: string, version: string]> = [
  ["@cursor/sdk", SDK_VERSION],
  ["@bufbuild/protobuf", "1.10.0"],
  ["@connectrpc/connect", "1.7.0"],
  ["@connectrpc/connect-web", "1.7.0"],
  ["@statsig/js-client", "3.31.0"],
  ["@statsig/client-core", "3.31.0"],
  ["zod", "4.6.7"],
];

/** Linux only (CTO decision, #116): macOS and Windows keep the Cursor CLI. */
const COMPANIONS: Readonly<Record<string, string>> = {
  "linux-x64": "@cursor/sdk-linux-x64",
  "linux-arm64": "@cursor/sdk-linux-arm64",
};

const PRIMARY = "https://registry.npmjs.org";
const MIRROR = "https://registry.npmmirror.com";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const outFile = resolve(here, "../src/runtimeNative/cursorSdkPins.ts");

interface PackagePin {
  name: string;
  version: string;
  tarballPath: string;
  integrity: string;
  size: number;
  tarBytes: number;
  entries: number;
  files: number;
  manifestSha256: string;
  executables: string[];
}

function sri(algorithm: string, data: Buffer): string {
  return `${algorithm}-${createHash(algorithm).update(data).digest("base64")}`;
}

async function fetchBuffer(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function lockfileIntegrity(name: string, version: string): string | undefined {
  const lock = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8");
  const key = `  '${name}@${version}':\n    resolution: {integrity: `;
  const at = lock.indexOf(key);
  if (at < 0) return undefined;
  const rest = lock.slice(at + key.length);
  return rest.slice(0, rest.indexOf("}"));
}

/** `1.2.3` satisfies `range` when the range is that exact version or a caret range it meets. Anything else fails the run. */
function satisfies(version: string, range: string): boolean {
  const parse = (text: string) => text.split(".").map(Number);
  for (const alternative of range.split("||").map((part) => part.trim())) {
    if (/^\d+\.\d+\.\d+$/.test(alternative)) {
      if (alternative === version) return true;
      continue;
    }
    const caret = /^\^(\d+\.\d+\.\d+)$/.exec(alternative);
    if (!caret) throw new Error(`unsupported range ${range}`);
    const [major, minor, patch] = parse(caret[1]!);
    const [vMajor, vMinor, vPatch] = parse(version);
    if (vMajor !== major) continue;
    if (major === 0 ? vMinor === minor && vPatch! >= patch! : vMinor! > minor! || (vMinor === minor && vPatch! >= patch!)) return true;
  }
  return false;
}

async function pinPackage(name: string, version: string, pinnedSet: ReadonlyMap<string, string>): Promise<PackagePin> {
  const metadata = (await (await fetch(`${PRIMARY}/${name}/${version}`)).json()) as { dist?: { tarball?: string; integrity?: string } };
  const tarball = metadata.dist?.tarball;
  const integrity = metadata.dist?.integrity;
  if (!tarball || !integrity) throw new Error(`${name}@${version}: registry metadata has no dist.tarball / dist.integrity`);
  const url = new URL(tarball);
  if (url.origin !== PRIMARY) throw new Error(`${name}@${version}: tarball is not on ${PRIMARY}: ${tarball}`);
  const locked = lockfileIntegrity(name, version);
  if (locked !== undefined && locked !== integrity) throw new Error(`${name}@${version}: registry integrity differs from pnpm-lock.yaml`);
  const algorithm = integrity.split("-", 1)[0]!;
  const data = await fetchBuffer(tarball);
  if (sri(algorithm, data) !== integrity) throw new Error(`${name}@${version}: downloaded tarball does not match dist.integrity`);

  const tarBytes = zlib.gunzipSync(data).length;
  let packageJson = Buffer.alloc(0);
  const reader = new StrictTarReader({ maxEntries: 100_000, maxTotalBytes: 1 << 30 });
  const entries = await reader.read(Readable.from([data]), (entry) => {
    if (entry.path !== "package.json") return undefined;
    return { write: (chunk: Buffer) => { packageJson = Buffer.concat([packageJson, chunk]); }, close: () => {} };
  });
  const files = manifestFilesFromEntries(entries);
  const pkg = JSON.parse(packageJson.toString("utf8")) as { name?: string; version?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
  if (pkg.name !== name || pkg.version !== version) throw new Error(`${name}@${version}: package.json says ${pkg.name}@${pkg.version}`);
  const required = { ...(pkg.dependencies ?? {}), ...(name === "@cursor/sdk" ? pkg.peerDependencies ?? {} : {}) };
  for (const [dep, range] of Object.entries(required)) {
    const pinned = pinnedSet.get(dep);
    if (!pinned) throw new Error(`${name}@${version} needs ${dep}@${range}, which is not pinned`);
    if (!satisfies(pinned, range)) throw new Error(`${name}@${version} needs ${dep}@${range}; pinned ${pinned}`);
  }

  try {
    const mirrored = await fetchBuffer(`${MIRROR}${url.pathname}`);
    if (sri(algorithm, mirrored) !== integrity) console.warn(`warning: ${MIRROR}${url.pathname} does not match the pinned integrity`);
  } catch (error) {
    console.warn(`warning: ${MIRROR}${url.pathname}: ${(error as Error).message}`);
  }

  return {
    name,
    version,
    tarballPath: url.pathname,
    integrity,
    size: data.length,
    tarBytes,
    entries: entries.length,
    files: files.length,
    manifestSha256: manifestSha256(files),
    executables: files.filter((file) => file.executable).map((file) => file.path),
  };
}

function render(pins: Record<string, PackagePin[]>): string {
  const pkg = (p: PackagePin) => [
    "    {",
    `      name: ${JSON.stringify(p.name)},`,
    `      version: ${JSON.stringify(p.version)},`,
    `      tarballPath: ${JSON.stringify(p.tarballPath)},`,
    `      integrity: ${JSON.stringify(p.integrity)},`,
    `      size: ${p.size},`,
    `      tarBytes: ${p.tarBytes},`,
    `      entries: ${p.entries},`,
    `      files: ${p.files},`,
    `      manifestSha256: ${JSON.stringify(p.manifestSha256)},`,
    `      executables: [${p.executables.map((file) => JSON.stringify(file)).join(", ")}],`,
    "    },",
  ].join("\n");
  const targets = Object.entries(pins).map(([target, packages]) => [
    `  ${JSON.stringify(target)}: Object.freeze({`,
    `    version: CURSOR_SDK_VERSION,`,
    `    target: ${JSON.stringify(target)},`,
    `    packages: Object.freeze([`,
    packages.map(pkg).join("\n").replace(/^/gm, "  "),
    `    ]),`,
    `  }),`,
  ].join("\n"));
  return `// GENERATED by packages/daemon/scripts/generate-cursor-sdk-pins.ts; do not edit.
// Rerun: pnpm --filter @botiverse/raft-daemon generate:cursor-sdk-pins
//
// The npm tarballs the single-file (SEA) Computer installs to run Cursor
// through the Cursor SDK (runtimeNative/cursorSdk.ts), per Linux target: the
// SDK, its platform companion and their pure-JS dependencies, exact versions.
// \`integrity\` is npm's \`dist.integrity\` (checked before anything is
// unpacked); \`manifestSha256\` is the sha256 of the canonical per-file
// manifest (cursorSdkManifest.ts) StrictTarReader reads out of that tarball,
// which the install and the on-disk verify compare against. \`tarBytes\` and
// \`entries\` are the tarball's exact inflated size and entry count (the
// reader's caps).

export const CURSOR_SDK_VERSION = ${JSON.stringify(SDK_VERSION)};

/** Registries tried in order for every tarball path. */
export const CURSOR_SDK_REGISTRIES: readonly string[] = Object.freeze([${JSON.stringify(PRIMARY)}, ${JSON.stringify(MIRROR)}]);

/** The SDK's ESM entry (its package.json \`exports["."].import\`), below the install's version dir. */
export const CURSOR_SDK_ENTRY = "node_modules/@cursor/sdk/dist/esm/index.js";

/** The oldest Node the SDK supports (\`@cursor/sdk\` ${SDK_VERSION} \`engines.node\`); its child runs on the Computer's own Node. */
export const CURSOR_SDK_MIN_NODE: readonly [number, number] = [22, 13];

export type CursorSdkTarget = ${Object.keys(pins).map((target) => JSON.stringify(target)).join(" | ")};

export interface CursorSdkPackagePin {
  name: string;
  version: string;
  /** Path of the tarball on each registry (CURSOR_SDK_REGISTRIES). */
  tarballPath: string;
  /** npm \`dist.integrity\` (SRI). */
  integrity: string;
  size: number;
  tarBytes: number;
  entries: number;
  files: number;
  manifestSha256: string;
  /** Files the archive marks executable: the only ones given mode 0755. */
  executables: readonly string[];
}

export interface CursorSdkPin {
  version: string;
  target: CursorSdkTarget;
  packages: readonly CursorSdkPackagePin[];
}

export type CursorSdkPinTable = Readonly<Partial<Record<CursorSdkTarget, CursorSdkPin>>>;

export const CURSOR_SDK_PINS: CursorSdkPinTable = Object.freeze({
${targets.join("\n")}
});

/** The pinned target for this OS/arch, or null (every non-Linux host among them). */
export function cursorSdkTargetFor(platform: NodeJS.Platform, arch: string): CursorSdkTarget | null {
  const key = \`\${platform}-\${arch}\`;
  return Object.hasOwn(CURSOR_SDK_PINS, key) ? (key as CursorSdkTarget) : null;
}
`;
}

const pinned = new Map<string, Promise<PackagePin>>();

async function main(): Promise<void> {
  const pins: Record<string, PackagePin[]> = {};
  for (const [target, companion] of Object.entries(COMPANIONS)) {
    const set = new Map<string, string>([...PACKAGES.map(([name, version]) => [name, version] as const), [companion, SDK_VERSION]]);
    const packages: PackagePin[] = [];
    for (const [name, version] of [...PACKAGES.slice(0, 1), [companion, SDK_VERSION] as const, ...PACKAGES.slice(1)]) {
      console.log(`${target}: ${name}@${version}`);
      const key = `${name}@${version}`;
      if (!pinned.has(key)) pinned.set(key, pinPackage(name, version, set));
      packages.push(await pinned.get(key)!);
    }
    pins[target] = packages;
  }
  writeFileSync(outFile, render(pins));
  console.log(`wrote ${outFile}`);
}

await main();
