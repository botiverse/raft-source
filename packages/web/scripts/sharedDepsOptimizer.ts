// The web tests' Vitest deps optimizer: the @botiverse/raft-shared root barrel
// (about 310 shared modules, plus sync-core and the npm code they use) is
// pre-bundled once per run instead of being transformed and evaluated module
// by module in every isolated test file that reaches it. Both lanes run in the `node` environment, which
// uses the `ssr` optimizer. A linked workspace package is never optimized
// unless it is listed.
//
// Mocks: only the root entry is listed. Subpath entries
// (`@botiverse/raft-shared/src/...`) stay unbundled source, so a vi.mock of a
// subpath still reaches the code that imports that subpath, and
// vi.mock("@botiverse/raft-shared") still replaces the whole barrel. A vi.mock
// of a shared submodule does NOT reach code that imports it through the root
// barrel: the bundle has its own copy. Mock the specifier the code under test
// imports.
//
// Freshness: Vite keys the bundle on the lockfile and the config, never on the
// source of a linked package, so an edit to packages/shared (or
// packages/sync-core, which the barrel re-exports) would leave a stale bundle
// in node_modules/.vite. The source fingerprint below goes into the optimizer
// config (as a comment appended to the bundle), so any change to those files
// rebuilds it on the next run. A watcher never re-bundles during its session,
// and its file graph holds the bundle rather than the shared files, so in
// watch mode the optimizer is off and an edited shared file reruns its tests
// as before.
//
// Concurrent runs: every web run (unit and DOM lanes alike) shares one cache
// directory. A run that starts after a shared edit deletes and rebuilds it
// (about 2 s), and a run already going in the same worktree can fail to load
// the bundle meanwhile; rerun it. CI runs one Vitest process per runner.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Directories of the workspace packages whose source ends up in the bundle:
 * shared and every `workspace:` dependency of it (today raft-sync-core).
 */
export function bundledPackageDirs(packagesDir: string): string[] {
  const manifest = (dir: string) => JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
  const byName = new Map<string, string>();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      byName.set(manifest(entry.name).name, entry.name);
    } catch {
      // Not a package.
    }
  }
  const dependencies: Record<string, string> = manifest("shared").dependencies ?? {};
  const workspace = Object.entries(dependencies)
    .filter(([, version]) => version.startsWith("workspace:"))
    .map(([name]) => byName.get(name))
    .filter((dir): dir is string => dir !== undefined);
  return ["shared", ...workspace.sort()];
}

/** Path, size and mtime of every file of the bundled workspace packages, hashed. */
export function sharedSourceFingerprint(packagesDir: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const stat = statSync(path);
        hash.update(`${relative(packagesDir, path)}\0${stat.size}\0${stat.mtimeMs}\n`);
      }
    }
  };
  for (const name of bundledPackageDirs(packagesDir)) walk(resolve(packagesDir, name));
  return hash.digest("hex").slice(0, 16);
}

/** `test.deps` for the web Vitest config: the optimizer above, or nothing in watch mode. */
export function sharedDepsOptimizer({ webRoot, watching }: { webRoot: string; watching: boolean }) {
  if (watching) return {};
  const fingerprint = sharedSourceFingerprint(resolve(webRoot, ".."));
  return {
    optimizer: {
      ssr: {
        enabled: true,
        include: ["@botiverse/raft-shared"],
        rolldownOptions: { output: { footer: `// @botiverse/raft-shared source fingerprint ${fingerprint}` } },
      },
    },
  };
}
