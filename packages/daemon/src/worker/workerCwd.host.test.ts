// #40 `raft worker start --cwd <dir>`: the daemon's check of the directory
// (Tenny's rulings, 789de012), Sage's texts word for word (c94cc828, 8cb5aa5e),
// what the launch gets (only the session's cwd moves; Raft's files stay in the
// Worker's own directory), the frame line, the end report's first repo, and
// `cwd_gone`.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { workerCwdGoneNextLine } from "@botiverse/raft-shared";
import { until } from "../testing/oarAgentHostHarness";
import { endItemOf, fixture, inThread, thread } from "../testing/workerHost.fixture";
import { handleWorkerApiRequest } from "./workerApi";
import { checkWorkerCwd, workerCwdPlaceRefusal } from "./workerCwd";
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
    assert.equal(await refusal(path.join(scratch, "file")), `--cwd must be a directory, and ${path.join(scratch, "file")} is a file. No Worker was started.`);
    if (process.getuid?.() !== 0) {
      mkdirSync(path.join(scratch, "closed"), { mode: 0o000 });
      assert.equal(await refusal(path.join(scratch, "closed")), `This Computer's user cannot read or enter ${path.join(scratch, "closed")}. No Worker was started.\nNext: fix its permissions, or give another directory.`);
      chmodSync(path.join(scratch, "closed"), 0o700);
    }
    const state = path.join(agents, ".agent-state", "agent-1");
    mkdirSync(state, { recursive: true });
    assert.equal(await refusal(state), `--cwd cannot be inside Raft's own state on this Computer (${state}). No Worker was started.`);
    const workerDir = path.join(agents, "agent-1", "workers", "w7");
    mkdirSync(workerDir, { recursive: true });
    assert.equal(await refusal(workerDir), `--cwd cannot be a Worker's own directory (${workerDir}): it is deleted when that Worker ends. No Worker was started.\nNext: give a directory that stays, such as a git worktree.`);
    const other = path.join(agents, "agent-2", "code");
    mkdirSync(other, { recursive: true });
    assert.equal(await refusal(other), `--cwd cannot be inside another agent's workspace (${other}). No Worker was started.`);
    // Checked on the real path: a link of the caller's into another agent's workspace is refused as that.
    symlinkSync(other, path.join(scratch, "to-other"));
    assert.equal(await refusal(path.join(scratch, "to-other")), `--cwd cannot be inside another agent's workspace (${other}). No Worker was started.`);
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
