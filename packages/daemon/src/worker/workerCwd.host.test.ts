// #40 `raft worker start --cwd <dir>`: the daemon's check of the directory
// (Tenny's rulings, 789de012), Sage's texts word for word (c94cc828, 8cb5aa5e),
// what the launch gets (only the session's cwd moves; Raft's files stay in the
// Worker's own directory), the frame line, the end report's first repo, and
// `cwd_gone`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { workerCwdGoneNextLine } from "@botiverse/raft-shared";
import { until } from "../testing/oarAgentHostHarness";
import { endItemOf, fixture, inThread, thread } from "../testing/workerHost.fixture";
import { handleWorkerApiRequest } from "./workerApi";
import { checkWorkerCwd, workerCwdPlaceRefusal, workerCwdStill } from "./workerCwd";
import { workerWorkingDirectory } from "./workerIdentity";
import type { DelegationTable } from "./delegationTable";
import type { WorkerHost } from "./workerHost";

const apiStart = (workers: WorkerHost, body: Record<string, unknown>) =>
  handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "POST", verb: "start", query: new URLSearchParams(), body: { brief: "go", ...body } });

test("start --cwd: the real path is said back, the session starts there, every file of Raft's stays in its own directory, the frame names both, and the end report reads that repo first", async () => {
  const f = await fixture();
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-")));
  const linked = path.join(outside, "..", `${path.basename(outside)}-link`);
  symlinkSync(outside, linked);
  try {
    // Given through a link: the real path is what is used and shown.
    const answer = await apiStart(f.workers, { ...thread(1), cwd: linked });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.cwd, outside);
    const [launch] = f.workerLaunches;
    assert.equal(launch!.ctx.sessionCwd, outside);
    // Its own directory is still made and still holds the runtime's files (the CLI transport is under it).
    const own = workerWorkingDirectory(f.h.dataDir, "agent-1", "w1" as never);
    assert.equal(launch!.ctx.workingDirectory, own);
    assert.equal(f.workers.listWorkers("agent-1")[0]!.cwd, outside);
    await until(() => f.workerInputs.length > 0, "the Worker's first input");
    assert.ok(f.workerInputs[0]!.includes(`You start in ${outside}, which stays when you end. Put any file that must outlive you there or where the brief says, never only in your own directory ${own}: it is deleted when you end.`), f.workerInputs[0]);
    assert.ok(!f.workerInputs[0]!.includes("never only in your working directory"));
    // The end report reads the --cwd repo first (kept on its record for a crash read too).
    const table = (f.workers as unknown as { delegations: DelegationTable }).delegations;
    assert.deepEqual(table.of("agent-1", "w1" as never)?.gitDirs, [outside]);
    // Without --cwd: no sessionCwd, today's frame line, no `cwd` in the answer.
    const plain = await apiStart(f.workers, { ...thread(2) });
    assert.equal("cwd" in plain.body, false);
    assert.equal(f.workerLaunches[1]!.ctx.sessionCwd, undefined);
    await until(() => f.workerInputs.length > 1, "the second Worker's first input");
    assert.ok(f.workerInputs[1]!.includes("Put any file that must outlive you where the brief says, never only in your working directory: it is deleted when you end."));
  } finally {
    await f.cleanup();
    rmSync(linked, { force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("start --cwd refusals, word for word, and nothing starts: missing, a file, not enterable, Raft's state, a Worker's directory, another agent's workspace, one that contains them, Antigravity", async () => {
  const f = await fixture();
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-refused-")));
  const agents = realpathSync(f.h.dataDir);
  try {
    const refusal = async (cwd: string) => {
      const answer = await apiStart(f.workers, { ...thread(1), cwd });
      assert.equal(answer.status, 400, JSON.stringify(answer.body));
      return String(answer.body.error);
    };
    assert.equal(await refusal(path.join(scratch, "gone")), `No directory at ${path.join(scratch, "gone")}. No Worker was started.\nNext: create it (for a git worktree: git worktree add), then run the command again.`);
    // A relative path never resolves against the daemon's own cwd.
    assert.equal(await refusal("wt"), "No directory at wt. No Worker was started.\nNext: create it (for a git worktree: git worktree add), then run the command again.");
    writeFileSync(path.join(scratch, "file"), "x");
    assert.equal(await refusal(path.join(scratch, "file")), `--cwd must be a directory, and ${path.join(scratch, "file")} is a file. No Worker was started.\nNext: give a directory of your own work, such as a git worktree, or start it without --cwd and name the directory in the brief.`);
    if (process.getuid?.() !== 0) {
      mkdirSync(path.join(scratch, "closed"), { mode: 0o000 });
      assert.equal(await refusal(path.join(scratch, "closed")), `This Computer's user cannot read or enter ${path.join(scratch, "closed")}. No Worker was started.\nNext: fix its permissions, or give another directory.`);
      chmodSync(path.join(scratch, "closed"), 0o700);
    }
    const state = path.join(agents, ".agent-state", "agent-1");
    mkdirSync(state, { recursive: true });
    assert.equal(await refusal(state), `--cwd cannot be inside Raft's own state on this Computer (${state}). No Worker was started.\nNext: give a directory of your own work, such as a git worktree, or start it without --cwd and name the directory in the brief.`);
    const workerDir = path.join(agents, "agent-1", "workers", "w7");
    mkdirSync(workerDir, { recursive: true });
    assert.equal(await refusal(workerDir), `--cwd cannot be a Worker's own directory (${workerDir}): it is deleted when that Worker ends. No Worker was started.\nNext: give a directory that stays, such as a git worktree.`);
    const other = path.join(agents, "agent-2", "code");
    mkdirSync(other, { recursive: true });
    assert.equal(await refusal(other), `--cwd cannot be inside another agent's workspace (${other}). No Worker was started.\nNext: give a directory of your own work, such as a git worktree, or start it without --cwd and name the directory in the brief.`);
    // Checked on the real path: a link of the caller's into another agent's workspace is refused as that.
    symlinkSync(other, path.join(scratch, "to-other"));
    assert.equal(await refusal(path.join(scratch, "to-other")), `--cwd cannot be inside another agent's workspace (${other}). No Worker was started.\nNext: give a directory of your own work, such as a git worktree, or start it without --cwd and name the directory in the brief.`);
    // The other direction (Tenny): a directory that contains any of them.
    const contains = (shown: string) => `--cwd cannot be a directory that contains Raft's own state or another agent's workspace (${shown}). No Worker was started.\nNext: give the directory of the work itself, such as a git worktree.`;
    assert.equal(await refusal(agents), contains(agents));
    assert.equal(await refusal(path.join(agents, "agent-1")), contains(path.join(agents, "agent-1")));
    assert.equal(await refusal(path.dirname(agents)), contains(path.dirname(agents)));
    assert.equal(await refusal("/"), contains("/"));
    assert.equal(f.workers.listWorkers("agent-1").length, 0);
    assert.equal(f.workerLaunches.length, 0);
    // The parent's own workspace below its root is allowed (its code checkouts).
    const code = path.join(agents, "agent-1", "code", "repo");
    mkdirSync(code, { recursive: true });
    assert.equal(checkWorkerCwd(code, { agentsDir: agents, raftHome: agents, parentAgentId: "agent-1", runtimeId: "claude" }).ok, true);
    // A runtime that keeps Raft's own files where it starts.
    const agy = checkWorkerCwd(scratch, { agentsDir: agents, parentAgentId: "agent-1", runtimeId: "antigravity" });
    assert.deepEqual(agy.ok ? null : agy.text, "A Worker on antigravity cannot start in another directory: that runtime keeps Raft's own files where it starts. No Worker was started.\nNext: start it without --cwd and name the directory in the brief, or choose another runtime: raft worker runtimes");
  } finally {
    await f.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Raft's home outside the agents directory is Raft's state; a path with a line break is printed on one line", () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-home-")));
  try {
    const agents = path.join(home, "agents");
    mkdirSync(agents);
    mkdirSync(path.join(home, "logs"));
    assert.equal(workerCwdPlaceRefusal(path.join(home, "logs"), { agentsDir: agents, raftHome: home, parentAgentId: "agent-1" }), "raft_state");
    assert.equal(workerCwdPlaceRefusal(home, { agentsDir: agents, raftHome: home, parentAgentId: "agent-1" }), "contains_raft_state");
    // Without Raft's home known: still refused above the agents directory.
    for (const above of [home, path.dirname(home), "/"]) assert.equal(workerCwdPlaceRefusal(above, { agentsDir: agents, parentAgentId: "agent-1" }), "contains_raft_state", above);
    assert.equal(workerCwdPlaceRefusal(path.join(home, "logs"), { agentsDir: agents, parentAgentId: "agent-1" }), null);
    const broken = path.join(home, "a\nb");
    const answer = checkWorkerCwd(broken, { agentsDir: agents, parentAgentId: "agent-1", runtimeId: "claude" });
    assert.equal(answer.ok, false);
    assert.ok(!answer.ok && answer.text.split("\n")[0]!.startsWith("No directory at "), "Raft's words first");
    assert.ok(!answer.ok && answer.text.split("\n").length === 2, "the path's break starts no line");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cwd_gone: a Worker whose --cwd was removed ends before its next turn, and its end item names the path", async () => {
  const f = await fixture();
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-gone-")));
  try {
    const answer = await apiStart(f.workers, { ...thread(3), cwd: outside });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "the Worker runs");
    rmSync(outside, { recursive: true, force: true });
    f.workers.deliverDelegated("agent-1", inThread("g-1", "00000003"));
    await until(() => f.ended.length > 0, "the Worker ended");
    const [item] = endItemOf(f.workers);
    assert.equal(item?.head, `w1 (#general:00000003) ended: the directory it started in is gone (${outside}). #general:00000003 is yours again; 1 message it had not handled comes to you next, as a message.`);
    assert.ok(item?.tail?.split("\n").includes("Next: its own notes are kept as for any ended Worker; what it changed in that directory went with it. Start another with --cwd on a directory that exists."), item?.tail ?? "");
    // Both forms, whole (Sage): the clause and its semicolon go together.
    assert.equal(workerCwdGoneNextLine(false), "Next: its own notes are kept as for any ended Worker; what it changed in that directory went with it. Start another with --cwd on a directory that exists.");
    assert.equal(workerCwdGoneNextLine(true), "Next: its own notes are kept as for any ended Worker. Start another with --cwd on a directory that exists.");
  } finally {
    await f.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("#45 a limited parent's --cwd in a git worktree inside its workspace whose repository (git common dir) is outside: refused with that repository, word for word; a worktree of a clone inside, or a parent with full access: allowed", () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-worktree-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });
  try {
    const agents = path.join(scratch, "agents");
    const workspace = path.join(agents, "agent-1");
    mkdirSync(path.join(workspace, "code"), { recursive: true });
    // The repository outside the workspace, and its worktree inside it.
    const repo = path.join(scratch, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "first");
    const worktree = path.join(workspace, "code", "wt");
    git(repo, "worktree", "add", "-q", worktree);
    mkdirSync(path.join(worktree, "src"));
    const places = { agentsDir: agents, parentAgentId: "agent-1", runtimeId: "codex", parentLimitedTo: workspace };
    const text = (shown: string) => `--cwd ${shown} is a git worktree of a repository outside your workspace (${path.join(repo, ".git")}), and without Full access a Worker of yours can work only in a repository inside your workspace. No Worker was started.\nNext: clone the repository inside your workspace and add the worktree from that clone, or ask a person who manages you to set your Access to Full access.`;
    for (const dir of [worktree, path.join(worktree, "src")]) {
      const checked = checkWorkerCwd(dir, places);
      assert.deepEqual(checked.ok ? null : [checked.reason, checked.text], ["worktree_repository_outside", text(dir)], dir);
    }
    // A `.git` link inside the workspace pointing at a repository outside: the same.
    const linked = path.join(workspace, "code", "linked");
    mkdirSync(linked);
    symlinkSync(path.join(repo, ".git"), path.join(linked, ".git"));
    const viaLink = checkWorkerCwd(linked, places);
    assert.deepEqual(viaLink.ok ? null : [viaLink.reason, viaLink.text], ["worktree_repository_outside", text(linked)]);
    // A clone inside the workspace and a worktree of it: allowed.
    const clone = path.join(workspace, "code", "clone");
    git(workspace, "clone", "-q", repo, clone);
    const ownWorktree = path.join(workspace, "code", "wt-own");
    git(clone, "worktree", "add", "-q", ownWorktree);
    assert.deepEqual(checkWorkerCwd(ownWorktree, places), { ok: true, cwd: ownWorktree });
    assert.deepEqual(checkWorkerCwd(clone, places), { ok: true, cwd: clone });
    // A parent with full access: unchanged (#40).
    assert.deepEqual(checkWorkerCwd(worktree, { ...places, parentLimitedTo: null }), { ok: true, cwd: worktree });
    assert.deepEqual(checkWorkerCwd(repo, { ...places, parentLimitedTo: null }), { ok: true, cwd: repo });
    // Outside the workspace altogether: the first refusal, whose path is the directory itself.
    const outside = checkWorkerCwd(repo, places);
    assert.equal(outside.ok ? null : outside.reason, "outside_parent_writable");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#45 workerCwdStill (Tenny ecf3fa74): the same real path is ok; gone; a link now is moved to where it leads; for a limited parent, a .git rewritten to a repository outside is moved to that repository; full access checks only the real path", () => {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "raft-cwd-still-")));
  try {
    const workspace = path.join(scratch, "agent-1");
    const wt = path.join(workspace, "code", "wt");
    mkdirSync(wt, { recursive: true });
    const outside = path.join(scratch, "outside");
    mkdirSync(path.join(outside, ".git"), { recursive: true });
    assert.deepEqual(workerCwdStill(wt, workspace), { kind: "ok" });
    // The directory stays, its .git now points at a repository outside the workspace.
    writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(outside, ".git")}\n`);
    assert.deepEqual(workerCwdStill(wt, workspace), { kind: "moved", now: path.join(outside, ".git") });
    assert.deepEqual(workerCwdStill(wt, null), { kind: "ok" });
    // Replaced by a link: moved to its real path, whatever the parent's access.
    rmSync(wt, { recursive: true, force: true });
    symlinkSync(outside, wt);
    assert.deepEqual(workerCwdStill(wt, workspace), { kind: "moved", now: outside });
    assert.deepEqual(workerCwdStill(wt, null), { kind: "moved", now: outside });
    rmSync(wt);
    assert.deepEqual(workerCwdStill(wt, workspace), { kind: "gone" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
