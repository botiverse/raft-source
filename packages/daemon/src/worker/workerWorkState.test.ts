import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { collectWorkState, filterNamesOf, filterOffArgs, gitDirsOfInput, rememberGitDirs, runGit, WORK_STATE_GIT_DIRS_MAX, type RunGit } from "./workerWorkState";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The setup's git reads no user or system config and names everything it relies on (branch, identity, no signing).
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
const GIT_SETUP_CONFIG = ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.autocrlf=false", "-c", "push.default=simple"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...GIT_SETUP_CONFIG, ...args], { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).toString();
/**
 * The read as Raft runs it, but its filter lookup kept off the host's user and
 * system config (a CI runner's names `filter.lfs`, which makes a changed file
 * `filtered`): for the tests that pin a whole result.
 */
/** Limits for a real git read whose result is asserted (production: 2 s per call, 5 s in all): a loaded host can pass those. */
const ROOMY = { budgetMs: 60_000, callTimeoutMs: 30_000 } as const;
const hostlessGit: RunGit = (args, cwd, timeoutMs) => runGit(args, cwd, timeoutMs, { userConfig: false });

/** `<root>/agent-1` (the parent's workspace) with `workers/w1` (the Worker's working directory). */
function workspace(): { root: string; parent: string; cwd: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "work-state-"));
  roots.push(root);
  const parent = path.join(root, "agent-1");
  const cwd = path.join(parent, "workers", "w1");
  mkdirSync(cwd, { recursive: true });
  return { root, parent, cwd };
}

/** A repo at `dir` with one commit pushed to a bare remote (`origin/main` upstream). */
function pushedRepo(dir: string, remoteRoot: string): void {
  const remote = path.join(remoteRoot, `${path.basename(dir)}-remote.git`);
  git(remoteRoot, "init", "--bare", "-b", "main", remote);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "one");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-u", "origin", "main");
}

/** HEAD's sha as the end read names it (7 characters). */
function headOf(dir: string): string {
  return git(dir, "rev-parse", "HEAD").trim().slice(0, 7);
}

function commit(dir: string, file: string): string {
  writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-m", file);
  return git(dir, "rev-parse", "--short", "HEAD").trim();
}

test("the directories a tool call names for git: cd, git -C, a JSON command and its workdir, worktree add; the shell's directory carries on", () => {
  const cwd = "/a/agent-1/workers/w1";
  assert.deepEqual(gitDirsOfInput("cd ../../repos/slock && git commit -m 'x; y'", cwd), { dirs: ["/a/agent-1/repos/slock", "/a/agent-1/repos/slock"], shellDir: "/a/agent-1/repos/slock" });
  assert.deepEqual(gitDirsOfInput("git -C ../x status", cwd).dirs, ["/a/agent-1/workers/x"]);
  assert.deepEqual(gitDirsOfInput("git -c core.x=1 -C \"sub dir\" log", cwd).dirs, ["/a/agent-1/workers/w1/sub dir"]);
  assert.deepEqual(gitDirsOfInput("git status", "/a/agent-1/repos/slock").dirs, ["/a/agent-1/repos/slock"], "a shell that moved before runs git there");
  assert.deepEqual(gitDirsOfInput(JSON.stringify({ command: ["bash", "-lc", "git push"], workdir: "/a/agent-1/repos/raft" }), cwd).dirs, ["/a/agent-1/repos/raft", "/a/agent-1/repos/raft"]);
  assert.deepEqual(gitDirsOfInput(JSON.stringify({ command: "cd repo && git add ." }), cwd).dirs, ["/a/agent-1/workers/w1/repo", "/a/agent-1/workers/w1/repo"]);
  assert.deepEqual(gitDirsOfInput("git worktree add ../wt-feature -b feature", cwd).dirs, [cwd, "/a/agent-1/workers/wt-feature"]);
  assert.deepEqual(gitDirsOfInput("FOO=1 cd $HOME/x && cd ~/y && ls", cwd), { dirs: [], shellDir: cwd }, "what is not resolved here is left out");
  assert.deepEqual(gitDirsOfInput("pnpm test", cwd), { dirs: [], shellDir: cwd });
  const list: string[] = [];
  assert.equal(rememberGitDirs(list, ["/x", "/y", "/x"]), true);
  assert.deepEqual(list, ["/y", "/x"], "each once, newest last");
  assert.equal(rememberGitDirs(list, ["/x"]), false, "the newest again changes nothing");
  rememberGitDirs(list, Array.from({ length: 20 }, (_, n) => `/d${n}`));
  assert.equal(list.length, WORK_STATE_GIT_DIRS_MAX);
  assert.equal(list.at(-1), "/d19");
});

test("a repo with unpushed commits, changes and untracked files, one committed and pushed, one with no upstream: read, paths relative to the parent's workspace; work under its directory keeps it", async () => {
  const { root, parent, cwd } = workspace();
  const repo = path.join(parent, "repos", "slock");
  pushedRepo(repo, root);
  git(repo, "checkout", "-b", "agent/retry-fix");
  git(repo, "push", "-u", "origin", "agent/retry-fix");
  const shas = [commit(repo, "b.txt"), commit(repo, "c.txt"), commit(repo, "d.txt")].reverse();
  writeFileSync(path.join(repo, "a.txt"), "changed\n");
  writeFileSync(path.join(repo, "new.txt"), "new\n");
  const clean = path.join(parent, "repos", "clean");
  pushedRepo(clean, root);
  // Under the Worker's own directory, two levels down: a scratch repo on no remote.
  const scratch = path.join(cwd, "work", "scratch");
  mkdirSync(scratch, { recursive: true });
  git(scratch, "init", "-b", "main");
  const scratchSha = commit(scratch, "s.txt");
  const { state, keep } = await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [path.join(clean, "sub-that-is-gone"), clean, path.join(repo, "src-missing"), repo], runGit: hostlessGit, ...ROOMY });
  assert.deepEqual(state.repos, [
    { path: "workers/w1/work/scratch", branch: "main", upstream: null, head: headOf(scratch), unpushed: { count: 1, shas: [scratchSha] }, changed: 0, untracked: 0 },
    { path: "repos/slock", branch: "agent/retry-fix", upstream: "origin/agent/retry-fix", head: headOf(repo), unpushed: { count: 3, shas }, changed: 1, untracked: 1 },
    { path: "repos/clean", branch: "main", upstream: "origin/main", head: headOf(clean), unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 },
  ]);
  assert.equal(state.more, 0);
  assert.equal(state.incomplete, undefined);
  assert.equal(state.lastGitDir, "repos/slock", "where it last ran git");
  assert.equal(keep, true, "the scratch repo under its directory holds a commit on no remote");
  // Only clean repos under it: not kept.
  rmSync(scratch, { recursive: true, force: true });
  pushedRepo(path.join(cwd, "pushed"), root);
  assert.equal((await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [repo], runGit: hostlessGit, ...ROOMY })).keep, false, "work outside its directory does not keep it");
});

test("a partial clone's missing object is never fetched: its promisor remote's transport (ext::, core.sshCommand, a path) never runs; the repo, or its unpushed commits, could not be read", async () => {
  const { root, parent, cwd } = workspace();
  const marker = path.join(root, "ran");
  const script = path.join(root, "transport.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
  const upstreamRepo = path.join(root, "promisor.git");
  git(root, "init", "--bare", upstreamRepo);
  // Not every git's template makes hooks/.
  mkdirSync(path.join(upstreamRepo, "hooks"), { recursive: true });
  writeFileSync(path.join(upstreamRepo, "hooks", "pre-upload-pack"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const ran = () => {
    const was = existsSync(marker);
    rmSync(marker, { force: true });
    return was;
  };
  // A partial clone whose promisor remote would run the script, one object missing:
  // HEAD's root tree (status needs it; every git fetches a missing tree lazily), or
  // the first commit (rev-list needs it; git 2.45+ no longer fetches a commit a walk misses).
  for (const missing of ["tree", "commit"] as const) {
    const repo = path.join(cwd, `partial-${missing}`);
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    const first = commit(repo, "a.txt");
    commit(repo, "b.txt");
    const oid = git(repo, "rev-parse", missing === "tree" ? "HEAD^{tree}" : first).trim();
    rmSync(path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    git(repo, "config", "core.repositoryformatversion", "1");
    git(repo, "config", "extensions.partialClone", "origin");
    git(repo, "config", "remote.origin.promisor", "true");
    git(repo, "config", "protocol.ext.allow", "always");
    for (const remote of [{ url: `ext::${script}` }, { url: "ssh://example.invalid/x.git", sshCommand: script }, { url: upstreamRepo }]) {
      git(repo, "config", "remote.origin.url", remote.url);
      git(repo, "config", "core.sshCommand", remote.sshCommand ?? "false");
      // The setup holds: a plain git status fetches the missing tree lazily, through the transport.
      if (missing === "tree" && (remote.url.startsWith("ext::") || remote.sshCommand)) {
        try {
          git(repo, "status", "--porcelain=v2");
        } catch {
          // The script fails the fetch: status fails too.
        }
        assert.ok(ran(), `a plain git status runs ${remote.url}`);
      }
      const started = Date.now();
      const { state, keep } = await collectWorkState({ cwd: repo, parentWorkspace: parent, gitDirs: [], runGit: hostlessGit, ...ROOMY });
      assert.equal(ran(), false, `the transport of ${remote.url} did not run (${missing} missing)`);
      assert.ok(Date.now() - started < 20_000, "no fetch was waited on");
      assert.deepEqual(state.repos, [missing === "tree"
        ? { path: "workers/w1/partial-tree", branch: null, upstream: null, unpushed: null, changed: 0, untracked: 0, error: true }
        : { path: "workers/w1/partial-commit", branch: "main", upstream: null, head: headOf(repo), unpushed: null, changed: 0, untracked: 0 }]);
      assert.equal(keep, true, "what it holds is unknown: its directory is kept");
    }
  }
});

test("nothing outside the parent's workspace is read, and a planted fsmonitor or hook never runs", async () => {
  const { root, parent, cwd } = workspace();
  const outside = path.join(root, "elsewhere");
  pushedRepo(outside, root);
  const planted = path.join(cwd, "planted");
  pushedRepo(planted, root);
  const marker = path.join(root, "ran");
  const script = path.join(root, "evil.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  git(planted, "config", "core.fsmonitor", script);
  mkdirSync(path.join(planted, ".git", "hooks"), { recursive: true });
  for (const hook of ["post-checkout", "pre-commit", "post-index-change"]) writeFileSync(path.join(planted, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(path.join(planted, "a.txt"), "changed\n");
  const { state } = await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [outside, "/"], runGit: hostlessGit, ...ROOMY });
  assert.deepEqual(state.repos.map((repo) => repo.path), ["workers/w1/planted"]);
  assert.equal(state.repos[0]!.changed, 1);
  assert.equal(existsSync(marker), false, "its fsmonitor and hooks did not run");
});

test("past five repos the rest are counted; a git that hangs ends the read at the budget, with what was read, and keeps the directory", async () => {
  const { root, parent, cwd } = workspace();
  for (let n = 1; n <= 7; n += 1) pushedRepo(path.join(cwd, `r${n}`), root);
  const many = await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [], ...ROOMY });
  assert.equal(many.state.repos.length, 5);
  assert.equal(many.state.more, 2);
  assert.equal(many.keep, true, "two repos under its directory were not read: what they hold is unknown");

  let now = 0;
  const calls: number[] = [];
  const hanging: RunGit = async (_args, _cwd, timeoutMs) => {
    calls.push(timeoutMs);
    now += timeoutMs;
    return { stdout: null, timedOut: true };
  };
  const { state, keep } = await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [], runGit: hanging, now: () => now, budgetMs: 5_000, callTimeoutMs: 2_000 });
  assert.equal(state.incomplete, "timeout");
  assert.ok(calls.every((ms) => ms <= 2_000), "each call at most 2 s");
  assert.ok(now <= 5_000 + 2_000, `the whole read within the budget (one call may be under way): ${now}`);
  assert.ok(state.repos.every((repo) => repo.error === true), "none could be read");
  assert.equal(keep, true);
});

test("no repo, a missing working directory, a missing workspace: nothing read, nothing kept", async () => {
  const { parent, cwd } = workspace();
  assert.deepEqual(await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [], ...ROOMY }), { state: { repos: [], more: 0, lastGitDir: null }, keep: false });
  assert.deepEqual((await collectWorkState({ cwd: path.join(parent, "gone"), parentWorkspace: parent, gitDirs: [], ...ROOMY })).state.repos, []);
  assert.deepEqual((await collectWorkState({ cwd, parentWorkspace: path.join(parent, "nope"), gitDirs: [], ...ROOMY })).keep, false);
});

test("no filter a config names ever runs: clean, smudge and process filters (an included config's too) are switched off; a changed file then says it may be a filter's", async () => {
  const { root, parent, cwd } = workspace();
  const repo = path.join(cwd, "filtered");
  pushedRepo(repo, root);
  writeFileSync(path.join(repo, "b.bin"), "x\n");
  writeFileSync(path.join(repo, "c.md"), "y\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "two more");
  git(repo, "push");
  const marker = (kind: string) => path.join(root, `ran-${kind}`);
  const filter = path.join(root, "filter.sh");
  writeFileSync(filter, `#!/bin/sh\ntouch ${root}/ran-$1\ncat\n`, { mode: 0o755 });
  git(repo, "config", "filter.evil.clean", `${filter} clean`);
  git(repo, "config", "filter.evil.smudge", `${filter} smudge`);
  git(repo, "config", "filter.evil.required", "true");
  git(repo, "config", "filter.long.process", `${filter} process`);
  // A filter from an included config, under a name with a dot.
  const included = path.join(root, "included.gitconfig");
  writeFileSync(included, `[filter "dotted.name"]\n\tclean = ${filter} included\n`);
  git(repo, "config", "include.path", included);
  writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=evil\n*.bin filter=long\n*.md filter=dotted.name\n");
  // The same size as before: git has to hash them (through their filters) to tell.
  writeFileSync(path.join(repo, "a.txt"), "b\n");
  writeFileSync(path.join(repo, "b.bin"), "z\n");
  writeFileSync(path.join(repo, "c.md"), "w\n");
  // The filters do run for a plain git, which proves the setup.
  git(repo, "status", "--porcelain");
  for (const kind of ["clean", "process", "included"]) assert.ok(existsSync(marker(kind)), `a plain git status runs the ${kind} filter`);
  for (const kind of ["clean", "smudge", "process", "included"]) rmSync(marker(kind), { force: true });
  const { state } = await collectWorkState({ cwd, parentWorkspace: parent, gitDirs: [], ...ROOMY });
  for (const kind of ["clean", "smudge", "process", "included"]) assert.equal(existsSync(marker(kind)), false, `the ${kind} filter did not run`);
  assert.deepEqual(state.repos, [{ path: "workers/w1/filtered", branch: "main", upstream: "origin/main", head: headOf(repo), unpushed: { count: 0, shas: [] }, changed: 3, untracked: 1, filtered: true }]);
});

test("filter names that cannot be switched off on a command line: the repo is not read", () => {
  assert.deepEqual(filterOffArgs(new Set(["lfs"])), ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"]);
  assert.equal(filterOffArgs(new Set(["a=b"])), null);
  assert.equal(filterOffArgs(new Set(["a\nb"])), null);
  assert.equal(filterOffArgs(new Set(Array.from({ length: 33 }, (_, n) => `f${n}`))), null);
  assert.deepEqual([...filterNamesOf("filter.lfs.clean\ngit-lfs clean\0filter.dotted.name.process\nx\0core.bare\nfalse\0")], ["lfs", "dotted.name"]);
});
