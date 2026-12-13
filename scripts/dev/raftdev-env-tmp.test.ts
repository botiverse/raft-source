// The environment TMPDIR and cloudflared log path `./raftdev start` gives its
// services (the dir itself: raftdev-cache.ts / raftdev-cache.test.ts).
// Run: pnpm exec vitest run scripts/dev/raftdev-env-tmp.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";

import {
  cloudflaredLogPath,
  devHomeEnvAssign,
  prepareServiceTmpdir,
  runTmuxShellCommand,
  serviceSpawnEnv,
  tmuxSessionAgentEnvArgs,
  tmuxShellCommand,
  tmuxSupportsSessionEnv,
} from "./raftdev";

// #raft-architecture:#34: panes inherit the tmux SERVER's environment; the
// session's own SLOCK_AGENT_ID names the agent that started raftdev.
test("the tmux session names the calling agent (tmux 3.2+, a caller with an id)", () => {
  const agent = "5e4d3c2b-1a0f-4e9d-8c7b-6a5f4e3d2c1b";
  assert.deepEqual(tmuxSessionAgentEnvArgs({ SLOCK_AGENT_ID: agent }, "tmux 3.4\n"), ["-e", `SLOCK_AGENT_ID=${agent}`]);
  assert.deepEqual(tmuxSessionAgentEnvArgs({ SLOCK_AGENT_ID: agent }, "tmux 3.1c"), []);
  assert.deepEqual(tmuxSessionAgentEnvArgs({ SLOCK_AGENT_ID: agent }, ""), []);
  assert.deepEqual(tmuxSessionAgentEnvArgs({}, "tmux 3.4"), []);
  assert.deepEqual(tmuxSessionAgentEnvArgs({ SLOCK_AGENT_ID: "x; rm -rf /" }, "tmux 3.4"), []);
  assert.equal(tmuxSupportsSessionEnv("tmux next-3.5"), true);
  assert.equal(tmuxSupportsSessionEnv("tmux 3.2a"), true);
  assert.equal(tmuxSupportsSessionEnv("tmux master"), false);
});

test("tmux windows get the environment TMPDIR and compile cache exported", () => {
  const cmd = tmuxShellCommand("pnpm --filter @botiverse/raft-web dev", {
    NODE_COMPILE_CACHE: "/c/node-compile-cache",
    TMPDIR: "/c/env/0123abcd/tmp",
  }, "/bin/bash");
  assert.ok(cmd.startsWith("bash -lc "), cmd);
  assert.match(cmd, /export NODE_COMPILE_CACHE=\/c\/node-compile-cache; export TMPDIR=\/c\/env\/0123abcd\/tmp; pnpm --filter @botiverse\/raft-web dev; status=/);
  // TMPDIR precedes the command, so the command and its children inherit it.
  assert.ok(cmd.indexOf("export TMPDIR=") < cmd.indexOf("pnpm --filter"));
});

test("without an environment TMPDIR the window command is unchanged", () => {
  const cmd = tmuxShellCommand("run", { NODE_COMPILE_CACHE: undefined, TMPDIR: undefined }, "/bin/zsh");
  assert.equal(cmd, `bash -lc 'for v in $(compgen -e); do case "$v" in RAFT_*|SLOCK_*) [ "$v" = SLOCK_AGENT_ID ] || unset "$v";; esac; done; run; status=$?; echo; echo "[raftdev] command exited with status $status"; exec "/bin/zsh" -l'`);
});

// A raftdev run from a managed agent shell must not hand the host's Raft home
// or credentials to the dev processes: the daemon prefers RAFT_HOME over
// SLOCK_HOME and wrote agent workspaces into the host's real home.
test.skipIf(process.platform === "win32")("tmux windows drop inherited RAFT_*/SLOCK_* and name the dev home in both", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "raftdev-env-scrub-"));
  try {
    const devHome = path.join(scratch, ".slockdev", "demo", "home");
    const cmd = tmuxShellCommand(
      `${devHomeEnvAssign(devHome)} SLOCK_DAEMON_TRACE_UPLOAD_URL=http://localhost:1 env`,
      { NODE_COMPILE_CACHE: undefined, TMPDIR: undefined },
      "true",
    );
    const r = spawnSync("sh", ["-c", cmd], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        RAFT_HOME: "/host/.raft",
        SLOCK_HOME: "/host/.slock",
        RAFT_AGENT_TOKEN: "host-token",
        RAFT_SERVER_URL: "https://api.raft.build",
        SLOCK_SERVER_URL: "https://api.raft.build",
        RAFT_AGENT_ID: "host-agent",
        SLOCK_AGENT_ID: "5e4d3c2b-1a0f-4e9d-8c7b-6a5f4e3d2c1b",
        SLOCKDEV_HOME: "/keep/slockdev",
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const child = new Map(r.stdout.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    assert.equal(child.get("RAFT_HOME"), devHome);
    assert.equal(child.get("SLOCK_HOME"), devHome);
    for (const leaked of ["RAFT_AGENT_TOKEN", "RAFT_SERVER_URL", "SLOCK_SERVER_URL", "RAFT_AGENT_ID"]) {
      assert.equal(child.has(leaked), false, `${leaked} leaked into the window`);
    }
    // What raftdev sets itself, the session's agent id, and SLOCKDEV_* stay.
    assert.equal(child.get("SLOCK_DAEMON_TRACE_UPLOAD_URL"), "http://localhost:1");
    assert.equal(child.get("SLOCK_AGENT_ID"), "5e4d3c2b-1a0f-4e9d-8c7b-6a5f4e3d2c1b");
    assert.equal(child.get("SLOCKDEV_HOME"), "/keep/slockdev");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the cloudflared log goes to the environment dir, else the caller's temp dir", () => {
  assert.equal(cloudflaredLogPath("demo", "/c/env/0123abcd", "/tmp"), "/c/env/0123abcd/cloudflared.log");
  assert.equal(cloudflaredLogPath("demo", null, "/srv/tmp"), "/srv/tmp/slockdev-cf-demo.log");
});

test.skipIf(process.platform !== "linux")("start gives TMPDIR to the windows and cloudflared, never to its own env (the tmux server's)", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "raftdev-env-tmp-"));
  const before = { ...process.env };
  try {
    const envDir = prepareServiceTmpdir(
      { SLOCKDEV_DIR: "/w/.slockdev/demo" },
      { env: { RAFT_DEV_CACHE_DIR: scratch }, maxTmpdirBytes: Infinity, warn: () => {} },
    );
    const tmp = envDir?.tmpdir ?? assert.fail("no environment TMPDIR");
    assert.ok(tmp.startsWith(path.join(scratch, "env") + path.sep), tmp);
    // `tmux new-session` (sh) spawns with process.env, which may start the
    // user's tmux server: it must not carry this environment's TMPDIR.
    assert.deepEqual({ ...process.env }, before);
    // Every window exports it; cloudflared gets it in its spawn env.
    assert.match(runTmuxShellCommand("pnpm dev"), new RegExp(`export TMPDIR=${tmp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}; pnpm dev`));
    const base = { PATH: "/bin" };
    assert.deepEqual(serviceSpawnEnv(base, envDir), { PATH: "/bin", TMPDIR: tmp });
    assert.deepEqual(base, { PATH: "/bin" });
    assert.equal(serviceSpawnEnv(base, null), base);
  } finally {
    // Back to no environment dir for the rest of this module.
    prepareServiceTmpdir({ SLOCKDEV_DIR: "/w/.slockdev/demo" }, { env: { RAFT_DEV_CACHE: "0" }, warn: () => {} });
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.doesNotMatch(runTmuxShellCommand("pnpm dev"), /TMPDIR/);
});
