#!/usr/bin/env node
/**
 * raft-perf desktop: Desktop-exclusive package, build-stability, and update-payload metrics.
 *
 *   raft-perf desktop --dir apps/desktop [--out desktop-metrics.json] [--check]
 *   raft-perf desktop --dir apps/desktop --base prev-desktop-metrics.json \
 *     [--base-asar prev.asar --asar cur.asar] \
 *     [--base-blockmap prev.blockmap --blockmap cur.blockmap] [--check]
 *
 * JSON on stdout, human-readable summary on stderr.
 * Exit 0 = ok, 1 = redline failed (with --check), 2 = usage/runtime error.
 * Note: `--check` enforces redlines when invoked locally or in automation;
 * wiring into `.github/workflows/build-desktop.yml` is a separate CI step.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { cliArgs } from "./args";
import {
  checkDesktopMetrics,
  DEFAULT_MAX_MAIN_BUNDLE_BYTES,
  DESKTOP_METRICS_SCHEMA,
  diffBlockmaps,
  diffDesktopSnapshots,
  measureAsarDiff,
  measureDesktopBuild,
  parseBlockmapFile,
} from "./desktopMetrics";
import type { DesktopMetricsSnapshot, DesktopRedlineBudgets } from "./desktopMetrics";

const HELP = `raft-perf desktop --dir <apps/desktop> [options]

Measures Desktop-exclusive build & update-payload metrics:
  - main_bundle_bytes (main.js + main-app.js + app-preload.cjs)
  - dist/frontend total raw/gzip, first-screen gzip, locales_bytes, web_only_residue_bytes
  - optional app.asar raw/zstd bytes and full_zip_bytes
  - cross-version diff (--base): main_changed, changed_frontend_files/bytes,
    changed_payload_zstd_bytes
  - Node-native zstd dictionary patch (--base-asar + --asar): asar_zstd_patch_bytes, patch_gen_ms
  - exact electron-builder blockmap diff (--base-blockmap + --blockmap):
    blockmap_download_bytes and (when paired with --base-asar + --asar) patch_vs_blockmap_ratio

Options:
  --dir <path>                      Desktop app directory containing dist/ (default: apps/desktop)
  --file <snapshot.json>            Read an existing snapshot instead of scanning --dir
  --out <snapshot.json>             Write the measured snapshot JSON to disk (for later --base diffs)
  --base <prev-snapshot.json>       Compare against an earlier desktop metrics snapshot
  --asar <path/to/app.asar>         Also measure app.asar raw & zstd bytes
  --base-asar <prev/app.asar>       With --asar: measure Node-native zstd dictionary patch size
  --blockmap <cur.blockmap>         With --base-blockmap: exact blockmap download bytes from release .blockmap
  --base-blockmap <prev.blockmap>   Earlier release .blockmap (gzipped JSON from electron-builder)
  --zip <path/to/release.zip>       Record full_zip_bytes of a packaged release archive
  --check                           Exit 1 if any Desktop redline is violated (manual/script gate; not yet in CI)
  --max-main-kb <n>                 Main bundle budget in KiB (default: ${Math.round(DEFAULT_MAX_MAIN_BUNDLE_BYTES / 1024)})
  --max-first-screen-gzip-kb <n>    Optional first-screen gzip budget in KiB
  --max-changed-files <n>           Optional max changed frontend files (with --base)
  --max-patch-kb <n>                Optional max zstd patch payload in KiB (with --base or --base-asar)
  --help                            Show this help
`;

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;
const signedKib = (bytes: number): string => `${bytes >= 0 ? "+" : "-"}${kib(Math.abs(bytes))}`;

function parsePositiveKb(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a non-negative number`);
  return Math.round(n * 1024);
}

function parseNonNegativeInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

function readSnapshot(filePath: string): DesktopMetricsSnapshot {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as DesktopMetricsSnapshot;
  if (parsed.schema !== DESKTOP_METRICS_SCHEMA || !parsed.mainBundle || !parsed.frontend) {
    throw new Error(`${filePath}: not a raft-perf desktop snapshot (schema ${String(parsed.schema)})`);
  }
  return parsed;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: cliArgs(),
    options: {
      dir: { type: "string" },
      file: { type: "string" },
      out: { type: "string" },
      base: { type: "string" },
      asar: { type: "string" },
      "base-asar": { type: "string" },
      blockmap: { type: "string" },
      "base-blockmap": { type: "string" },
      zip: { type: "string" },
      check: { type: "boolean" },
      "max-main-kb": { type: "string" },
      "max-first-screen-gzip-kb": { type: "string" },
      "max-changed-files": { type: "string" },
      "max-patch-kb": { type: "string" },
      help: { type: "boolean" },
    },
  });

  if (values.help || (!values.dir && !values.file)) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  if (values.dir && values.file) {
    throw new Error("pass either --dir or --file, not both");
  }
  if (values["base-asar"] && !values.asar) {
    throw new Error("--base-asar requires --asar");
  }
  if (Boolean(values["base-blockmap"]) !== Boolean(values.blockmap)) {
    throw new Error("--base-blockmap and --blockmap must be passed together");
  }

  const snapshot = values.file
    ? readSnapshot(values.file)
    : measureDesktopBuild({
        desktopDir: values.dir!,
        asarPath: values.asar,
        zipPath: values.zip,
      });

  if (values.out) {
    const outPath = path.resolve(values.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  }

  const blockmapDiff = values["base-blockmap"] && values.blockmap
    ? diffBlockmaps(parseBlockmapFile(values["base-blockmap"]), parseBlockmapFile(values.blockmap))
    : null;

  const asarDiff = values["base-asar"] && values.asar
    ? measureAsarDiff(values["base-asar"], values.asar, blockmapDiff)
    : null;

  const diff = values.base
    ? diffDesktopSnapshots(readSnapshot(values.base), snapshot, {
        headFrontendDir: values.dir ? path.join(path.resolve(values.dir), "dist/frontend") : undefined,
        blockmapDiff,
        asarDiff,
      })
    : null;

  const budgets: DesktopRedlineBudgets = {
    ...(parsePositiveKb(values["max-main-kb"], "--max-main-kb") !== undefined
      ? { maxMainBundleBytes: parsePositiveKb(values["max-main-kb"], "--max-main-kb") }
      : {}),
    ...(parsePositiveKb(values["max-first-screen-gzip-kb"], "--max-first-screen-gzip-kb") !== undefined
      ? { maxFirstScreenGzipBytes: parsePositiveKb(values["max-first-screen-gzip-kb"], "--max-first-screen-gzip-kb") }
      : {}),
    ...(parseNonNegativeInt(values["max-changed-files"], "--max-changed-files") !== undefined
      ? { maxChangedFiles: parseNonNegativeInt(values["max-changed-files"], "--max-changed-files") }
      : {}),
    ...(parsePositiveKb(values["max-patch-kb"], "--max-patch-kb") !== undefined
      ? { maxPatchBytes: parsePositiveKb(values["max-patch-kb"], "--max-patch-kb") }
      : {}),
  };

  const verdict = checkDesktopMetrics(snapshot, diff, budgets, asarDiff);
  const report = {
    tool: "raft-perf desktop",
    schema: DESKTOP_METRICS_SCHEMA,
    snapshot,
    ...(diff ? { diff } : {}),
    ...(!diff && blockmapDiff ? { blockmapDiff } : {}),
    ...(!diff && asarDiff ? { asarDiff } : {}),
    verdict,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(
    `raft-perf desktop: main ${kib(snapshot.mainBundle.totalBytes)} (main-app ${kib(snapshot.mainBundle.mainAppBytes)}, preload ${kib(snapshot.mainBundle.preloadBytes)}), ` +
      `frontend ${snapshot.frontend.totalFiles} files (${kib(snapshot.frontend.totalRawBytes)} raw, first-screen ${kib(snapshot.frontend.firstScreenGzipBytes)} gzip, locales ${kib(snapshot.frontend.localesBytes)}), ` +
      `web-only residue ${kib(snapshot.frontend.webOnlyResidueBytes)}\n`,
  );
  if (snapshot.asar) {
    process.stderr.write(
      `  app.asar: ${kib(snapshot.asar.rawBytes)} raw, ${kib(snapshot.asar.zstdBytes)} zstd (${snapshot.asar.entryCount} entries)\n`,
    );
  }
  if (diff) {
    process.stderr.write(
      `  vs ${values.base}: mainChanged=${diff.mainChanged} (${signedKib(diff.mainTotalDeltaBytes)}), ` +
        `changed frontend ${diff.frontend.changedFiles}/${diff.frontend.totalFiles} files (${kib(diff.frontend.changedRawBytes)} raw` +
        `${diff.frontend.changedPayloadZstdBytes !== null ? `, ${kib(diff.frontend.changedPayloadZstdBytes)} zstd` : ""})\n`,
    );
  }
  if (blockmapDiff && !asarDiff) {
    process.stderr.write(
      `  blockmap diff: ${kib(blockmapDiff.blockmapDownloadBytes)} (${blockmapDiff.changedBlocks}/${blockmapDiff.totalBlocks} blocks)\n`,
    );
  }
  if (asarDiff) {
    process.stderr.write(
      `  asar diff: zstd patch ${kib(asarDiff.asarZstdPatchBytes)} (${asarDiff.patchGenMs}ms)` +
        `${asarDiff.blockmapDownloadBytes !== null ? `, blockmap ${kib(asarDiff.blockmapDownloadBytes)} (ratio ${asarDiff.patchVsBlockmapRatio})` : ""}\n`,
    );
  }
  if (!verdict.ok) {
    for (const c of verdict.checks.filter((x) => !x.ok)) {
      process.stderr.write(`  FAIL ${c.message}\n`);
    }
  }
  return values.check && !verdict.ok ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`raft-perf desktop: ${(error as Error).message}\n`);
    process.exitCode = 2;
  },
);
