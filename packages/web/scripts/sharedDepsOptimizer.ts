// The web tests' Vitest deps optimizer. Two groups of packages are
// pre-bundled once per run instead of being loaded module by module in every
// isolated test file that reaches them:
//
// - the @botiverse/raft-shared root barrel (about 310 shared modules, plus
//   sync-core and the npm code they use), which is otherwise transformed and
//   evaluated by Vite one module at a time;
// - @botiverse/raft-ui (its root, `/wip` and `/cn` entries) and
//   @botiverse/hands-feedback-react, which Node otherwise loads as about 1,200
//   unbundled ESM files (raft-ui's dist plus @base-ui/react): about 0.55 s of
//   import per DOM test file, against about 50 ms for the bundle
//   (#triage:#787).
//
// Both lanes run in the `node` environment, which uses the `ssr` optimizer;
// the DOM lane is the one that reaches raft-ui, the unit lane mostly does
// not, and a lane only pays for an entry once per run. A linked workspace
// package is never optimized unless it is listed.
//
// One React: `optimizerExternals` stay out of every bundle (Vite marks an
// excluded name and its subpaths external), so the bundles import the same
// `react`, `react-dom`, `react/jsx-runtime` the tests and the app code do.
// The same goes for the libraries the app also imports directly and raft-ui
// builds on (@dnd-kit, whose DndContext the app and raft-ui share; lucide-react
// and ricons, kept as the one copy the app renders). Everything else raft-ui
// uses (@base-ui/react, foxact, ...) is bundled; the app never imports those
// itself. hands-feedback-react is listed because it imports raft-ui: left
// out, Node would load it a second raft-ui (and second @base-ui) whose
// contexts the bundled one cannot see. All the entries are built in one
// optimizer run, so modules they share (raft-ui's internals between `.`,
// `/wip` and hands-feedback-react) land in common chunks, one copy each.
//
// Mocks: only the listed entry specifiers are bundled. A vi.mock of a listed
// specifier (vi.mock("@botiverse/raft-shared"), vi.mock("@botiverse/raft-ui"),
// vi.mock("@botiverse/raft-ui/wip")) replaces that entry for the test file as
// before. Subpath entries of raft-shared (`@botiverse/raft-shared/src/...`)
// stay unbundled source, so a vi.mock of a subpath still reaches the code that
// imports that subpath. A vi.mock of a module inside a bundle (a shared
// submodule reached through the root barrel, or a raft-ui dist file, or
// @base-ui/react) does NOT reach code that imports it through the bundled
// entry: the bundle has its own copy. Mock the specifier the code under test
// imports.
//
// Freshness: Vite keys the bundle on the lockfile and the config, never on the
// source of a linked package (raft-ui and hands-feedback-react are npm
// packages: a version bump changes the lockfile), so an edit to packages/shared (or
// packages/sync-core, which the barrel re-exports) would leave a stale bundle
// in node_modules/.vite. The source fingerprint below goes into the optimizer
// config (as a comment appended to the bundle), so any change to those files
// rebuilds it on the next run. A watcher never re-bundles during its session,
// and its file graph holds the bundle rather than the shared files, so in
// watch mode the optimizer is off and an edited shared file reruns its tests
// as before. The same applies to `--changed`, `vitest related`,
// `--since-last-run`, and `--experimental.recordDependencies`: pre-bundling
// into `node_modules/.vite/deps_ssr/` hides shared source files from Vitest's
// static module graph (vitest-dev/vitest#11585) and runtime dependency cache,
// causing silent 0-affected false greens on packages/shared edits. With the
// optimizer off, raft-ui loads unbundled from Node as before.
//
// Concurrent runs: every web run (unit and DOM lanes alike) shares one cache
// directory. A run that starts after a shared edit deletes and rebuilds it
// (a few seconds), and a run already going in the same worktree can fail to load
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

/** Pre-bundled entries (see the header). */
export const optimizerEntries = [
  "@botiverse/raft-shared",
  "@botiverse/raft-ui",
  "@botiverse/raft-ui/wip",
  "@botiverse/raft-ui/cn",
  "@botiverse/hands-feedback-react",
];

/**
 * Kept external to every bundle, subpaths included (`react/jsx-runtime`,
 * `react-dom/client`, `@dnd-kit/core`): one instance shared with the tests and
 * the app code. Vitest adds `react` itself; restated here so the list is whole.
 */
export const optimizerExternals = ["react", "react-dom", "@dnd-kit", "lucide-react", "@botiverse/ricons"];

export type ModuleGraphSelectionTestConfig = {
  watch?: boolean | undefined;
  changed?: boolean | string | undefined;
  related?: string | readonly string[] | undefined;
  sinceLastRun?: boolean | string | undefined;
  experimental?: { recordDependencies?: boolean | undefined } | undefined;
};

/**
 * Whether Vitest's parsed `test` config selects tests through source module
 * paths (`changed`, `related`, `sinceLastRun`, `experimental.recordDependencies`).
 * When true, `sharedDepsOptimizer` must stay off so edits under `packages/shared`
 * and `packages/sync-core` are visible in the module graph and dependency cache.
 */
export function hasModuleGraphSelection(test: ModuleGraphSelectionTestConfig | undefined): boolean {
  if (!test) return false;
  const hasRelated = Array.isArray(test.related) ? test.related.length > 0 : Boolean(test.related);
  return Boolean(test.changed || hasRelated || test.sinceLastRun || test.experimental?.recordDependencies);
}

/**
 * `test.deps` for the web Vitest config: the optimizer above, or nothing in
 * watch mode or dependency-graph selection modes (`--changed`, `related`,
 * `--since-last-run`, `recordDependencies`).
 */
export function sharedDepsOptimizer({
  webRoot,
  watching,
  moduleGraphSelection = false,
}: {
  webRoot: string;
  watching: boolean;
  moduleGraphSelection?: boolean;
}) {
  if (watching || moduleGraphSelection) return {};
  const fingerprint = sharedSourceFingerprint(resolve(webRoot, ".."));
  return {
    optimizer: {
      ssr: {
        enabled: true,
        include: optimizerEntries,
        exclude: optimizerExternals,
        rolldownOptions: { output: { footer: `// @botiverse/raft-shared source fingerprint ${fingerprint}` } },
      },
    },
  };
}

/**
 * Vite plugin that attaches `sharedDepsOptimizer` after Vitest's
 * `vitest:config:cli` (`order: "pre"`) has merged parsed CLI options onto
 * `config.test`, and before `vitest:environments-module-runner`
 * (`order: "post"`) reads `config.test.deps.optimizer`.
 */
export function sharedDepsOptimizerPlugin({ webRoot, watching }: { webRoot: string; watching: boolean }) {
  return {
    name: "raft-web-shared-deps-optimizer",
    config(config: { test?: ModuleGraphSelectionTestConfig }) {
      const test = config.test;
      const isWatching = test?.watch === undefined ? watching : test.watch;
      const deps = sharedDepsOptimizer({
        webRoot,
        watching: isWatching,
        moduleGraphSelection: hasModuleGraphSelection(test),
      });
      return Object.keys(deps).length > 0 ? { test: { deps } } : undefined;
    },
  };
}
