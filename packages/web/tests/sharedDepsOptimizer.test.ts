import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVitest } from "vitest/node";
import {
  bundledPackageDirs,
  hasModuleGraphSelection,
  optimizerEntries,
  optimizerExternals,
  sharedDepsOptimizer,
  sharedDepsOptimizerPlugin,
  sharedSourceFingerprint,
} from "../scripts/sharedDepsOptimizer";

// The pre-bundled raft-shared is only as fresh as its fingerprint: Vite never
// looks at a linked package's source (scripts/sharedDepsOptimizer.ts).
function fakePackages(): string {
  const root = mkdtempSync(path.join(tmpdir(), "shared-deps-optimizer-"));
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write("shared/package.json", JSON.stringify({ name: "@x/shared", dependencies: { "@x/core": "workspace:*", zod: "^4" } }));
  write("shared/src/index.ts", "export const a = 1;\n");
  write("shared/node_modules/dep/index.js", "module.exports = 1;\n");
  write("core/package.json", JSON.stringify({ name: "@x/core" }));
  write("core/src/index.ts", "export const b = 1;\n");
  write("web/package.json", JSON.stringify({ name: "@x/web", dependencies: { "@x/shared": "workspace:*" } }));
  write("web/src/index.ts", "export const c = 1;\n");
  return root;
}

test("the bundled packages are shared and its workspace dependencies", () => {
  const root = fakePackages();
  try {
    assert.deepEqual(bundledPackageDirs(root), ["shared", "core"]);
    assert.deepEqual(bundledPackageDirs(path.resolve(__dirname, "../..")), ["shared", "sync-core"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the fingerprint changes with bundled source and ignores everything else", () => {
  const root = fakePackages();
  try {
    const before = sharedSourceFingerprint(root);
    assert.equal(sharedSourceFingerprint(root), before, "stable");

    writeFileSync(path.join(root, "web/src/index.ts"), "export const c = 2;\n");
    writeFileSync(path.join(root, "shared/node_modules/dep/index.js"), "module.exports = 2;\n");
    assert.equal(sharedSourceFingerprint(root), before, "web and node_modules are not in the bundle");

    writeFileSync(path.join(root, "core/src/index.ts"), "export const b = 22;\n");
    const afterCore = sharedSourceFingerprint(root);
    assert.notEqual(afterCore, before, "a workspace dependency edit");

    // Same size, new mtime: what an editor or a checkout does.
    writeFileSync(path.join(root, "shared/src/index.ts"), "export const a = 2;\n");
    utimesSync(path.join(root, "shared/src/index.ts"), new Date(), new Date(Date.now() + 5_000));
    assert.notEqual(sharedSourceFingerprint(root), afterCore, "a shared edit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch mode and module-graph selection leave the optimizer off; a normal run carries the fingerprint", () => {
  const webRoot = path.resolve(__dirname, "..");
  assert.deepEqual(sharedDepsOptimizer({ webRoot, watching: true }), {});
  assert.deepEqual(sharedDepsOptimizer({ webRoot, watching: false, moduleGraphSelection: true }), {});
  const fingerprint = sharedSourceFingerprint(path.resolve(webRoot, ".."));
  assert.deepEqual(sharedDepsOptimizer({ webRoot, watching: false }), {
    optimizer: {
      ssr: {
        enabled: true,
        include: optimizerEntries,
        exclude: optimizerExternals,
        rolldownOptions: { output: { footer: `// @botiverse/raft-shared source fingerprint ${fingerprint}` } },
      },
    },
  });
});

test("hasModuleGraphSelection and sharedDepsOptimizerPlugin read Vitest's parsed test config", () => {
  const webRoot = path.resolve(__dirname, "..");
  assert.equal(hasModuleGraphSelection(undefined), false);
  assert.equal(hasModuleGraphSelection({}), false);
  assert.equal(hasModuleGraphSelection({ changed: false, related: [], sinceLastRun: false }), false);
  assert.equal(hasModuleGraphSelection({ experimental: { recordDependencies: false } }), false);
  assert.equal(hasModuleGraphSelection({ changed: true }), true);
  assert.equal(hasModuleGraphSelection({ changed: "origin/staging" }), true);
  assert.equal(hasModuleGraphSelection({ related: "../shared/src/handleScript.ts" }), true);
  assert.equal(hasModuleGraphSelection({ related: ["../shared/src/handleScript.ts"] }), true);
  assert.equal(hasModuleGraphSelection({ sinceLastRun: true }), true);
  assert.equal(hasModuleGraphSelection({ experimental: { recordDependencies: true } }), true);

  const plugin = sharedDepsOptimizerPlugin({ webRoot, watching: false });
  assert.equal(plugin.config({ test: { watch: true } }), undefined);
  assert.equal(plugin.config({ test: { watch: false, changed: true } }), undefined);
  assert.equal(plugin.config({ test: { watch: false, related: ["../shared/src/handleScript.ts"] } }), undefined);
  assert.equal(plugin.config({ test: { watch: false, sinceLastRun: true } }), undefined);
  assert.equal(plugin.config({ test: { watch: false, experimental: { recordDependencies: true } } }), undefined);

  const normal = plugin.config({ test: { watch: false } });
  assert.equal(normal?.test?.deps?.optimizer?.ssr?.enabled, true);
  assert.deepEqual(normal?.test?.deps?.optimizer?.ssr?.include, optimizerEntries);
});

test("the raft-ui bundles leave React and the app's own copies of shared libraries external", () => {
  // One React: a bundled react / react-dom would give raft-ui hooks and
  // contexts a second instance (invalid hook call, missing providers).
  assert.ok(optimizerEntries.includes("@botiverse/raft-ui"));
  for (const name of ["react", "react-dom", "@dnd-kit", "lucide-react"]) {
    assert.ok(optimizerExternals.includes(name), `${name} must stay external`);
  }
  for (const entry of optimizerEntries) {
    assert.ok(
      !optimizerExternals.some((external) => entry === external || entry.startsWith(`${external}/`)),
      `${entry} is both bundled and external`,
    );
  }
});

test("packages/web/vitest.config.ts enables the optimizer on normal runs and disables it under Vitest selection modes", async () => {
  const webRoot = path.resolve(__dirname, "..");
  const configPath = path.resolve(webRoot, "vitest.config.ts");
  const prevNoSlot = process.env.RAFT_TEST_NO_SLOT;
  const prevNoLog = process.env.RAFT_TEST_NO_RUN_LOG;
  process.env.RAFT_TEST_NO_SLOT = "1";
  process.env.RAFT_TEST_NO_RUN_LOG = "1";
  try {
    const resolveOptimizer = async (cliOptions: Parameters<typeof createVitest>[1]) => {
      const ctx = await createVitest("test", { config: configPath, ...cliOptions });
      try {
        return {
          enabled: ctx.config.deps?.optimizer?.ssr?.enabled ?? false,
          include: ctx.vite.config.environments.ssr.optimizeDeps.include ?? [],
          exclude: ctx.vite.config.environments.ssr.optimizeDeps.exclude ?? [],
        };
      } finally {
        await ctx.close();
      }
    };

    const normal = await resolveOptimizer({ watch: false });
    assert.equal(normal.enabled, true);
    assert.deepEqual(normal.include, optimizerEntries);
    for (const name of ["react", "react-dom"]) assert.ok(normal.exclude.includes(name), `${name} must stay external`);

    for (const [label, opts] of [
      ["--changed", { watch: false, changed: true }],
      ["related", { watch: false, related: ["../shared/src/handleScript.ts"] }],
      ["--since-last-run", { watch: false, sinceLastRun: true }],
      ["--experimental.recordDependencies", { watch: false, experimental: { recordDependencies: true } }],
      ["watch", { watch: true }],
    ] as const) {
      const resolved = await resolveOptimizer(opts);
      assert.equal(resolved.enabled, false, `${label} must disable deps.optimizer.ssr`);
      assert.deepEqual(resolved.include, [], `${label} must not pre-bundle anything`);
    }
  } finally {
    if (prevNoSlot === undefined) delete process.env.RAFT_TEST_NO_SLOT;
    else process.env.RAFT_TEST_NO_SLOT = prevNoSlot;
    if (prevNoLog === undefined) delete process.env.RAFT_TEST_NO_RUN_LOG;
    else process.env.RAFT_TEST_NO_RUN_LOG = prevNoLog;
  }
});

test("vitest related with pre-subcommand flags finds affected web tests for packages/shared edits", () => {
  const webRoot = path.resolve(__dirname, "..");
  const pkgPath = createRequire(import.meta.url).resolve("vitest/package.json");
  const cli = path.resolve(path.dirname(pkgPath), JSON.parse(readFileSync(pkgPath, "utf8")).bin.vitest);
  const result = spawnSync(
    process.execPath,
    [cli, "--reporter", "dot", "related", "../shared/src/handleScript.ts", "--run", "--passWithNoTests"],
    {
      cwd: webRoot,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        RAFT_WEB_TEST_INCLUDE: JSON.stringify(["tests/accountSignupSurvey.test.ts"]),
        RAFT_TEST_NO_SLOT: "1",
        RAFT_TEST_NO_RUN_LOG: "1",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    },
  );
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, /Affected\s+1 of 1 test files/, output);
});
