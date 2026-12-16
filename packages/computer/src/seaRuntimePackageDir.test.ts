import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSeaRuntimePackageDir } from "./service";

test("ensureSeaRuntimePackageDir: sets PI_PACKAGE_DIR for SEA core import and clears it on restore", async () => {
  const raftHome = await mkdtemp(join(tmpdir(), "raft-sea-pi-pkg-"));
  try {
    const env: NodeJS.ProcessEnv = {};
    const restore = await ensureSeaRuntimePackageDir({ isSea: true, env, raftHome });
    const expectedDir = join(raftHome, "runtime-pkg");
    assert.equal(env.PI_PACKAGE_DIR, expectedDir);
    const pkg = JSON.parse(await readFile(join(expectedDir, "package.json"), "utf8")) as {
      name: string;
      version: string;
    };
    assert.equal(pkg.name, "raft-computer-sea-runtime");
    assert.ok(pkg.version.length > 0);

    restore();
    assert.equal("PI_PACKAGE_DIR" in env, false);
  } finally {
    await rm(raftHome, { recursive: true, force: true });
  }
});

test("ensureSeaRuntimePackageDir: no-op for non-SEA or when PI_PACKAGE_DIR is already set", async () => {
  const raftHome = await mkdtemp(join(tmpdir(), "raft-sea-pi-pkg-noop-"));
  try {
    const nonSeaEnv: NodeJS.ProcessEnv = {};
    const restoreNonSea = await ensureSeaRuntimePackageDir({ isSea: false, env: nonSeaEnv, raftHome });
    assert.equal("PI_PACKAGE_DIR" in nonSeaEnv, false);
    restoreNonSea();
    assert.equal("PI_PACKAGE_DIR" in nonSeaEnv, false);

    const presetEnv: NodeJS.ProcessEnv = { PI_PACKAGE_DIR: "/nix/store/custom-pi" };
    const restorePreset = await ensureSeaRuntimePackageDir({ isSea: true, env: presetEnv, raftHome });
    assert.equal(presetEnv.PI_PACKAGE_DIR, "/nix/store/custom-pi");
    restorePreset();
    assert.equal(presetEnv.PI_PACKAGE_DIR, "/nix/store/custom-pi");
  } finally {
    await rm(raftHome, { recursive: true, force: true });
  }
});
