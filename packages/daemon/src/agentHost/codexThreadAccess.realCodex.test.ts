// Task #113, opt-in (needs a real, signed-in Codex; never in CI):
//   RAFT_TEST_REAL_CODEX=1 RAFT_TEST_REAL_CODEX_HOME=<a CODEX_HOME with auth.json> [RAFT_TEST_REAL_CODEX_BIN=codex] \
//     pnpm vitest run src/agentHost/codexThreadAccess.realCodex.test.ts
// It runs one tiny model turn. It asserts on the `sandbox` Codex's app-server
// reports for thread/start and thread/resume (no command runs, so it needs no
// working bubblewrap): a thread that ran a turn under danger-full-access
// resumes as dangerFullAccess even under `-c sandbox_mode="workspace-write"`,
// which is why the resume guard must start a fresh thread, and the guard does.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexResumeDecision, codexThreadRecord, type CodexThreadAccessRecord } from "./codexThreadAccess";

const enabled = process.env.RAFT_TEST_REAL_CODEX === "1" && Boolean(process.env.RAFT_TEST_REAL_CODEX_HOME);

function appServer(sandbox: string) {
  const child: ChildProcessWithoutNullStreams = spawn(process.env.RAFT_TEST_REAL_CODEX_BIN || "codex", [
    "app-server", "-c", "sandbox_mode=\"danger-full-access\"", "-c", `sandbox_mode="${sandbox}"`, "--listen", "stdio://",
  ], { env: { ...process.env, CODEX_HOME: process.env.RAFT_TEST_REAL_CODEX_HOME! }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let nextId = 0;
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  const listeners: Array<(message: Record<string, unknown>) => void> = [];
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>;
      buffer = buffer.slice(index + 1);
      const id = message.id as number | undefined;
      if (id !== undefined && pending.has(id)) { pending.get(id)!(message); pending.delete(id); } else for (const listener of [...listeners]) listener(message);
    }
  });
  const request = (method: string, params: unknown) => new Promise<Record<string, unknown>>((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  const next = (method: string) => new Promise<void>((resolve) => {
    const listener = (message: Record<string, unknown>) => { if (message.method === method) { listeners.splice(listeners.indexOf(listener), 1); resolve(); } };
    listeners.push(listener);
  });
  const open = async () => {
    await request("initialize", { clientInfo: { name: "raft-test", version: "0" }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  };
  return { child, request, next, open };
}

test.skipIf(!enabled)("real Codex: an All Access thread resumes as dangerFullAccess under workspace-write, so an Auto launch never resumes it", { timeout: 180_000 }, async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-access-real-"));
  try {
    const full = appServer("danger-full-access");
    await full.open();
    const started = await full.request("thread/start", { cwd, approvalPolicy: "never" });
    const result = started.result as { thread: { id: string }; sandbox: { type: string } };
    assert.equal(result.sandbox.type, "dangerFullAccess");
    const threadId = result.thread.id;
    const completed = full.next("turn/completed");
    await full.request("turn/start", { threadId, input: [{ type: "text", text: "Reply with the single word OK." }] });
    await completed;
    full.child.kill();

    const auto = appServer("workspace-write");
    await auto.open();
    const resumed = await auto.request("thread/resume", { threadId, cwd, approvalPolicy: "never", excludeTurns: true });
    auto.child.kill();
    // Codex's behaviour this guard exists for: the saved sandbox wins over the app-server's.
    assert.equal((resumed.result as { sandbox: { type: string } }).sandbox.type, "dangerFullAccess", JSON.stringify(resumed));

    // The guard: the thread was recorded as All Access; an Auto launch starts fresh.
    let record: CodexThreadAccessRecord | null = codexThreadRecord(threadId, { mode: "full" });
    const store = { read: () => (record ? { kind: "record" as const, record } : { kind: "none" as const }), write: (_a: string, next: CodexThreadAccessRecord) => { record = next; return true; } };
    assert.deepEqual(codexResumeDecision("agent-1", threadId, { mode: "auto" }, store), { resume: false, reason: "mode_changed" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
