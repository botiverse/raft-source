// Worker v1, phase 1b, through the daemon core: `agent:deliver` (and a start's
// wake) of a conversation delegated to a Worker reaches the Worker and never
// the parent's host, its frames or its ledgers; everything else still reaches
// the parent, and the Worker's end gives the conversation back.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1,
  SERVER_CAPABILITY_WORKER_EVENTS_V1,
  SERVER_CAPABILITY_WORKER_END_REPORT,
  WORKER_EVENT_END_REPORT_TAKEN_SEQ,
  DAEMON_CAPABILITY_WORKER_END_REPORT,
  DAEMON_CAPABILITY_WORKER_HOLDINGS,
  type AgentConfig,
  type AgentMessage,
  type MachineToServerMessage,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import type { WebSocketLike } from "./connection";
import { DaemonCore } from "./core";
import { installDaemonFetchMockForTests } from "./daemonFetch";
import { parseWorkerName } from "./worker/workerIdentity";
import { WORKER_MOVED_HAND_BACK_FILE } from "./worker/workerMovedHandBack";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

/** An ack-capable Server: every outbox frame is acked at once. */
function openAckingServer(socket: FakeWebSocket, capabilities: string[] = []): void {
  const send = socket.send.bind(socket);
  socket.send = (data: string) => {
    send(data);
    const msg = JSON.parse(data) as { type?: string; agentId?: string; daemonInstanceId?: string; clientSeq?: number };
    if (msg.type && ["agent:runtime:outcome", "agent:process_spawned", "agent:process_exited", "agent:start:outcome"].includes(msg.type)) {
      setImmediate(() => socket.emitServerMessage({ type: "agent:outcome:ack", agentId: msg.agentId!, daemonInstanceId: msg.daemonInstanceId, clientSeq: msg.clientSeq }));
    }
  };
  socket.readyState = 1;
  socket.emit("open");
  socket.emitServerMessage({ type: "machine:context", machineId: "machine-test", serverId: "server-test", capabilities: [SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1, ...capabilities] });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const SOURCE = "aaaa1111-0000-4000-8000-000000000001";
const base = { channel_id: "ch-1", sender_id: "u-1", sender_name: "richard", sender_type: "human", timestamp: "2026-11-21T10:00:00.000Z" } as const;
const inThread = (id: string, short: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({
  ...base, channel_type: "thread", channel_name: `thread-${short}`, parent_channel_name: "general", parent_channel_type: "channel", content: `about ${id}`, message_id: id, ...extra,
});
const inTask = (id: string) => inThread(id, "7a5c0000", { task_conversation_number: 7 });
const inSource = (id: string) => inThread(id, SOURCE.slice(0, 8));
const inChannel = (id: string): AgentMessage => ({ ...base, channel_type: "channel", channel_name: "general", content: `about ${id}`, message_id: id });

interface CoreContext {
  core: DaemonCore;
  socket: FakeWebSocket;
  config: AgentConfig;
  parentInputs: string[];
  workerInputs: string[];
  ofType<T extends MachineToServerMessage["type"]>(type: T): Array<Extract<MachineToServerMessage, { type: T }>>;
  parentFrames(): number;
  acked(seq: number): boolean;
  deliver(message: AgentMessage): number;
  /** The CLI wrappers launches wrote under the Raft home: each one's proxy URL and token (the parent's first). */
  wrappers(): Promise<Array<{ file: string; url: string; token: string }>>;
  /** The agents directory (agent-1's workspace is `<dataDir>/agent-1`). */
  dataDir: string;
}

/** A daemon core with agent-1 (grok, OAR) started and its first turn done; scripted runtimes for it and its Workers. */
async function withCore(fn: (ctx: CoreContext) => Promise<void>, configOverrides: Partial<AgentConfig> = {}, serverCapabilities: string[] = []): Promise<void> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "slock-daemon-worker-routing-"));
  const dataDir = path.join(rootDir, "agents");
  const binDir = path.join(rootDir, "bin");
  await mkdir(binDir, { recursive: true });
  // prepareGrokLaunch resolves the CLI on PATH; the sessions are OAR's scripted runtime.
  await writeFile(path.join(binDir, "grok"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(binDir, "grok"), 0o755);
  const original = globalThis.fetch;
  const restoreFetch = installDaemonFetchMockForTests((async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.split("?")[0] !== "https://daemon.example.com/internal/agent-api/mcp/tools") return original(input, init);
    return new Response(JSON.stringify({ catalogVersion: 1, tools: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;
  const { scriptedRuntime } = await import("@botiverse/oar/testing");
  const parentInputs: string[] = [];
  const workerInputs: string[] = [];
  // Inputs and what was steered into a running turn alike: both reached the parent's model.
  const parentRuntime = scriptedRuntime({ turn: async (turn) => { parentInputs.push(turn.input); turn.say("ok"); await Promise.resolve(); parentInputs.push(...turn.steered); } });
  // `HOLD` keeps the Worker's turn open (its deliveries wait in its queue) until it is stopped.
  const workerRuntime = scriptedRuntime({
    turn: async (turn) => {
      workerInputs.push(turn.input);
      if (turn.input.includes("HOLD")) await new Promise((resolve) => turn.signal.addEventListener("abort", resolve));
      else turn.say("on it");
      // A person's message may be steered into the running turn: it is the Worker's input too.
      await Promise.resolve();
      workerInputs.push(...turn.steered);
    },
  });
  const isWorkerLaunch = (cwd: string | undefined) => Boolean(cwd?.includes(`${path.sep}workers${path.sep}`));
  const sockets: FakeWebSocket[] = [];
  const core = new DaemonCore({
    serverUrl: "https://daemon.example.com",
    apiKey: "sk_machine_test",
    dataDir,
    slockHome: rootDir,
    slockCliPath: process.execPath,
    runtimeDetector: () => ({ ids: ["grok"], versions: { grok: "grok 1.0.77" } }),
    openOarSession: (launch) => (isWorkerLaunch(launch.options.cwd) ? workerRuntime : parentRuntime).session({ kind: "available", via: "bundled" }, launch.options),
    connectionOptions: { wsFactory: () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket; } },
  });
  const config: AgentConfig = {
    name: "grok-agent", displayName: "Grok Agent", description: "test agent", model: "default", runtime: "grok", reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "https://daemon.example.com", authToken: "", agentCredentialKey: "sk_agent_existing",
    runtimeHost: "oar", workerV1: true, ...configOverrides,
  };
  try {
    core.start();
    const socket = sockets[0]!;
    openAckingServer(socket, serverCapabilities);
    type Sent = MachineToServerMessage;
    const sent = () => socket.sent as Sent[];
    const ofType = <T extends Sent["type"]>(type: T) => sent().filter((msg): msg is Extract<Sent, { type: T }> => msg.type === type);
    /** What the parent reported about itself: everything for agent-1 but delivery acks. */
    const parentFrames = () => sent().filter((msg) => (msg as { agentId?: string }).agentId === "agent-1" && msg.type !== "agent:deliver:ack").length;
    const acked = (seq: number) => ofType("agent:deliver:ack").some((ack) => ack.seq === seq);
    let seq = 200;
    const deliver = (message: AgentMessage) => {
      seq += 1;
      socket.emitServerMessage({ type: "agent:deliver", agentId: "agent-1", seq, deliveryId: `delivery-${seq}`, message: { ...message, seq } });
      return seq;
    };

    await waitFor(() => ofType("ready").length > 0, "ready");
    socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-1", launchId: "launch-1", config });
    await waitFor(() => parentInputs.length === 1 && ofType("agent:runtime:outcome").length === 1, "the parent's first turn");
    const wrappers = async () => {
      const found: Array<{ file: string; url: string; token: string; mtime: number }> = [];
      for (const entry of await readdir(rootDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || entry.name !== "raft") continue;
        const file = path.join(entry.parentPath, entry.name);
        const text = await readFile(file, "utf8");
        const url = /SLOCK_AGENT_PROXY_URL='([^']+)'/.exec(text)?.[1];
        const tokenFile = /SLOCK_AGENT_PROXY_TOKEN_FILE='([^']+)'/.exec(text)?.[1];
        if (!url || !tokenFile) continue;
        found.push({ file, url, token: (await readFile(tokenFile, "utf8")).trim(), mtime: (await import("node:fs")).statSync(file).mtimeMs });
      }
      return found.sort((a, b) => a.mtime - b.mtime).map(({ mtime: _mtime, ...each }) => each);
    };
    await fn({ core, socket, config, parentInputs, workerInputs, ofType, parentFrames, acked, deliver, wrappers, dataDir });
  } finally {
    restoreFetch();
    await core.stop();
    process.env.PATH = previousPath;
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("a delegated task conversation reaches the Worker, never the parent; its source thread and the rest still reach the parent; the Worker's end gives them back", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, parentInputs, workerInputs, ofType, parentFrames, acked, deliver }) => {
    const workers = core.workerHost;
    assert.ok(workers);
    assert.equal(await workers.startWorker({ parentAgentId: "agent-1", brief: "Take task #7.", object: { target: "#general:#7", taskSourceMessageId: SOURCE } }), "w1");
    await waitFor(() => workerInputs.length === 1, "the Worker's brief");

    // Diverted: the task conversation.
    const framesBefore = parentFrames();
    const diverted = [deliver(inTask("t-1")), deliver(inTask("t-2"))];
    await waitFor(() => diverted.every(acked), "the diverted deliveries' acks");
    await waitFor(() => ["t-1", "t-2"].every((id) => workerInputs.join("\n").includes(id)), "the Worker's deliveries");
    const handed = workerInputs.slice(1).join("\n");
    assert.ok(handed.indexOf("t-1") < handed.indexOf("t-2"), "in order");
    // The parent heard nothing: no input, no activity/status/turn frame, no notice.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(parentInputs.length, 1);
    assert.equal(parentFrames(), framesBefore, "nothing reported for the parent");

    // Not delegated: the channel the source message is in still reaches the parent.
    const channel = deliver(inChannel("c-1"));
    await waitFor(() => parentInputs.some((input) => input.includes("about c-1")), "the parent's channel message");
    assert.ok(acked(channel));
    assert.ok(!parentInputs.join("\n").includes("about t-1"));
    // The thread the task was asked in stays the parent's, with the line naming the Worker.
    deliver(inSource("s-1"));
    await waitFor(() => parentInputs.some((input) => input.includes("about s-1")), "the source thread's message at the parent");
    assert.ok(!workerInputs.join("\n").includes("about s-1"), "never the Worker's");

    // A start's wake from the delegated scope (a rebind) is only left out of the parent's start:
    // never delivered from here (the Worker gets its own deliveries), and the start goes on.
    const workerInputsBefore = workerInputs.length;
    socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-2", launchId: "launch-2", config, wakeMessage: { ...inTask("t-9"), seq: 300 } });
    await waitFor(() => ofType("agent:start:outcome").some((frame) => frame.launchId === "launch-2"), "rebound");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!parentInputs.join("\n").includes("about t-9"), "not the parent's input");
    assert.equal(workerInputs.length, workerInputsBefore, "not delivered to the Worker from the start");

    // The Worker ends: its routing goes. The same message re-sent is the parent's, never booked as seen there;
    // a new one of the object is the parent's too (held behind the parent's unread notice, as any would be).
    await workers.stopWorker("agent-1", parseWorkerName("w1")!);
    const workerInputCount = workerInputs.length;
    deliver(inTask("t-1"));
    await waitFor(() => parentInputs.join("\n").includes("msg=t-1"), "the re-sent task message at the parent");
    const next = deliver(inTask("t-3"));
    await waitFor(() => acked(next), "the next task message's ack");
    assert.equal(workerInputs.length, workerInputCount, "nothing more reaches the ended Worker");
  });
});

test("a delegation whose Worker is gone is ended at the delivery, not acked, and the Server's next send reaches the parent", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, deliver, acked, parentInputs, workerInputs }) => {
    const workers = core.workerHost!;
    await workers.startWorker({ parentAgentId: "agent-1", brief: "Take the thread.", object: { target: `#general:${SOURCE.slice(0, 8)}` } });
    await waitFor(() => workerInputs.length === 1, "the brief");
    // A bad record: the Worker is gone from the table while its delegation stays (what `end` never leaves).
    (workers as unknown as { workers: Map<string, unknown> }).workers.clear();
    const first = deliver(inSource("s-1"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(acked(first), false, "not acked: the Server sends it again");
    assert.ok(!parentInputs.join("\n").includes("s-1"), "nor given to the parent this time");
    assert.equal(workers.isDelegated("agent-1", inSource("s-1")), false, "the delegation is ended");
    // The Server's re-send: the parent's now.
    const again = deliver(inSource("s-1"));
    await waitFor(() => acked(again) && parentInputs.join("\n").includes("s-1"), "the re-send at the parent");
  });
});

test("hand-back: what a Worker held reaches its parent's next session through the parent's own delivery path, in order, once", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, deliver, acked, parentInputs, ofType }) => {
    const workers = core.workerHost!;
    // Every delivery the parent's hosts are handed, in order.
    const hosts = (core as unknown as { agentHosts: { deliverMessage: (agentId: string, message: AgentMessage, context?: unknown) => unknown } }).agentHosts;
    const original = hosts.deliverMessage.bind(hosts);
    const handedToParent: string[] = [];
    hosts.deliverMessage = (agentId, message, context) => { handedToParent.push(message.message_id ?? ""); return original(agentId, message, context); };
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: "#general:#7", taskSourceMessageId: SOURCE } });
    const taken = [deliver(inTask("t-1")), deliver(inTask("s-1"))];
    await waitFor(() => taken.every(acked), "the Worker's custody");
    assert.deepEqual(handedToParent, [], "the Worker's, not the parent's");

    // The parent is stopped: its Worker with it; what it held waits for the parent's next session.
    socket.emitServerMessage({ type: "agent:stop", agentId: "agent-1" });
    await waitFor(() => workers.listWorkers("agent-1").length === 0, "the Worker's end");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1", "s-1"]);
    assert.deepEqual(handedToParent, []);

    // Its next session takes them, in their order, as ordinary deliveries.
    socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-3", launchId: "launch-3", config });
    await waitFor(() => handedToParent.length >= 2, "the hand-back");
    assert.deepEqual(handedToParent.slice(0, 2), ["t-1", "s-1"]);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), []);
    await waitFor(() => parentInputs.join("\n").includes("t-1") && parentInputs.join("\n").includes("s-1"), "the parent's model");

    // A Server re-send of one: acked, never delivered a second time.
    const resent = deliver(inTask("t-1"));
    await waitFor(() => acked(resent), "the re-send's ack");
    assert.deepEqual(handedToParent.filter((id) => id === "t-1"), ["t-1"]);
    assert.ok(ofType("agent:deliver:ack").some((ack) => ack.seq === resent));
  });
});

test("a move: what the Worker took and did not finish, its unread end item, a report and a --waiting-on note are packed at the stop, and the next start hands each over exactly once", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, parentInputs, acked, deliver, dataDir }) => {
    const workers = core.workerHost!;
    const hosts = (core as unknown as { agentHosts: { deliverMessage: (agentId: string, message: AgentMessage, context?: unknown) => unknown } }).agentHosts;
    const original = hosts.deliverMessage.bind(hosts);
    const handedToParent: string[] = [];
    hosts.deliverMessage = (agentId, message, context) => { handedToParent.push(message.message_id ?? ""); return original(agentId, message, context); };
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: "#general:#7", taskSourceMessageId: SOURCE } });
    const taken = [deliver(inTask("t-1")), deliver(inTask("t-2"))];
    await waitFor(() => taken.every(acked), "the Worker's custody");

    // The move's stop step (core.ts stopMovingAgent): moving, the stop, the Workers' ends, then the pack.
    workers.parentMoving("agent-1", 20_000);
    socket.emitServerMessage({ type: "agent:stop", agentId: "agent-1" });
    await waitFor(() => workers.listWorkers("agent-1").length === 0, "the Worker's end");
    await workers.endWorkersForMove("agent-1");
    // What else waits for the stopped parent: a report another Worker sent, a note one left.
    workers.parentInbox.addItem("agent-1", { target: "worker:w9", worker: "w9", object: "#general:#9", head: "w9 (#general:#9) reported needs_decision:", quote: "Ship it?", summary: "reported needs_decision" });
    workers.parentInbox.leaveNote("agent-1", { worker: "w8", targets: ["#general:#8"], endedAt: new Date().toISOString(), text: "Waiting on @bob." });
    assert.deepEqual(workers.parentInbox.queuedHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1", "t-2"]);
    assert.deepEqual(workers.packHandBackForMove("agent-1"), { handBack: 2, items: 2, notes: 1 }, "the queue, w1's end item and w9's report, the note");
    assert.deepEqual(workers.parentInbox.queuedHandBack("agent-1"), [], "out of .agent-state, which does not move");
    assert.deepEqual(workers.parentInbox.unreadItems("agent-1"), []);
    const file = path.join(dataDir, "agent-1", WORKER_MOVED_HAND_BACK_FILE);
    const packed = JSON.parse(await readFile(file, "utf8")) as { agentId: string; handBack: Array<{ message: AgentMessage; worker: string }>; items: Array<{ launchId?: string; head: string }> };
    assert.deepEqual([packed.agentId, packed.handBack.map((entry) => [entry.message.message_id, entry.worker])], ["agent-1", [["t-1", "w1"], ["t-2", "w1"]]]);
    const launchId = packed.items.find((item) => item.launchId)!.launchId!;
    assert.deepEqual(handedToParent, []);

    // The start on the new Computer (here: only the workspace file holds them), with the server's report of
    // w1's end too: the items and then the deliveries, in order, each once; the file gone.
    socket.emitServerMessage({
      type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-3", launchId: "launch-3", config,
      workerEndReports: [{
        launchId, worker: "w1", object: "#general:#7", endedAt: new Date().toISOString(), reason: "stopped",
        report: { head: "w1 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.", tail: "Its files moved with you.", summary: "ended: you moved to another Computer", counts: { repos: 0, reposWithWork: 0, unpushed: 0, changed: 0, untracked: 0, kept: false, incomplete: false } },
      }],
    });
    await waitFor(() => handedToParent.length >= 2, "the hand-back");
    assert.deepEqual(handedToParent.slice(0, 2), ["t-1", "t-2"]);
    await waitFor(() => parentInputs.join("\n").includes("t-1") && parentInputs.join("\n").includes("t-2"), "the parent's model");
    await waitFor(() => parentInputs.join("\n").includes("reported needs_decision"), "the report reached the parent");
    const all = parentInputs.join("\n");
    const count = (text: string) => all.split(text).length - 1;
    assert.equal(count("w1 (#general:#7) ended: you moved to another Computer."), 1, "w1's end once: the server's copy skipped");
    assert.equal(count("w9 (#general:#9) reported needs_decision:"), 1);
    assert.equal(workers.parentInbox.noteFor("agent-1", "#general:#8")?.text, "Waiting on @bob.", "the note waits for its conversation's next message");
    assert.equal(existsSync(file), false);

    // A Server re-send of one is still dropped.
    const resent = deliver(inTask("t-1"));
    await waitFor(() => acked(resent), "the re-send's ack");
    assert.deepEqual(handedToParent.filter((id) => id === "t-1"), ["t-1"]);
  }, {}, [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_END_REPORT]);
});

/** Every delivery the parent's hosts are handed (message id and delivery id), with `answer` deciding hand-back ones. */
function spyParentHosts(core: DaemonCore, answer: (deliveryId: string) => unknown = () => undefined) {
  const hosts = (core as unknown as { agentHosts: { deliverMessage: (agentId: string, message: AgentMessage, context?: { deliveryId?: string }) => unknown } }).agentHosts;
  const original = hosts.deliverMessage.bind(hosts);
  const handed: Array<{ id: string; deliveryId: string; note?: string }> = [];
  hosts.deliverMessage = (agentId, message, context) => {
    const deliveryId = context?.deliveryId ?? "";
    handed.push({ id: message.message_id ?? "", deliveryId, ...(message.worker_note ? { note: message.worker_note.text } : {}) });
    const answered = deliveryId.startsWith("worker-handback:") ? answer(deliveryId) : undefined;
    return answered === undefined ? original(agentId, message, context) : answered;
  };
  return handed;
}

const queue = (core: DaemonCore, ids: string[], make: (id: string) => AgentMessage = inTask) =>
  core.workerHost!.parentInbox.addHandBack("agent-1", ids.map((id) => ({ message: make(id), worker: "w1", object: "#general:#7" })));

test("hand-back: a Server copy of one issued and not settled yet is a duplicate; a duplicate mention is told received and drained, then acked", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, acked, ofType }) => {
    // The parent's host has not settled the hand-back yet.
    let settle!: (taken: boolean) => void;
    const handed = spyParentHosts(core, () => new Promise<boolean>((resolve) => { settle = resolve; }));
    queue(core, ["t-1"]);
    const mentionDelivery = { occurrenceId: "delivery-301", messageId: "t-1", machineId: "machine-test", launchId: "launch-1", sessionId: "session-1" };
    socket.emitServerMessage({ type: "agent:deliver", agentId: "agent-1", seq: 301, deliveryId: "delivery-301", message: { ...inTask("t-1"), seq: 301 }, mentionDelivery } as ServerToMachineMessage);
    await waitFor(() => acked(301), "the duplicate's ack");
    assert.deepEqual(handed.map((each) => each.deliveryId), ["worker-handback:t-1"], "never delivered a second time");
    const transitions = ofType("agent:delivery:transition").filter((frame) => frame.mentionDelivery?.occurrenceId === "delivery-301");
    assert.deepEqual(transitions.map((frame) => `${frame.stage}:${frame.outcome}`), ["daemon_received:accepted", "daemon_drained:accepted"]);
    const ack = ofType("agent:deliver:ack").find((frame) => frame.seq === 301) as { mentionDelivery?: { occurrenceId: string } } | undefined;
    assert.equal(ack?.mentionDelivery?.occurrenceId, "delivery-301", "the ack carries the mention");
    settle(true);
    await waitFor(() => core.workerHost!.parentInbox.pendingHandBack("agent-1").length === 0, "the settle");
  });
});

test("hand-back: a refused one stops its round, and a newer delivery of its conversation is held behind it (not acked); other conversations go on", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, deliver, acked }) => {
    let refuse = true;
    const handed = spyParentHosts(core, () => (refuse ? false : undefined));
    queue(core, ["t-1", "t-2"]);
    const newer = deliver(inTask("t-3"));
    const other = deliver(inChannel("c-1"));
    await waitFor(() => acked(other), "the other conversation's delivery");
    assert.deepEqual(handed.filter((each) => each.deliveryId.startsWith("worker-handback:")).map((each) => each.id).filter((id, i, all) => all.indexOf(id) === i), ["t-1"], "t-2 never overtakes the refused t-1");
    assert.equal(acked(newer), false, "held behind the hand-back: the Server sends it again");
    assert.ok(!handed.some((each) => each.id === "t-3"));
    assert.ok(handed.some((each) => each.id === "c-1"));
    // Once the host takes them, the Server's next send of t-3 reaches the parent after them.
    refuse = false;
    const from = handed.length;
    const again = deliver(inTask("t-3"));
    await waitFor(() => acked(again), "the re-send's ack");
    assert.deepEqual(handed.slice(from).map((each) => each.id), ["t-1", "t-2", "t-3"]);
  });
});

test("hand-back: a deleted agent's queue goes with its workspace", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, ofType }) => {
    socket.emitServerMessage({ type: "agent:stop", agentId: "agent-1" });
    const hosts = (core as unknown as { agentHosts: { getRunningAgentIds(): string[]; holdsAgentStart(agentId: string): boolean } }).agentHosts;
    await waitFor(() => !hosts.getRunningAgentIds().includes("agent-1") && !hosts.holdsAgentStart("agent-1"), "the stop");
    queue(core, ["t-1"]);
    // The workspace guard wants a real agent id; what is under test is what the daemon does once it is deleted.
    (core as unknown as { agentWorkspaceService: { deleteWorkspaceDirectory: () => Promise<boolean> } }).agentWorkspaceService.deleteWorkspaceDirectory = async () => true;
    socket.emitServerMessage({ type: "machine:workspace:delete", directoryName: "agent-1" } as ServerToMachineMessage);
    await waitFor(() => ofType("machine:workspace:delete_result").length > 0, "the delete");
    assert.equal((ofType("machine:workspace:delete_result")[0] as { success: boolean }).success, true);
    assert.deepEqual(core.workerHost!.parentInbox.pendingHandBack("agent-1"), []);
  });
});

test("a Worker's note goes with each delivery of its object while the parent is shown only a notice of it; once a whole one is shown, never again", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, deliver, acked, parentInputs }) => {
    const workers = core.workerHost!;
    workers.parentInbox.leaveNote("agent-1", { worker: "w1", targets: ["#general:#7"], endedAt: "2026-11-21T10:12:00.000Z", text: "Asked @alice about Saturday." });
    const handed = spyParentHosts(core);
    // A notice previews it: the note stays.
    const first = deliver(inTask("t-1"));
    await waitFor(() => acked(first) && parentInputs.join("\n").includes("Raft inbox notice"), "the notice");
    assert.equal(handed.find((each) => each.id === "t-1")?.note, "Asked @alice about Saturday.");
    assert.doesNotMatch(parentInputs.join("\n"), /left a note/);
    assert.ok(workers.parentInbox.noteFor("agent-1", "#general:#7"), "a preview is not a whole message");
    // A focused one is written whole, with the note under it: seen.
    const second = deliver({ ...inTask("t-2"), focused: true });
    await waitFor(() => acked(second) && parentInputs.join("\n").includes("about t-2"), "the whole message");
    assert.match(parentInputs.join("\n"), /about t-2[^\n]*\n {2}\(w1 left a note when it ended at 10:12Z: Asked @alice about Saturday\.\)/);
    await waitFor(() => workers.parentInbox.noteFor("agent-1", "#general:#7") === null, "seen");
    const third = deliver(inTask("t-3"));
    await waitFor(() => acked(third), "the next one");
    assert.equal(handed.find((each) => each.id === "t-3")?.note, undefined, "shown once");
  }, { agentFocus: true });
});

test("hand-back to a stopped parent: a new message of the object is not held back (it wakes the parent as usual); its start hands back first, then the new one", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, deliver, acked, parentInputs, ofType }) => {
    const workers = core.workerHost!;
    const handed = spyParentHosts(core);
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: "#general:#7", taskSourceMessageId: SOURCE } });
    const taken = deliver(inTask("t-1"));
    await waitFor(() => acked(taken), "the Worker's custody");
    // The parent stops: its Worker ends with it, and t-1 waits to be handed back.
    socket.emitServerMessage({ type: "agent:stop", agentId: "agent-1" });
    await waitFor(() => workers.listWorkers("agent-1").length === 0, "the Worker's end");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1"]);
    // A new message of the object for the stopped parent: never held behind the hand-back (that would never end),
    // it takes the usual way of a delivery to an agent that does not run (the Server is told, and starts it).
    const before = ofType("agent:delivery:rejected").length;
    const fresh = deliver(inTask("t-2"));
    await waitFor(() => ofType("agent:delivery:rejected").length > before || acked(fresh), "the usual answer for a stopped agent");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1"]);
    // The Server starts it with that message as its wake: what was handed back reaches it first, then the new one.
    const from = handed.length;
    socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-4", launchId: "launch-4", config, wakeMessage: { ...inTask("t-2"), seq: fresh } });
    await waitFor(() => handed.slice(from).some((each) => each.id === "t-2") && handed.slice(from).some((each) => each.id === "t-1"), "both, after the start");
    const order = handed.slice(from).map((each) => each.id).filter((id) => id === "t-1" || id === "t-2");
    assert.deepEqual(order, ["t-1", "t-2"]);
    assert.equal(handed.find((each) => each.id === "t-1")?.deliveryId, "worker-handback:t-1");
    await waitFor(() => parentInputs.join("\n").includes("about t-2"), "the parent's model");
    const all = parentInputs.join("\n");
    assert.ok(all.indexOf("about t-1") >= 0 && all.indexOf("about t-1") < all.indexOf("about t-2"), all);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), []);
  });
});

test("hand-back at a start: the catch-up leaves out what still waits in the hand-back; one handed back already stays in it (its read position moves only when the model is shown it)", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, parentInputs }) => {
    const workers = core.workerHost!;
    await stopParent(core, socket);
    // h-0 was handed back in an earlier session, but the Server still has it unread; t-1 still waits.
    queue(core, ["h-0"], (id) => ({ ...inTask(id), seq: 400 }));
    workers.parentInbox.handedBack("agent-1", "h-0");
    queue(core, ["t-1"], (id) => ({ ...inTask(id), seq: 401 }));
    const handed = spyParentHosts(core);
    // So the start's catch-up carries both, with a message the Worker never had.
    socket.emitServerMessage({
      type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-5", launchId: "launch-5", config,
      resumeMessages: [{ ...inTask("h-0"), seq: 400 }, { ...inTask("t-1"), seq: 401 }, { ...inChannel("c-1"), seq: 9 }],
    } as ServerToMachineMessage);
    await waitFor(() => handed.some((each) => each.id === "t-1"), "the hand-back");
    await waitFor(() => ["about h-0", "about t-1", "about c-1"].every((text) => parentInputs.join("\n").includes(text)), "the parent's model");
    const all = parentInputs.join("\n");
    const count = (text: string) => all.split(text).length - 1;
    assert.equal(count("about t-1"), 1, "t-1 once: through the hand-back, not the catch-up as well");
    assert.equal(count("about h-0"), 1, "handed back already, still unread: once, through the catch-up");
    assert.equal(count("about c-1"), 1, "the rest of the catch-up stays");
    assert.deepEqual(handed.filter((each) => each.id === "t-1").map((each) => each.deliveryId), ["worker-handback:t-1"]);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), []);
  });
});

test("hand-back: the parent's host itself reports the read (agent:model-seen of its launch) when the model is shown a handed-back message in full; for a notice it reports nothing, as for any delivery", { skip: process.platform === "win32" }, async () => {
  for (const focused of [true, false]) {
    await withCore(async ({ core, socket, config, parentInputs, ofType }) => {
      await stopParent(core, socket);
      queue(core, ["t-1"], (id) => ({ ...inTask(id), seq: 401, ...(focused ? { focused: true as const } : {}) }));
      const handed = spyParentHosts(core);
      const before = ofType("agent:model-seen").length;
      socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-5", launchId: "launch-5", config } as ServerToMachineMessage);
      await waitFor(() => handed.some((each) => each.id === "t-1" && each.deliveryId === "worker-handback:t-1"), "the hand-back");
      await waitFor(() => parentInputs.join("\n").includes("about t-1"), "the parent's model");
      if (focused) {
        assert.ok(parentInputs.some((input) => input.startsWith("New message received:") && input.includes("about t-1")), "shown in full");
        await waitFor(() => ofType("agent:model-seen").length > before, "the host's read report");
        assert.deepEqual(ofType("agent:model-seen").slice(before), [{ type: "agent:model-seen", agentId: "agent-1", launchId: "launch-5", items: [{ channelId: "ch-1", seqs: [401] }] }]);
      } else {
        assert.ok(parentInputs.some((input) => input.includes("Raft inbox notice") && input.includes("about t-1")), "a notice: the agent reads it with the CLI");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.deepEqual(ofType("agent:model-seen").slice(before), [], "nothing reported for a notice");
      }
    }, { agentFocus: true });
  }
});

test("hand-back: the host took it, the agent stopped before the model was shown it; no read was reported, and the next start's catch-up delivers it once", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, config, parentInputs, ofType }) => {
    const workers = core.workerHost!;
    await stopParent(core, socket);
    queue(core, ["t-1"], (id) => ({ ...inTask(id), seq: 401, focused: true as const }));
    // The host takes it into its queue and the model is never shown it.
    const handed = spyParentHosts(core, (deliveryId) => (deliveryId === "worker-handback:t-1" ? true : undefined));
    socket.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-5", launchId: "launch-5", config } as ServerToMachineMessage);
    await waitFor(() => handed.some((each) => each.deliveryId === "worker-handback:t-1"), "the host's take");
    await waitFor(() => workers.parentInbox.pendingHandBack("agent-1").length === 0, "the record of the take");
    await stopParent(core, socket);
    assert.ok(!parentInputs.join("\n").includes("about t-1"), "never shown");
    const seen401 = () => ofType("agent:model-seen").filter((frame) => frame.items.some((item) => item.seqs.includes(401)));
    assert.deepEqual(seen401(), [], "no read reported: the Server still has it unread");

    // So the next start's catch-up carries it again.
    socket.emitServerMessage({
      type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-6", launchId: "launch-6", config,
      resumeMessages: [{ ...inTask("t-1"), seq: 401, focused: true }],
    } as ServerToMachineMessage);
    await waitFor(() => parentInputs.join("\n").includes("about t-1"), "the parent's model");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(parentInputs.join("\n").split("about t-1").length - 1, 1, "once");
    assert.equal(handed.filter((each) => each.id === "t-1").length, 1, "not handed back a second time");
  }, { agentFocus: true });
});

async function stopParent(core: DaemonCore, socket: FakeWebSocket): Promise<void> {
  socket.emitServerMessage({ type: "agent:stop", agentId: "agent-1" });
  const hosts = (core as unknown as { agentHosts: { getRunningAgentIds(): string[]; holdsAgentStart(agentId: string): boolean } }).agentHosts;
  await waitFor(() => !hosts.getRunningAgentIds().includes("agent-1") && !hosts.holdsAgentStart("agent-1"), "the stop");
}

/** A request through the daemon's proxy with a launch's token, as its `raft` CLI sends it. */
async function viaProxy(wrapper: { url: string; token: string }, method: "GET" | "POST", route: string, body?: unknown) {
  const response = await fetch(`${wrapper.url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${wrapper.token}`, "X-Agent-Id": "agent-1", "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

test("raft worker through the daemon core: start -> list -> send -> report -> end, as the parent's and the Worker's own launches", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, deliver, acked, workerInputs, parentInputs, wrappers }) => {
    const parent = (await wrappers()).find((each) => each.file.includes(`${path.sep}agent-1${path.sep}launch-1${path.sep}`));
    assert.ok(parent, "the parent's wrapper");
    const started = await viaProxy(parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD: plan it", rule: "tasks go out", taskSourceMessageId: SOURCE, taskTitle: "Plan" });
    assert.deepEqual([started.status, started.json], [200, { worker: "w1", object: "#general:#7", sourceThread: `#general:${SOURCE.slice(0, 8)}`, runtime: "grok", model: null, reasoningEffort: null, sameAsYours: true }]);
    await waitFor(() => workerInputs.length === 1, "the Worker's first input");
    assert.match(workerInputs[0]!, /^You are working for @grok-agent on one task conversation: #general:#7 \(task "Plan"\)\./);
    // The Worker's own launch dir (cli-transport/<agent>_worker_<name>/<launch>/raft), never the parent's.
    const worker = (await wrappers()).find((each) => each.file.includes(`${path.sep}agent-1_worker_w1${path.sep}worker-w1-`));
    assert.ok(worker, "the Worker's own wrapper");

    // A delivery of its task conversation is the Worker's (routed and counted), not the parent's.
    const taken = deliver(inTask("t-1"));
    await waitFor(() => acked(taken), "custody");
    const listed = (await viaProxy(parent, "GET", "/internal/agent-api/worker/list")).json.workers as Array<{ object: string; worker: string; rule: string }>;
    assert.deepEqual(listed.map(({ object, worker: name, rule }) => ({ object, worker: name, rule })), [{ object: "#general:#7", worker: "w1", rule: "tasks go out" }]);
    assert.deepEqual((await viaProxy(parent, "POST", "/internal/agent-api/worker/send", { to: "w1", text: "the vault has it" })).json, { worker: "w1", object: "#general:#7", landed: "into_turn" });
    assert.deepEqual((await viaProxy(worker, "POST", "/internal/agent-api/worker/report", { kind: "out_of_scope", text: "@bob wants #announcements too." })).json, { parentHandle: "grok-agent" });
    assert.equal((await viaProxy(worker, "GET", "/internal/agent-api/worker/list")).json.error, "raft worker list is for @grok-agent, not for a Worker.\nNext: to tell @grok-agent something, raft worker report --kind <kind>; when you are finished, raft worker end.");
    const ended = await viaProxy(worker, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Planned.\nWorth remembering:\n- nothing" });
    assert.deepEqual(ended.json, { object: "#general:#7", parentHandle: "grok-agent", waitingOn: null });
    // Its HOLD turn is stopped by its end's grace or the next stop; the object is the parent's at once.
    const after = deliver(inTask("t-2"));
    await waitFor(() => acked(after) && parentInputs.join("\n").includes("t-2"), "the parent's again");
    // Its report and its end woke the parent: each reached its model as raft inbox read prints it, in order, and is read.
    await waitFor(() => parentInputs.join("\n").includes("w1 (#general:#7) ended: done."), "the end item reached the parent");
    const all = parentInputs.join("\n");
    const report = all.indexOf("type=system] w1 (#general:#7) reported out_of_scope:\n  │ @bob wants #announcements too.");
    const end = all.indexOf("type=system] w1 (#general:#7) ended: done.");
    assert.ok(report >= 0 && end > report, all);
    await waitFor(() => core.workerHost!.parentInbox.rows("agent-1").length === 0, "both items read once taken");
    assert.deepEqual(core.workerHost!.parentInbox.read("agent-1", "worker:w1")!.items, [], "nothing unread is left to read");
  });
});

test("the Workers panel: a snapshot soon after a start with its row; a person's Stop ends it, tells the parent who did, and a fresh snapshot leaves it out; a second Stop answers not_found", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, parentInputs, ofType }) => {
    assert.ok(ofType("ready").some((ready) => (ready as { capabilities?: string[] }).capabilities?.includes("agent:worker-stop")), "the Stop capability");
    const workers = core.workerHost!;
    assert.equal(await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD: plan it", rule: "tasks go out", taskTitle: "Plan", object: { target: "#general:#7", taskSourceMessageId: SOURCE } }), "w1");
    type Snapshot = Extract<MachineToServerMessage, { type: "machine:workers:snapshot" }>;
    const live = () => ofType("machine:workers:snapshot").filter((each: Snapshot) => each.snapshot.workers.some((row) => row.worker === "w1" && row.state === "running"));
    await waitFor(() => live().length > 0, "a snapshot with w1 running", 5_000);
    const { since, ...row } = live()[0]!.snapshot.workers[0]!;
    // The parent's model is Raft's "default": no model is shown.
    assert.deepEqual(row, { agentId: "agent-1", worker: "w1", object: "#general:#7", objectKind: "task", runtime: "grok", taskTitle: "Plan", rule: "tasks go out", state: "running" });
    // A server without SERVER_CAPABILITY_WORKER_EVENTS_V1 (its strict parse would drop a snapshot with fields it does not know): no new field, no timeline.
    assert.ok(!("waiting" in live()[0]!.snapshot));
    assert.equal(ofType("agent:worker:events").length, 0);
    // Its machine:context lacked the capability: nothing is even queued.
    assert.deepEqual(workers.events.queued("agent-1"), []);
    assert.ok(!Number.isNaN(Date.parse(since)));

    socket.emitServerMessage({ type: "agent:worker:stop", requestId: "r1", agentId: "agent-1", worker: "w1", stoppedBy: "alice" });
    const results = () => ofType("agent:worker:stop:result");
    await waitFor(() => results().length === 1, "the Stop's answer");
    assert.deepEqual(results()[0], { type: "agent:worker:stop:result", requestId: "r1", agentId: "agent-1", worker: "w1", outcome: "stopped" });
    // The parent did nothing itself: its end item (which wakes it) says who stopped it and not to hand it out again unasked.
    await waitFor(() => parentInputs.join("\n").includes("w1 (#general:#7) ended: @alice stopped it in Raft."), "the parent told");
    const all = parentInputs.join("\n");
    assert.match(all, /ended: @alice stopped it in Raft\.\nIt made no output in its last turn\.\n#general:#7 is back with you[:;] [^\n]+\nDo not hand #general:#7 to a new Worker unless @alice asks you to\./);
    await waitFor(() => ofType("machine:workers:snapshot").at(-1)!.snapshot.workers.length === 0, "a fresh snapshot without it");

    // Idempotent: the same Stop again.
    socket.emitServerMessage({ type: "agent:worker:stop", requestId: "r2", agentId: "agent-1", worker: "w1", stoppedBy: "alice" });
    await waitFor(() => results().length === 2, "the second answer");
    assert.equal(results()[1]!.outcome, "not_found");
  });
});

test("Worker observability: without the server's capability no events go and the snapshot has no new field (the test above); with it, frames go, an ack forgets them, and the snapshot carries the new fields", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, ofType, deliver }) => {
    assert.ok(ofType("ready").some((ready) => (ready as { capabilities?: string[] }).capabilities?.includes("agent:worker-events")), "the daemon's capability");
    const workers = core.workerHost!;
    assert.equal(await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD: plan it", object: { target: "#general:#7", taskSourceMessageId: SOURCE } }), "w1");
    deliver({ ...inTask("p-1"), content: "Any news?" });
    const events = () => ofType("agent:worker:events").flatMap((each) => each.frame.events);
    await waitFor(() => events().some((event) => event.kind === "delivered"), "the timeline sent", 5_000);
    assert.deepEqual(events().slice(0, 1).map((event) => [event.kind, event.seq]), [["handed_out", 1]]);
    assert.ok(events().every((event) => event.ageMs >= 0 && event.launchId.startsWith("worker-w1-")));
    // Its ack: forgotten here.
    const launchId = events()[0]!.launchId;
    const upToSeq = Math.max(...events().map((event) => event.seq));
    socket.emitServerMessage({ type: "agent:worker:events:ack", acks: [{ launchId, upToSeq }] });
    await waitFor(() => workers.events.queued("agent-1").every((event) => event.seq > upToSeq), "acked events forgotten", 5_000);
    // The snapshot: the row's new fields and the waiting list.
    type Snapshot = Extract<MachineToServerMessage, { type: "machine:workers:snapshot" }>;
    const observed = () => ofType("machine:workers:snapshot").filter((each: Snapshot) => each.snapshot.waiting?.some((entry) => entry.messageId === "p-1"));
    await waitFor(() => observed().length > 0, "a snapshot with the waiting message", 5_000);
    const snapshot = observed().at(-1)!.snapshot;
    assert.equal(snapshot.workers[0]!.launchId, launchId);
    assert.ok(snapshot.workers[0]!.doing && typeof snapshot.workers[0]!.queued === "number");
    assert.deepEqual(snapshot.waiting!.map((entry) => [entry.messageId, entry.holder, entry.object, entry.launchId]), [["p-1", "w1", "#general:#7", launchId]]);
  }, {}, [SERVER_CAPABILITY_WORKER_EVENTS_V1]);
});

test("end reports: a start's workerEndReports become the parent's items, reach its running session, and taking one sends end_report_taken at its own seq", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ socket, config, ofType, parentInputs }) => {
    assert.ok(ofType("ready").some((ready) => (ready as { capabilities?: string[] }).capabilities?.includes(DAEMON_CAPABILITY_WORKER_END_REPORT)), "the daemon reads them");
    const launchId = "worker-w3-5f0c1d2e-0000-4000-8000-000000000003";
    socket.emitServerMessage({
      type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-9", launchId: "launch-9", config,
      workerEndReports: [{
        launchId, worker: "w3", object: "#general:#7", endedAt: "2026-11-26T10:00:00.000Z", reason: "stopped",
        report: { head: "w3 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.", tail: "Its files moved with you.", summary: "ended: you moved to another Computer", counts: { repos: 0, reposWithWork: 0, unpushed: 0, changed: 0, untracked: 0, kept: false, incomplete: false } },
      }],
    });
    await waitFor(() => parentInputs.join("\n").includes("w3 (#general:#7) ended: you moved to another Computer."), "the item reached the parent's session", 5_000);
    const taken = () => ofType("agent:worker:events").flatMap((each) => each.frame.events).filter((event) => event.kind === "end_report_taken");
    await waitFor(() => taken().length === 1, "end_report_taken sent", 5_000);
    assert.deepEqual([taken()[0]!.launchId, taken()[0]!.seq, taken()[0]!.worker], [launchId, WORKER_EVENT_END_REPORT_TAKEN_SEQ, "w3"]);
  }, {}, [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_END_REPORT]);
});

test("Worker observability: the daemon offers the ending note and the wait signals; a purge of the channel, or the server's waits:end, settles a waiting message", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, ofType, deliver }) => {
    const caps = (ofType("ready").at(-1) as { capabilities?: string[] }).capabilities ?? [];
    assert.ok(caps.includes("agent:worker-ending-note") && caps.includes("agent:worker-wait-signals"), caps.join(","));
    const workers = core.workerHost!;
    assert.equal(await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD: plan it", object: { target: "#general:#7", taskSourceMessageId: SOURCE } }), "w1");
    deliver({ ...inTask("p-1"), channel_id: "ch-task" });
    deliver({ ...inTask("p-2"), channel_id: "ch-task" });
    await waitFor(() => workers.events.waitingOf("agent-1").length === 2, "both waiting");
    socket.emitServerMessage({ type: "agent:worker:waits:end", agentId: "agent-1", how: "deleted", messageIds: ["p-1"] });
    await waitFor(() => workers.events.waitingOf("agent-1").map((entry) => entry.messageId).join() === "p-2", "p-1 deleted");
    socket.emitServerMessage({ type: "agent:inbox:purge", agentId: "agent-1", channelIds: ["ch-task"], reason: "channel_membership_removed" });
    await waitFor(() => workers.events.waitingOf("agent-1").length === 0, "the agent left: p-2 settled");
  }, {}, [SERVER_CAPABILITY_WORKER_EVENTS_V1]);
});

test("agent:inbox:purge with messageIds/messageUpdates mutates Worker queues and does not settle waits as agent_left when channelIds is empty", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ core, socket, deliver }) => {
    const workers = core.workerHost!;
    assert.equal(await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD: plan it", object: { target: "#general:#7", taskSourceMessageId: SOURCE } }), "w1");
    deliver({ ...inTask("p-del"), channel_id: "ch-task", content: "OLD_DEL_TEXT" });
    deliver({ ...inTask("p-edit"), channel_id: "ch-task", content: "OLD_EDIT_TEXT" });
    await waitFor(() => workers.events.waitingOf("agent-1").length === 2, "both waiting");

    socket.emitServerMessage({
      type: "agent:inbox:purge",
      agentId: "agent-1",
      channelIds: [],
      messageIds: ["p-del"],
      messageUpdates: [{ messageId: "p-edit", content: "NEW_EDIT_TEXT", editedAt: "2026-12-02T20:09:00.000Z" }],
      reason: "message_edited",
    });
    // Empty channelIds must NOT trigger agent_left wait settling on p-edit.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(workers.events.waitingOf("agent-1").length, 2, "empty channelIds did not settle waits as agent_left");
    const hosted = [...((workers as any).workers as Map<string, any>).values()][0];
    assert.ok(hosted, "worker is live");
    const unfinished = hosted.deliveries.unfinished() as Array<{ message_id?: string; content: string; edited_at?: string }>;
    assert.deepEqual(
      unfinished.map((m) => [m.message_id, m.content, m.edited_at]),
      [["p-edit", "NEW_EDIT_TEXT", "2026-12-02T20:09:00.000Z"]],
      "p-del dropped and p-edit updated in place inside Worker custody",
    );
    assert.equal(hosted.answerWatch.has("p-del"), false, "deleted message answerWatch timer cleared");
    assert.equal(hosted.answerWatch.has("p-edit"), true, "edited message keeps its answerWatch timer");
  }, {}, [SERVER_CAPABILITY_WORKER_EVENTS_V1]);
});

test("#22: the daemon's ready says agent:worker-holdings (part 6: it answers delegate / undelegate)", { skip: process.platform === "win32" }, async () => {
  await withCore(async ({ ofType }) => {
    const readies = ofType("ready") as Array<{ capabilities?: string[] }>;
    assert.ok(readies.length > 0 && readies.every((ready) => Array.isArray(ready.capabilities)), "a ready with its capabilities");
    assert.equal(readies.every((ready) => ready.capabilities!.includes(DAEMON_CAPABILITY_WORKER_HOLDINGS)), true);
  });
});

