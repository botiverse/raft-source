import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  checkDesktopMetrics,
  diffBlockmaps,
  diffDesktopSnapshots,
  isLocaleAssetPath,
  isWebOnlyResiduePath,
  measureAsarDiff,
  measureDesktopBuild,
  parseBlockmapFile,
} from "./desktopMetrics";

const BIN = fileURLToPath(new URL("../bin/raft-perf.mjs", import.meta.url));

function makeSyntheticDesktopDir(root: string, opts: {
  mainAppContent?: string;
  appShellContent?: string;
  includeResidue?: boolean;
} = {}) {
  const dist = path.join(root, "dist");
  const frontend = path.join(dist, "frontend");
  const assets = path.join(frontend, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "test-desktop", version: "1.34.0" }));
  writeFileSync(path.join(dist, "main.js"), "console.log('main');\n");
  writeFileSync(path.join(dist, "main-app.js"), opts.mainAppContent ?? "export const app = 'v1';\n".repeat(100));
  writeFileSync(path.join(dist, "app-preload.cjs"), "module.exports = {};\n");
  writeFileSync(
    path.join(frontend, "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/app-AbCd1234.css"><script type="module" src="/assets/app-shell.js"></script></head></html>',
  );
  writeFileSync(path.join(assets, "app-shell.js"), opts.appShellContent ?? "console.log('shell v1');\n".repeat(40));
  writeFileSync(path.join(assets, "vendor-react.js"), "export const React = {};\n".repeat(200));
  writeFileSync(path.join(assets, "app-AbCd1234.css"), "body { margin: 0; }\n");
  writeFileSync(path.join(assets, "zh-cn-first-AbCd1234.js"), "export default { hello: '你好' };\n");
  writeFileSync(path.join(assets, "en.js"), "export default { hello: 'Hello' };\n");
  if (opts.includeResidue) {
    writeFileSync(path.join(frontend, "sw.js"), "// web service worker\n");
    mkdirSync(path.join(frontend, "brand"), { recursive: true });
    writeFileSync(path.join(frontend, "brand/og-raft.png"), Buffer.alloc(128, 7));
  }
}

describe("desktopMetrics", () => {
  it("classifies locale chunks and web-only residue paths accurately", () => {
    expect(isLocaleAssetPath("assets/zh-cn-first-AbCd1234.js")).toBe(true);
    expect(isLocaleAssetPath("assets/en-rest-Xy98_abC.js")).toBe(true);
    expect(isLocaleAssetPath("assets/pt-br.js")).toBe(true);
    expect(isLocaleAssetPath("assets/app-shell.js")).toBe(false);

    expect(isWebOnlyResiduePath("sw.js")).toBe(true);
    expect(isWebOnlyResiduePath(".well-known/apple-app-site-association")).toBe(true);
    expect(isWebOnlyResiduePath("brand/og-raft.png")).toBe(true);
    expect(isWebOnlyResiduePath("assets/app-shell.js")).toBe(false);
  });

  it("measures main bundle, frontend first-screen/locales, and fails redline on web-only residue or main overrun", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-"));
    try {
      makeSyntheticDesktopDir(dir);
      const snap = measureDesktopBuild({ desktopDir: dir, takenAt: "2026-11-21T14:00:00.000Z" });
      expect(snap.schema).toBe("raft-perf/desktop-metrics@1");
      expect(snap.version).toBe("1.34.0");
      expect(snap.mainBundle.totalBytes).toBeGreaterThan(0);
      expect(snap.frontend.firstScreenFiles).toBe(2);
      expect(snap.frontend.localesFiles).toBe(2);
      expect(snap.frontend.localesBytes).toBeGreaterThan(0);
      expect(snap.frontend.webOnlyResidueBytes).toBe(0);

      expect(checkDesktopMetrics(snap, null).ok).toBe(true);
      expect(checkDesktopMetrics(snap, null, { maxMainBundleBytes: 100 }).ok).toBe(false);

      const dirtyDir = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-dirty-"));
      try {
        makeSyntheticDesktopDir(dirtyDir, { includeResidue: true });
        const dirty = measureDesktopBuild({ desktopDir: dirtyDir });
        expect(dirty.frontend.webOnlyResidueFiles).toEqual(["brand/og-raft.png", "sw.js"]);
        expect(dirty.frontend.webOnlyResidueBytes).toBeGreaterThan(0);
        const verdict = checkDesktopMetrics(dirty, null);
        expect(verdict.ok).toBe(false);
        expect(verdict.checks.find((c) => c.metric === "web_only_residue_bytes")?.ok).toBe(false);
      } finally {
        rmSync(dirtyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("diffs two desktop builds to distinguish pure-frontend releases from main changes", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-base-"));
    const headDir = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-head-"));
    try {
      makeSyntheticDesktopDir(baseDir);
      makeSyntheticDesktopDir(headDir, { appShellContent: "console.log('shell v2 with fix');\n".repeat(40) });
      const baseSnap = measureDesktopBuild({ desktopDir: baseDir, takenAt: "2026-11-20T00:00:00.000Z" });
      const headSnap = measureDesktopBuild({ desktopDir: headDir, takenAt: "2026-11-21T00:00:00.000Z" });

      const diff = diffDesktopSnapshots(baseSnap, headSnap, {
        headFrontendDir: path.join(headDir, "dist/frontend"),
      });
      expect(diff.mainChanged).toBe(false);
      expect(diff.mainChangedFiles).toEqual([]);
      expect(diff.frontend.changedFiles).toBe(1);
      expect(diff.frontend.unchangedFiles).toBe(headSnap.frontend.totalFiles - 1);
      expect(diff.frontend.topChangedFiles[0]?.path).toBe("assets/app-shell.js");
      expect(diff.frontend.changedPayloadZstdBytes).not.toBeNull();
      expect(diff.frontend.changedPayloadZstdBytes!).toBeGreaterThan(0);

      // Now mutate main-app.js -> mainChanged flips true
      makeSyntheticDesktopDir(headDir, {
        mainAppContent: "export const app = 'v2';\n".repeat(100),
        appShellContent: "console.log('shell v2 with fix');\n".repeat(40),
      });
      const headSnap2 = measureDesktopBuild({ desktopDir: headDir });
      const diff2 = diffDesktopSnapshots(baseSnap, headSnap2);
      expect(diff2.mainChanged).toBe(true);
      expect(diff2.mainChangedFiles).toEqual(["main-app.js"]);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(headDir, { recursive: true, force: true });
    }
  });

  it("computes exact blockmap diff from real gzipped .blockmap files and Node-native zstd dictionary patch", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "raft-perf-asar-diff-"));
    try {
      const baseBmPath = path.join(dir, "base.zip.blockmap");
      const headBmPath = path.join(dir, "head.zip.blockmap");
      writeFileSync(
        baseBmPath,
        gzipSync(JSON.stringify({
          version: "2",
          files: [{ name: "file", offset: 0, checksums: ["aaa", "bbb", "ccc"], sizes: [40_000, 65_536, 50_000] }],
        })),
      );
      // Block "bbb" stays unchanged even though a new block shifted its offset; "ccc" changed to "ddd"
      writeFileSync(
        headBmPath,
        gzipSync(JSON.stringify({
          version: "2",
          files: [{ name: "file", offset: 0, checksums: ["aaa", "new", "bbb", "ddd"], sizes: [40_000, 12_345, 65_536, 51_000] }],
        })),
      );

      const bmDiff = diffBlockmaps(parseBlockmapFile(baseBmPath), parseBlockmapFile(headBmPath));
      expect(bmDiff.totalBlocks).toBe(4);
      expect(bmDiff.changedBlocks).toBe(2);
      expect(bmDiff.blockmapDownloadBytes).toBe(12_345 + 51_000);

      const baseBuf = Buffer.alloc(192 * 1024, 0x41);
      for (let i = 0; i < baseBuf.length; i += 73) baseBuf[i] = i & 0xff;
      const headBuf = Buffer.from(baseBuf);
      // Insert shifted content / edit 16 bytes in the middle -> Node-native zstd dictionary patch stays tiny
      headBuf.write("patch-edit-v2!!", 70 * 1024);

      const basePath = path.join(dir, "base.asar");
      const headPath = path.join(dir, "head.asar");
      writeFileSync(basePath, baseBuf);
      writeFileSync(headPath, headBuf);

      // Without blockmaps -> blockmapDownloadBytes & ratio are null (never estimated)
      const asarOnly = measureAsarDiff(basePath, headPath, null);
      expect(asarOnly.blockmapDownloadBytes).toBeNull();
      expect(asarOnly.patchVsBlockmapRatio).toBeNull();
      expect(asarOnly.asarZstdPatchBytes).toBeLessThan(1024);
      expect(asarOnly.patchGenMs).toBeGreaterThanOrEqual(0);

      // With real blockmaps -> exact ratio computed
      const asarWithBm = measureAsarDiff(basePath, headPath, bmDiff);
      expect(asarWithBm.blockmapDownloadBytes).toBe(12_345 + 51_000);
      expect(asarWithBm.patchVsBlockmapRatio).not.toBeNull();
      expect(asarWithBm.patchVsBlockmapRatio!).toBeLessThan(0.05);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end via raft-perf desktop CLI with --out, --base, --base-blockmap/--blockmap, and --check", () => {
    const work = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-cli-"));
    try {
      const appDir = path.join(work, "app");
      const snapFile = path.join(work, "base.json");
      const baseBm = path.join(work, "v1.blockmap");
      const headBm = path.join(work, "v2.blockmap");
      writeFileSync(baseBm, gzipSync(JSON.stringify({ version: "2", files: [{ checksums: ["h1", "h2"], sizes: [10_000, 20_000] }] })));
      writeFileSync(headBm, gzipSync(JSON.stringify({ version: "2", files: [{ checksums: ["h1", "h3"], sizes: [10_000, 25_000] }] })));
      makeSyntheticDesktopDir(appDir);

      const out1 = execFileSync(process.execPath, [BIN, "desktop", "--dir", appDir, "--out", snapFile, "--check"], {
        encoding: "utf8",
      });
      const r1 = JSON.parse(out1) as { verdict: { ok: boolean }; snapshot: { mainBundle: { totalBytes: number } } };
      expect(r1.verdict.ok).toBe(true);
      expect(r1.snapshot.mainBundle.totalBytes).toBeGreaterThan(0);

      // Re-run with --base + --base-blockmap/--blockmap -> 0 changed files & exact 25,000 blockmap bytes
      const out2 = execFileSync(
        process.execPath,
        [BIN, "desktop", "--dir", appDir, "--base", snapFile, "--base-blockmap", baseBm, "--blockmap", headBm, "--check", "--max-changed-files", "0"],
        { encoding: "utf8" },
      );
      const r2 = JSON.parse(out2) as {
        diff: { mainChanged: boolean; frontend: { changedFiles: number }; blockmapDiff: { blockmapDownloadBytes: number } };
        verdict: { ok: boolean };
      };
      expect(r2.verdict.ok).toBe(true);
      expect(r2.diff.mainChanged).toBe(false);
      expect(r2.diff.frontend.changedFiles).toBe(0);
      expect(r2.diff.blockmapDiff.blockmapDownloadBytes).toBe(25_000);

      // Add web-only residue -> --check exits 1
      makeSyntheticDesktopDir(appDir, { includeResidue: true });
      let status = 0;
      try {
        execFileSync(process.execPath, [BIN, "desktop", "--dir", appDir, "--check"], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        status = (err as { status?: number }).status ?? 2;
      }
      expect(status).toBe(1);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
