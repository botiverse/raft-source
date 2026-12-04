import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundledPackageDirs, sharedDepsOptimizer, sharedSourceFingerprint } from "../scripts/sharedDepsOptimizer";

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

test("watch mode leaves the optimizer off; a run carries the fingerprint", () => {
  const webRoot = path.resolve(__dirname, "..");
  assert.deepEqual(sharedDepsOptimizer({ webRoot, watching: true }), {});
  const fingerprint = sharedSourceFingerprint(path.resolve(webRoot, ".."));
  assert.deepEqual(sharedDepsOptimizer({ webRoot, watching: false }), {
    optimizer: {
      ssr: {
        enabled: true,
        include: ["@botiverse/raft-shared"],
        rolldownOptions: { output: { footer: `// @botiverse/raft-shared source fingerprint ${fingerprint}` } },
      },
    },
  });
});
