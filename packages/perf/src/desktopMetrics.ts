/**
 * Desktop-exclusive build, package, and cross-version update payload metrics
 * for `raft-perf desktop` (#proj-deskop:#20).
 *
 * Measures:
 *   1. Main-process bundle budgets (`main.js`, `main-app.js`, `app-preload.cjs`)
 *      to catch `@botiverse/raft-shared` root-barrel / `zod` regressions.
 *   2. Bundled Desktop renderer (`dist/frontend`) first-screen closure, total
 *      raw/gzip bytes, locale catalog footprint, and zero web-only public residue.
 *   3. Optional `app.asar` raw & Node-native zstd sizes and `full_zip_bytes`.
 *   4. Cross-version update payload diffs:
 *      - `--base <prev-snapshot.json>`: `main_changed` (pure-frontend release
 *        tracking), changed frontend files/bytes, zstd-compressed changed payload.
 *      - `--base-asar <prev.asar> --asar <cur.asar>`: Node-native
 *        `zlib.zstdCompressSync` dictionary patch (`asarZstdPatchBytes`,
 *        `patchGenMs`, zero external binary dependency).
 *      - `--base-blockmap <prev.blockmap> --blockmap <cur.blockmap>`: exact
 *        `electron-updater` blockmap download bytes read from real `.blockmap`
 *        gzip JSON artifacts (`files[].checksums` / `files[].sizes`). When
 *        `.blockmap` files are not supplied, `blockmapDownloadBytes` and
 *        `patchVsBlockmapRatio` remain `null` (never approximated with fixed
 *        offsets on raw `app.asar`).
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { constants as zlibConstants, gunzipSync, gzipSync, zstdCompressSync } from "node:zlib";

export const DESKTOP_METRICS_SCHEMA = "raft-perf/desktop-metrics@1" as const;
export const DESKTOP_DIFF_SCHEMA = "raft-perf/desktop-diff@1" as const;

/** Default redline: 700 KiB total for main + main-app + preload (post-1a is ~545 KiB; root-barrel regression jumps >2.5 MiB). */
export const DEFAULT_MAX_MAIN_BUNDLE_BYTES = 700 * 1024;

/**
 * Canonical web/PWA/Cloudflare-only public paths that must never ship inside
 * Desktop's `dist/frontend` (kept in lockstep with `apps/desktop/frontend/desktopBuildAssets.ts`).
 */
export const DESKTOP_WEB_ONLY_PUBLIC_PATHS = [
  "_headers",
  "_routes.json",
  "_worker.js",
  "sw.js",
  "site.webmanifest",
  "robots.txt",
  "llms.txt",
  ".well-known",
  "pwa",
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "favicon-dot-16x16.png",
  "favicon-dot-32x32.png",
  "favicon-dot-192x192.png",
  "android-chrome-192x192.png",
  "android-chrome-512x512.png",
  "apple-touch-icon.png",
  "brand/og-raft.png",
  "app-logos/README.md",
  "app-logos/sources.json",
] as const;

const LOCALE_FILE_RE = /^(?:assets\/)?(?:en|es|ja|ko|pt-br|ru|zh-cn|zh-tw)(?:-(?:first|boot|rest))?(?:-[A-Za-z0-9_-]{8})?\.js$/i;
const MAIN_BUNDLE_FILES = ["main.js", "main-app.js", "app-preload.cjs"] as const;

export interface HashedFileEntry {
  bytes: number;
  sha256: string;
}

export interface DesktopMainBundleMetrics {
  mainBytes: number;
  mainAppBytes: number;
  preloadBytes: number;
  totalBytes: number;
  files: Record<string, HashedFileEntry>;
}

export interface DesktopFrontendMetrics {
  totalFiles: number;
  totalRawBytes: number;
  totalGzipBytes: number;
  firstScreenFiles: number;
  firstScreenRawBytes: number;
  firstScreenGzipBytes: number;
  localesFiles: number;
  localesBytes: number;
  webOnlyResidueFiles: string[];
  webOnlyResidueBytes: number;
  files: Record<string, HashedFileEntry>;
}

export interface DesktopAsarMetrics {
  rawBytes: number;
  zstdBytes: number;
  entryCount: number;
  sha256: string;
}

export interface DesktopMetricsSnapshot {
  schema: typeof DESKTOP_METRICS_SCHEMA;
  takenAt: string;
  version: string | null;
  commit: string | null;
  mainBundle: DesktopMainBundleMetrics;
  frontend: DesktopFrontendMetrics;
  asar: DesktopAsarMetrics | null;
  fullZipBytes: number | null;
}

export interface DesktopFileDiffRow {
  path: string;
  status: "modified" | "added" | "removed";
  baseBytes: number;
  headBytes: number;
  deltaBytes: number;
}

export interface ElectronBlockmapFileEntry {
  name?: string;
  offset?: number;
  checksums: string[];
  sizes: number[];
}

export interface ElectronBlockmap {
  version?: string;
  files: ElectronBlockmapFileEntry[];
}

export interface DesktopBlockmapDiffMetrics {
  baseTotalBytes: number;
  headTotalBytes: number;
  totalBlocks: number;
  changedBlocks: number;
  /** Exact sum of block sizes in `head` whose `(checksum, size)` pair is absent from `base`. */
  blockmapDownloadBytes: number;
}

export interface DesktopAsarDiffMetrics {
  baseRawBytes: number;
  headRawBytes: number;
  rawDeltaBytes: number;
  /** Exact blockmap download bytes when `--base-blockmap` + `--blockmap` were supplied, else null (never estimated). */
  blockmapDownloadBytes: number | null;
  /** Node-native `zlib.zstdCompressSync(..., { dictionary: baseBuf })` delta size in bytes. */
  asarZstdPatchBytes: number;
  /** Wall-clock milliseconds to generate the zstd dictionary patch. */
  patchGenMs: number;
  /** `asarZstdPatchBytes / blockmapDownloadBytes` when real blockmaps were supplied and > 0, else null. */
  patchVsBlockmapRatio: number | null;
}

export interface DesktopMetricsDiff {
  schema: typeof DESKTOP_DIFF_SCHEMA;
  base: { takenAt: string; version: string | null; commit: string | null };
  head: { takenAt: string; version: string | null; commit: string | null };
  /** True when any main/preload bundle file changed or was added/removed (tracks pure-frontend release ratio). */
  mainChanged: boolean;
  mainChangedFiles: string[];
  mainTotalDeltaBytes: number;
  firstScreenGzipDeltaBytes: number;
  frontend: {
    totalFiles: number;
    changedFiles: number;
    modifiedFiles: number;
    addedFiles: number;
    removedFiles: number;
    unchangedFiles: number;
    changedFileRatio: number;
    changedRawBytes: number;
    changedBytesRatio: number;
    /** Exact zstd-compressed bytes of all modified+added frontend files (measured when head dir is on disk). */
    changedPayloadZstdBytes: number | null;
    topChangedFiles: DesktopFileDiffRow[];
  };
  blockmapDiff: DesktopBlockmapDiffMetrics | null;
  asarDiff: DesktopAsarDiffMetrics | null;
}

export interface DesktopRedlineBudgets {
  maxMainBundleBytes?: number;
  maxWebOnlyResidueBytes?: number;
  maxFirstScreenGzipBytes?: number;
  maxChangedFiles?: number;
  maxPatchBytes?: number;
}

export interface DesktopRedlineCheck {
  metric: string;
  actual: number;
  limit: number;
  ok: boolean;
  message: string;
}

export interface DesktopRedlineVerdict {
  ok: boolean;
  checks: DesktopRedlineCheck[];
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function isLocaleAssetPath(relPath: string): boolean {
  return LOCALE_FILE_RE.test(relPath.replaceAll("\\", "/"));
}

export function isWebOnlyResiduePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  return DESKTOP_WEB_ONLY_PUBLIC_PATHS.some((p) => normalized === p || normalized.startsWith(`${p}/`));
}

/** Extract eager `/assets/` paths referenced by `index.html` (entry scripts, modulepreloads, stylesheets). */
export function extractFirstScreenAssets(indexHtml: string): string[] {
  const out: string[] = [];
  for (const [tag] of indexHtml.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const isScript = tag.startsWith("<script");
    const rel = /\brel="([^"]+)"/.exec(tag)?.[1];
    if (!isScript && rel !== "modulepreload" && rel !== "stylesheet") continue;
    const ref = /\b(?:src|href)="([^"]+)"/.exec(tag)?.[1];
    if (!ref || !ref.startsWith("/assets/")) continue;
    const relPath = ref.replace(/^\/+/, "");
    if (!out.includes(relPath)) out.push(relPath);
  }
  return out;
}

function walkFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(rootDir, full).replaceAll("\\", "/"));
    }
  };
  walk(rootDir);
  return out.sort();
}

/** Count files packed inside an Electron ASAR header (excluding unpacked entries). */
export function countAsarEntries(asarFile: string): number {
  const fd = openSync(asarFile, "r");
  try {
    const sizeBuf = Buffer.alloc(8);
    if (readSync(fd, sizeBuf, 0, 8, 0) !== 8) throw new Error(`${asarFile}: too short for an asar`);
    const headerSize = sizeBuf.readUInt32LE(4);
    const headerBuf = Buffer.alloc(headerSize);
    if (readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) throw new Error(`${asarFile}: truncated asar header`);
    const json = headerBuf.toString("utf8", 8, 8 + headerBuf.readUInt32LE(4));
    type Node = { files?: Record<string, Node>; size?: number; unpacked?: boolean };
    let count = 0;
    const walk = (node: Node) => {
      for (const child of Object.values(node.files ?? {})) {
        if (child.files) walk(child);
        else if (typeof child.size === "number" && !child.unpacked) count += 1;
      }
    };
    walk(JSON.parse(json) as Node);
    return count;
  } finally {
    closeSync(fd);
  }
}

export function measureAsarFile(asarPath: string): DesktopAsarMetrics {
  const data = readFileSync(asarPath);
  const zstd = zstdCompressSync(data);
  let entryCount = 0;
  try {
    entryCount = countAsarEntries(asarPath);
  } catch {
    // Allow non-asar binary fixtures in tests while still reporting exact raw/zstd bytes.
    entryCount = 0;
  }
  return {
    rawBytes: data.length,
    zstdBytes: zstd.length,
    entryCount,
    sha256: sha256Hex(data),
  };
}

/** Parse a real electron-builder `.blockmap` (gzip-compressed JSON, or plain JSON). */
export function parseBlockmapBuffer(buf: Buffer, label = "blockmap"): ElectronBlockmap {
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const jsonText = (isGzip ? gunzipSync(buf) : buf).toString("utf8");
  const parsed = JSON.parse(jsonText) as Partial<ElectronBlockmap>;
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new Error(`${label}: invalid electron-builder blockmap (missing files array)`);
  }
  for (const [idx, entry] of parsed.files.entries()) {
    if (!entry || !Array.isArray(entry.checksums) || !Array.isArray(entry.sizes)) {
      throw new Error(`${label}: files[${idx}] missing checksums or sizes array`);
    }
    if (entry.checksums.length !== entry.sizes.length) {
      throw new Error(`${label}: files[${idx}] checksums/sizes length mismatch (${entry.checksums.length} vs ${entry.sizes.length})`);
    }
  }
  return { version: parsed.version, files: parsed.files };
}

export function parseBlockmapFile(filePath: string): ElectronBlockmap {
  const abs = path.resolve(filePath);
  return parseBlockmapBuffer(readFileSync(abs), abs);
}

/**
 * Exact electron-updater blockmap diff: sums `size` for every block in `head`
 * whose `(checksum, size)` pair does not appear in `base`.
 */
export function diffBlockmaps(base: ElectronBlockmap, head: ElectronBlockmap): DesktopBlockmapDiffMetrics {
  const baseBlocks = new Set<string>();
  let baseTotalBytes = 0;
  for (const entry of base.files) {
    for (let i = 0; i < entry.checksums.length; i += 1) {
      const size = entry.sizes[i] ?? 0;
      baseTotalBytes += size;
      baseBlocks.add(`${entry.checksums[i]}:${size}`);
    }
  }

  let headTotalBytes = 0;
  let totalBlocks = 0;
  let changedBlocks = 0;
  let blockmapDownloadBytes = 0;
  for (const entry of head.files) {
    for (let i = 0; i < entry.checksums.length; i += 1) {
      const size = entry.sizes[i] ?? 0;
      headTotalBytes += size;
      totalBlocks += 1;
      if (!baseBlocks.has(`${entry.checksums[i]}:${size}`)) {
        changedBlocks += 1;
        blockmapDownloadBytes += size;
      }
    }
  }

  return {
    baseTotalBytes,
    headTotalBytes,
    totalBlocks,
    changedBlocks,
    blockmapDownloadBytes,
  };
}

export function measureDesktopBuild(options: {
  desktopDir: string;
  asarPath?: string;
  zipPath?: string;
  commit?: string | null;
  takenAt?: string;
}): DesktopMetricsSnapshot {
  const desktopDir = path.resolve(options.desktopDir);
  const distDir = path.join(desktopDir, "dist");
  const frontendDir = path.join(distDir, "frontend");
  if (!existsSync(distDir)) throw new Error(`${desktopDir}: dist/ not found (run desktop build:main and build:frontend first)`);
  if (!existsSync(frontendDir)) throw new Error(`${desktopDir}: dist/frontend/ not found (run desktop build:frontend first)`);

  let version: string | null = null;
  const pkgPath = path.join(desktopDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string") version = pkg.version;
    } catch {
      version = null;
    }
  }

  const mainFiles: Record<string, HashedFileEntry> = {};
  for (const name of MAIN_BUNDLE_FILES) {
    const full = path.join(distDir, name);
    if (!existsSync(full)) continue;
    const data = readFileSync(full);
    mainFiles[name] = { bytes: data.length, sha256: sha256Hex(data) };
  }
  const mainBytes = mainFiles["main.js"]?.bytes ?? 0;
  const mainAppBytes = mainFiles["main-app.js"]?.bytes ?? 0;
  const preloadBytes = mainFiles["app-preload.cjs"]?.bytes ?? 0;
  const mainBundle: DesktopMainBundleMetrics = {
    mainBytes,
    mainAppBytes,
    preloadBytes,
    totalBytes: mainBytes + mainAppBytes + preloadBytes,
    files: mainFiles,
  };

  const relFiles = walkFiles(frontendDir);
  const frontendFiles: Record<string, HashedFileEntry> = {};
  const gzipByRel = new Map<string, number>();
  let totalRawBytes = 0;
  let totalGzipBytes = 0;
  let localesFiles = 0;
  let localesBytes = 0;
  const webOnlyResidueFiles: string[] = [];
  let webOnlyResidueBytes = 0;

  for (const rel of relFiles) {
    if (rel.endsWith(".map")) continue;
    const data = readFileSync(path.join(frontendDir, rel));
    const gz = gzipSync(data, { level: 9 }).length;
    frontendFiles[rel] = { bytes: data.length, sha256: sha256Hex(data) };
    gzipByRel.set(rel, gz);
    totalRawBytes += data.length;
    totalGzipBytes += gz;
    if (isLocaleAssetPath(rel)) {
      localesFiles += 1;
      localesBytes += data.length;
    }
    if (isWebOnlyResiduePath(rel)) {
      webOnlyResidueFiles.push(rel);
      webOnlyResidueBytes += data.length;
    }
  }

  const indexPath = path.join(frontendDir, "index.html");
  let firstScreenFiles = 0;
  let firstScreenRawBytes = 0;
  let firstScreenGzipBytes = 0;
  if (existsSync(indexPath)) {
    const eagerAssets = extractFirstScreenAssets(readFileSync(indexPath, "utf8"));
    for (const rel of eagerAssets) {
      const entry = frontendFiles[rel];
      if (!entry) continue;
      firstScreenFiles += 1;
      firstScreenRawBytes += entry.bytes;
      firstScreenGzipBytes += gzipByRel.get(rel) ?? 0;
    }
  }

  const asar = options.asarPath ? measureAsarFile(path.resolve(options.asarPath)) : null;
  const fullZipBytes = options.zipPath ? statSync(path.resolve(options.zipPath)).size : null;

  return {
    schema: DESKTOP_METRICS_SCHEMA,
    takenAt: options.takenAt ?? new Date().toISOString(),
    version,
    commit: options.commit ?? process.env.GITHUB_SHA ?? null,
    mainBundle,
    frontend: {
      totalFiles: Object.keys(frontendFiles).length,
      totalRawBytes,
      totalGzipBytes,
      firstScreenFiles,
      firstScreenRawBytes,
      firstScreenGzipBytes,
      localesFiles,
      localesBytes,
      webOnlyResidueFiles,
      webOnlyResidueBytes,
      files: frontendFiles,
    },
    asar,
    fullZipBytes,
  };
}

/**
 * Measure a Node-native zstd dictionary patch between two `app.asar` files
 * using Node's built-in `zlib.zstdCompressSync(..., { dictionary: baseBuf })`
 * (zero dependency on a system `zstd` CLI). Pairs with an optional real
 * `.blockmap` diff to report exact `patchVsBlockmapRatio` without estimation.
 */
export function measureAsarDiff(
  baseAsarPath: string,
  headAsarPath: string,
  blockmapDiff: DesktopBlockmapDiffMetrics | null = null,
): DesktopAsarDiffMetrics {
  const baseAbs = path.resolve(baseAsarPath);
  const headAbs = path.resolve(headAsarPath);
  const baseBuf = readFileSync(baseAbs);
  const headBuf = readFileSync(headAbs);

  const t0 = performance.now();
  const patchBuf = zstdCompressSync(headBuf, {
    dictionary: baseBuf,
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: 19,
      [zlibConstants.ZSTD_c_windowLog]: 27,
      [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
    },
  });
  const patchGenMs = Math.round((performance.now() - t0) * 10) / 10;
  const asarZstdPatchBytes = patchBuf.length;
  const blockmapDownloadBytes = blockmapDiff ? blockmapDiff.blockmapDownloadBytes : null;

  return {
    baseRawBytes: baseBuf.length,
    headRawBytes: headBuf.length,
    rawDeltaBytes: headBuf.length - baseBuf.length,
    blockmapDownloadBytes,
    asarZstdPatchBytes,
    patchGenMs,
    patchVsBlockmapRatio:
      blockmapDownloadBytes !== null && blockmapDownloadBytes > 0
        ? Math.round((asarZstdPatchBytes / blockmapDownloadBytes) * 10000) / 10000
        : null,
  };
}

export function diffDesktopSnapshots(
  base: DesktopMetricsSnapshot,
  head: DesktopMetricsSnapshot,
  options: {
    headFrontendDir?: string;
    blockmapDiff?: DesktopBlockmapDiffMetrics | null;
    asarDiff?: DesktopAsarDiffMetrics | null;
  } = {},
): DesktopMetricsDiff {
  const mainKeys = new Set([...Object.keys(base.mainBundle.files), ...Object.keys(head.mainBundle.files)]);
  const mainChangedFiles: string[] = [];
  for (const key of [...mainKeys].sort()) {
    const b = base.mainBundle.files[key];
    const h = head.mainBundle.files[key];
    if (!b || !h || b.sha256 !== h.sha256) mainChangedFiles.push(key);
  }

  const allFrontendKeys = new Set([...Object.keys(base.frontend.files), ...Object.keys(head.frontend.files)]);
  const rows: DesktopFileDiffRow[] = [];
  const changedPathsOnDisk: string[] = [];
  let modifiedFiles = 0;
  let addedFiles = 0;
  let removedFiles = 0;
  let unchangedFiles = 0;
  let changedRawBytes = 0;

  for (const rel of [...allFrontendKeys].sort()) {
    const b = base.frontend.files[rel];
    const h = head.frontend.files[rel];
    if (b && h) {
      if (b.sha256 === h.sha256) {
        unchangedFiles += 1;
        continue;
      }
      modifiedFiles += 1;
      changedRawBytes += h.bytes;
      changedPathsOnDisk.push(rel);
      rows.push({ path: rel, status: "modified", baseBytes: b.bytes, headBytes: h.bytes, deltaBytes: h.bytes - b.bytes });
    } else if (h) {
      addedFiles += 1;
      changedRawBytes += h.bytes;
      changedPathsOnDisk.push(rel);
      rows.push({ path: rel, status: "added", baseBytes: 0, headBytes: h.bytes, deltaBytes: h.bytes });
    } else if (b) {
      removedFiles += 1;
      rows.push({ path: rel, status: "removed", baseBytes: b.bytes, headBytes: 0, deltaBytes: -b.bytes });
    }
  }

  let changedPayloadZstdBytes: number | null = null;
  if (options.headFrontendDir) {
    if (changedPathsOnDisk.length === 0) {
      changedPayloadZstdBytes = 0;
    } else {
      const buffers: Buffer[] = [];
      for (const rel of changedPathsOnDisk) {
        const full = path.join(options.headFrontendDir, rel);
        if (existsSync(full)) buffers.push(readFileSync(full));
      }
      changedPayloadZstdBytes = zstdCompressSync(Buffer.concat(buffers)).length;
    }
  }

  rows.sort((a, b) => Math.max(b.headBytes, Math.abs(b.deltaBytes)) - Math.max(a.headBytes, Math.abs(a.deltaBytes)) || a.path.localeCompare(b.path));
  const changedFiles = modifiedFiles + addedFiles;
  const totalHeadFiles = head.frontend.totalFiles;

  return {
    schema: DESKTOP_DIFF_SCHEMA,
    base: { takenAt: base.takenAt, version: base.version, commit: base.commit },
    head: { takenAt: head.takenAt, version: head.version, commit: head.commit },
    mainChanged: mainChangedFiles.length > 0,
    mainChangedFiles,
    mainTotalDeltaBytes: head.mainBundle.totalBytes - base.mainBundle.totalBytes,
    firstScreenGzipDeltaBytes: head.frontend.firstScreenGzipBytes - base.frontend.firstScreenGzipBytes,
    frontend: {
      totalFiles: totalHeadFiles,
      changedFiles,
      modifiedFiles,
      addedFiles,
      removedFiles,
      unchangedFiles,
      changedFileRatio: totalHeadFiles ? changedFiles / totalHeadFiles : 0,
      changedRawBytes,
      changedBytesRatio: head.frontend.totalRawBytes ? changedRawBytes / head.frontend.totalRawBytes : 0,
      changedPayloadZstdBytes,
      topChangedFiles: rows.slice(0, 15),
    },
    blockmapDiff: options.blockmapDiff ?? null,
    asarDiff: options.asarDiff ?? null,
  };
}

export function checkDesktopMetrics(
  snapshot: DesktopMetricsSnapshot,
  diff: DesktopMetricsDiff | null,
  budgets: DesktopRedlineBudgets = {},
  standaloneAsarDiff: DesktopAsarDiffMetrics | null = null,
): DesktopRedlineVerdict {
  const maxMainBytes = budgets.maxMainBundleBytes ?? DEFAULT_MAX_MAIN_BUNDLE_BYTES;
  const maxResidue = budgets.maxWebOnlyResidueBytes ?? 0;
  const checks: DesktopRedlineCheck[] = [
    {
      metric: "web_only_residue_bytes",
      actual: snapshot.frontend.webOnlyResidueBytes,
      limit: maxResidue,
      ok: snapshot.frontend.webOnlyResidueBytes <= maxResidue,
      message:
        snapshot.frontend.webOnlyResidueBytes <= maxResidue
          ? `web_only_residue_bytes = 0 (0 web-only public files in dist/frontend)`
          : `web_only_residue_bytes = ${snapshot.frontend.webOnlyResidueBytes} > ${maxResidue} (${snapshot.frontend.webOnlyResidueFiles.join(", ")})`,
    },
    {
      metric: "main_bundle_bytes",
      actual: snapshot.mainBundle.totalBytes,
      limit: maxMainBytes,
      ok: snapshot.mainBundle.totalBytes <= maxMainBytes,
      message: `main_bundle_bytes = ${snapshot.mainBundle.totalBytes} (limit ${maxMainBytes})`,
    },
  ];

  if (budgets.maxFirstScreenGzipBytes !== undefined) {
    const actual = snapshot.frontend.firstScreenGzipBytes;
    const limit = budgets.maxFirstScreenGzipBytes;
    checks.push({
      metric: "first_screen_gzip_bytes",
      actual,
      limit,
      ok: actual <= limit,
      message: `first_screen_gzip_bytes = ${actual} (limit ${limit})`,
    });
  }

  if (diff && budgets.maxChangedFiles !== undefined) {
    const actual = diff.frontend.changedFiles;
    const limit = budgets.maxChangedFiles;
    checks.push({
      metric: "changed_frontend_files",
      actual,
      limit,
      ok: actual <= limit,
      message: `changed_frontend_files = ${actual} (limit ${limit})`,
    });
  }

  if (budgets.maxPatchBytes !== undefined) {
    const asarDiff = diff?.asarDiff ?? standaloneAsarDiff;
    const actual = asarDiff?.asarZstdPatchBytes ?? diff?.frontend.changedPayloadZstdBytes ?? null;
    if (actual !== null) {
      const limit = budgets.maxPatchBytes;
      checks.push({
        metric: asarDiff ? "asar_zstd_patch_bytes" : "changed_payload_zstd_bytes",
        actual,
        limit,
        ok: actual <= limit,
        message: `patch_bytes = ${actual} (limit ${limit})`,
      });
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}
