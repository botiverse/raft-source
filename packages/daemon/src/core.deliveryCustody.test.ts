// #136 through the daemon core: `ready` advertises ack on take (with its
// daemonInstanceId); to a server that reads delivery holds an OAR agent's
// delivery is acked once the runtime took it (grok steers it into a running
// turn), a hold is stated before its deliveries go back, and stated again
// after the ready of every new connection. Pending renewals are the host's
// (oarAgentHost.deliveryCustody.test.ts).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1,
  SERVER_CAPABILITY_DELIVERY_HOLD_V1,
  SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1,
  type AgentConfig,
  type MachineToServerMessage,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import type { WebSocketLike } from "./connection";
import { DaemonCore } from "./core";
import { installDaemonFetchMockForTests } from "./daemonFetch";
import { providerLimitCredentialKey } from "./providerLimitLedger";
import type { ProviderLimitLedgerService } from "./providerLimitLedgerService";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

function openServer(socket: FakeWebSocket, capabilities: string[]): void {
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

type Sent = MachineToServerMessage;

async function withCore(capabilities: string[], fn: (ctx: {
  core: DaemonCore;
  sockets: FakeWebSocket[];
  config: AgentConfig;
  inputs: string[];
  openHold: () => void;
  ofType<T extends Sent["type"]>(type: T, socket?: FakeWebSocket): Array<Extract<Sent, { type: T }>>;
  deliver(id: string, socket?: FakeWebSocket): number;
}) => Promise<void>): Promise<void> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "slock-daemon-custody-"));
  const binDir = path.join(rootDir, "bin");
  await mkdir(binDir, { recursive: true });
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
  const inputs: string[] = [];
  let openHold!: () => void;
  const held = new Promise<void>((resolve) => { openHold = resolve; });
  // `HOLD` keeps the turn running until the test opens it.
  const runtime = scriptedRuntime({ turn: async (turn) => { inputs.push(turn.input); if (turn.input.includes("HOLD")) await held; turn.say("ok"); } });
  const sockets: FakeWebSocket[] = [];
  const core = new DaemonCore({
    serverUrl: "https://daemon.example.com",
    apiKey: "sk_machine_test",
    dataDir: path.join(rootDir, "agents"),
    slockHome: rootDir,
    slockCliPath: process.execPath,
    oarHost: true,
    runtimeDetector: () => ({ ids: ["grok"], versions: { grok: "grok 1.0.77" } }),
    openOarSession: (launch) => runtime.session({ kind: "available", via: "bundled" }, launch.options),
    connectionOptions: {
      wsFactory: () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket; },
      minReconnectDelayMs: 10,
    },
  });
  const config: AgentConfig = {
    name: "grok-agent", displayName: "Grok Agent", description: "test agent", model: "default", runtime: "grok", reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "https://daemon.example.com", authToken: "", agentCredentialKey: "sk_agent_existing", runtimeHost: "oar",
  };
  try {
    core.start();
    openServer(sockets[0]!, capabilities);
    const ofType = <T extends Sent["type"]>(type: T, socket = sockets.at(-1)!) => (socket.sent as Sent[]).filter((msg): msg is Extract<Sent, { type: T }> => msg.type === type);
    await waitFor(() => ofType("ready").length > 0, "ready");
    sockets[0]!.emitServerMessage({ type: "agent:start", agentId: "agent-1", startDispatchId: "dispatch-1", launchId: "launch-1", config });
    await waitFor(() => inputs.length === 1 && ofType("agent:runtime:outcome").length === 1, "the first turn");
    let seq = 200;
    const deliver = (id: string, socket = sockets.at(-1)!) => {
      seq += 1;
      socket.emitServerMessage({ type: "agent:deliver", agentId: "agent-1", seq, deliveryId: `delivery-${seq}`, message: { channel_id: "ch-1", channel_name: "general", channel_type: "channel", sender_id: "u-1", sender_name: "richard", sender_type: "human", timestamp: new Date().toISOString(), content: `about ${id}`, message_id: id, seq } });
      return seq;
    };
    await fn({ core, sockets, config, inputs, openHold, ofType, deliver });
  } finally {
    openHold();
    restoreFetch();
    await core.stop();
    process.env.PATH = previousPath;
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("to a server that reads delivery holds: acked on take, pending while a turn runs, the hold stated before the hand-back and again after a new connection's ready", { skip: process.platform === "win32" }, async () => {
  await withCore([SERVER_CAPABILITY_DELIVERY_HOLD_V1], async ({ core, sockets, config, inputs, openHold, ofType, deliver }) => {
    const ready = ofType("ready")[0]!;
    assert.ok(ready.capabilities?.includes(DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1));
    assert.ok(ready.daemonInstanceId, "the ready names the daemon instance the hold records name");

    const busy = deliver("HOLD-1");
    await waitFor(() => inputs.length === 2, "the busy turn");
    await waitFor(() => ofType("agent:deliver:ack").some((ack) => ack.seq === busy), "acked once taken");

    const ledger = (core as unknown as { providerLimitLedgerService: ProviderLimitLedgerService }).providerLimitLedgerService.ledger;
    ledger.record(providerLimitCredentialKey("agent-1", config), { attempts: 1, reason: "quota", untilMs: Date.now() + 60 * 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    const first = sockets[0]!;
    await waitFor(() => ofType("agent:delivery:hold").length === 1, "the hold stated");
    const waiting = deliver("m-wait");
    await waitFor(() => ofType("agent:delivery:rejected").some((frame) => frame.seq === waiting && frame.reason === "held" && frame.deliveryId === `delivery-${waiting}`), "handed back held");
    const sent = first.sent as Sent[];
    const holdAt = sent.findIndex((msg) => msg.type === "agent:delivery:hold");
    assert.ok(holdAt >= 0 && holdAt < sent.findIndex((msg) => msg.type === "agent:delivery:rejected"), "the hold frame first");
    assert.equal((sent[holdAt] as Extract<Sent, { type: "agent:delivery:hold" }>).state, "held");
    assert.equal(ofType("agent:deliver:ack").some((ack) => ack.seq === waiting), false);
    assert.ok(!inputs.some((input) => input.includes("m-wait")));

    // A ready on the same connection (a runtime rescan re-emits it): the hold follows it again.
    const holdsBefore = ofType("agent:delivery:hold").length;
    const readiesBefore = ofType("ready").length;
    first.emitServerMessage({ type: "machine:runtimes:rescan" });
    await waitFor(() => ofType("ready").length > readiesBefore, "the rescan's ready");
    await waitFor(() => ofType("agent:delivery:hold").length > holdsBefore, "restated after that ready");
    const types = (first.sent as Sent[]).map((msg) => msg.type);
    assert.ok(types.lastIndexOf("agent:delivery:hold") > types.lastIndexOf("ready"), "after the ready, not only after a machine:context");

    // A new connection: its ready, then the hold again.
    first.close();
    await waitFor(() => sockets.length === 2, "reconnect", 15_000);
    openServer(sockets[1]!, [SERVER_CAPABILITY_DELIVERY_HOLD_V1]);
    await waitFor(() => ofType("ready").length > 0 && ofType("agent:delivery:hold").length > 0, "restated after the ready");
    const second = sockets[1]!.sent as Sent[];
    const lastReady = second.map((msg) => msg.type).lastIndexOf("ready");
    assert.ok(second.slice(lastReady).some((msg) => msg.type === "agent:delivery:hold" && msg.state === "held"), "a hold frame follows the ready");
    openHold();
  });
});

test("to a server that does not read delivery holds: acked on custody, nothing pending, no hold frame", { skip: process.platform === "win32" }, async () => {
  await withCore([], async ({ inputs, ofType, deliver }) => {
    assert.ok(ofType("ready")[0]!.capabilities?.includes(DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1), "advertised whatever the server");
    deliver("HOLD-1");
    await waitFor(() => inputs.length === 2, "the busy turn");
    const waiting = deliver("m-wait");
    await waitFor(() => ofType("agent:deliver:ack").some((ack) => ack.seq === waiting), "acked on custody, mid-turn");
    assert.equal(ofType("agent:delivery:pending").length, 0);
    assert.equal(ofType("agent:delivery:hold").length, 0);
  });
});
