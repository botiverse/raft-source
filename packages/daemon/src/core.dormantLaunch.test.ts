// #154: the daemon's ends of a dormant launch (agentDormantLaunch.ts) and
// what it counts as held: the dormant credential is in `ready`'s
// runnerCredentialIds (so a reconcile never revokes it), the agent never in
// `runningAgents`; the agent's last job exiting (last_job), any agent:stop
// (stop, a lifecycle one too) and the daemon's shutdown (shutdown) revoke it.
// Reverse-verified: drop the `dormantRunnerCredentialIds()` spread from the
// ready frame, the `endAgentDormancy` before the agent:stop's stopAgent, or
// `endAllDormancy("shutdown")` from stop(), and its test fails.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerToMachineMessage } from "@botiverse/raft-shared";
import type { WebSocketLike } from "./connection";
import { DaemonCore } from "./core";
import { ProcJobManager } from "./procJobs";
import { registerAgentCredentialProxy, __resetAgentCredentialProxyForTest } from "./agentCredentialProxy";
import { __resetDormantLaunchesForTest, isAgentDormant, keepLaunchDormantForJobs, noteProcJobExited } from "./agentDormantLaunch";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitOpen(): void {
    this.readyState = 1;
    this.emit("open");
    this.emitServerMessage({ type: "machine:context", machineId: "machine-test", serverId: "server-test" } as ServerToMachineMessage);
  }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

type ReadyFrame = { type: "ready"; runningAgents?: string[]; runnerCredentialIds?: string[] };
const readiesOn = (socket: FakeWebSocket | undefined): ReadyFrame[] =>
  (socket?.sent ?? []).filter((message): message is ReadyFrame => (message as { type?: string }).type === "ready");

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const AGENT = "agent-dormant";

async function withDormantAgent(fn: (ctx: {
  stop: () => Promise<void>;
  sockets: FakeWebSocket[];
  manager: ProcJobManager;
  jobPid: number;
  revoked: string[];
}) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-daemon-dormant-test-"));
  const sockets: FakeWebSocket[] = [];
  const core = new DaemonCore({
    serverUrl: "https://daemon.example.com",
    apiKey: "sk_machine_test",
    dataDir,
    slockHome: dataDir,
    machineStateDir: path.join(dataDir, "machines"),
    runtimeDetector: () => ({ ids: [], versions: {} }),
    runtimeDetectionRound: () => ({
      result: Promise.resolve({ status: "complete", detection: { ids: [], versions: {} }, durationMs: 0 }),
      cancel: () => {},
    }),
    connectionOptions: {
      minReconnectDelayMs: 1,
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
    },
  });
  let jobPid = 0;
  let stopped = false;
  try {
    core.start();
    sockets[0]!.emitOpen();
    // The core's own job manager, made deterministic (no user systemd), wired as the core wires it.
    const internals = core as unknown as { procJobManager: ProcJobManager | null; machineLock: { machineDir: string } | null };
    await waitFor(() => internals.machineLock !== null && internals.procJobManager !== null, "the machine lock and job manager");
    await internals.procJobManager!.close();
    const manager = await ProcJobManager.open({
      machineDir: internals.machineLock!.machineDir,
      graceMs: 300,
      confirmMs: 2_000,
      rotateIntervalMs: 0,
      userSystemd: false,
      onJobExited: (agentId) => noteProcJobExited(agentId),
    });
    internals.procJobManager = manager;
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    const started = await manager.start(AGENT, { name: "watch", argv: ["sleep", "60"], cwd: os.tmpdir(), env, stableEntryDir: null, runtime: "claude", launchId: null });
    assert.ok(started.ok, JSON.stringify(started));
    jobPid = started.job.pid;

    // The session's launch, as cliTransport.ts registers it, ends idle (a host's release).
    await registerAgentCredentialProxy({ agentId: AGENT, launchId: "launch-1", serverUrl: "https://daemon.example.com", apiKey: "sk_agent_dormant", activeCapabilities: "read" });
    const revoked: string[] = [];
    assert.equal(keepLaunchDormantForJobs({
      agentId: AGENT,
      launchId: "launch-1",
      credentialIds: ["cred-dormant"],
      revoke: () => revoked.push("cred-dormant"),
      host: "oar",
      reason: "cold_idle_recycle",
    }), true, "the core counts the job as running");
    await fn({
      stop: async () => { stopped = true; await core.stop(); },
      sockets,
      manager,
      jobPid,
      revoked,
    });
  } finally {
    if (jobPid) {
      try { process.kill(-jobPid, "SIGKILL"); } catch { /* gone */ }
    }
    if (!stopped) await core.stop().catch(() => {});
    __resetDormantLaunchesForTest();
    await __resetAgentCredentialProxyForTest();
    await rm(dataDir, { recursive: true, force: true });
  }
}

const posix = process.platform !== "win32";

test.skipIf(!posix)("ready holds the dormant credential (no reconcile revokes it) and never names the agent running; the last job's exit revokes it", async () => {
  await withDormantAgent(async ({ sockets, jobPid, revoked }) => {
    sockets[0]!.terminate();
    await waitFor(() => sockets.length === 2, "the replacement websocket");
    sockets[1]!.emitOpen();
    await waitFor(() => readiesOn(sockets[1]).length > 0, "ready after reconnect");
    for (const ready of readiesOn(sockets[1])) {
      assert.ok(ready.runnerCredentialIds?.includes("cred-dormant"), JSON.stringify(ready.runnerCredentialIds));
      assert.equal(ready.runningAgents?.includes(AGENT) ?? false, false, "never a running agent");
    }
    assert.deepEqual(revoked, []);

    process.kill(-jobPid, "SIGKILL");
    await waitFor(() => revoked.length > 0, "the last job's exit revokes the credential");
    assert.equal(isAgentDormant(AGENT), false);
  });
});

test.skipIf(!posix)("any agent:stop, a lifecycle one too, ends the dormancy (the job itself keeps running)", async () => {
  await withDormantAgent(async ({ sockets, manager, revoked }) => {
    sockets[0]!.emitServerMessage({ type: "agent:stop", agentId: AGENT, reason: "lifecycle" } as ServerToMachineMessage);
    await waitFor(() => revoked.length > 0, "the stop revokes the credential");
    assert.equal(isAgentDormant(AGENT), false);
    assert.equal((await manager.list(AGENT))[0]?.state, "running", "a lifecycle stop leaves the job");
  });
});

test.skipIf(!posix)("the daemon's shutdown ends the dormancy", async () => {
  await withDormantAgent(async ({ stop, revoked }) => {
    await stop();
    assert.deepEqual(revoked, ["cred-dormant"]);
    assert.equal(isAgentDormant(AGENT), false);
  });
});
