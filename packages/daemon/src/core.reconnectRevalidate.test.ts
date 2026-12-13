// #proj-runtime:#144 PR 2: Fail-closed disconnect hold and agent-credential
// reconnect revalidation across DaemonCore + OarAgentHost.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1,
  type AgentConfig,
  type AgentInboxRevalidateRequest,
  type AgentInboxRevalidateResponse,
  type AgentMessage,
  type MachineToServerMessage,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import type { WebSocketLike } from "./connection";
import { DaemonCore } from "./core";
import { installDaemonFetchMockForTests } from "./daemonFetch";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

function openAckingServer(socket: FakeWebSocket): void {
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
  socket.emitServerMessage({
    type: "machine:context",
    machineId: "machine-test",
    serverId: "server-test",
    capabilities: [SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1],
  });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface RevalidateCall {
  authHeader: string | null;
  agentIdHeader: string | null;
  body: AgentInboxRevalidateRequest;
}

interface Harness {
  core: DaemonCore;
  inputs: string[];
  revalidateCalls: RevalidateCall[];
  deliver(message: Partial<AgentMessage> & { content: string }): number;
  releaseTurnGate(): void;
  disconnect(): void;
  reconnect(): Promise<FakeWebSocket>;
}

async function withReconnectCore(
  handler: (call: RevalidateCall, signal?: AbortSignal) => Promise<Response> | Response,
  fn: (ctx: Harness) => Promise<void>,
  options: { reconnectRevalidateTimeoutMs?: number } = {},
): Promise<void> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "slock-daemon-reconnect-reval-"));
  const dataDir = path.join(rootDir, "agents");
  const binDir = path.join(rootDir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(binDir, "grok"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(binDir, "grok"), 0o755);

  const revalidateCalls: RevalidateCall[] = [];
  const originalFetch = globalThis.fetch;
  const restoreFetch = installDaemonFetchMockForTests((async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const pathname = url.split("?")[0];
    if (pathname === "https://daemon.example.com/internal/agent-api/mcp/tools") {
      return new Response(JSON.stringify({ catalogVersion: 1, tools: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname === "https://daemon.example.com/internal/agent-api/third-party-events/delivered") {
      return new Response(JSON.stringify({ ok: true, delivered: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname === "https://daemon.example.com/internal/agent-api/inbox/revalidate") {
      const headers = new Headers(init?.headers);
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as AgentInboxRevalidateRequest;
      const call: RevalidateCall = {
        authHeader: headers.get("authorization"),
        agentIdHeader: headers.get("x-agent-id"),
        body: parsedBody,
      };
      revalidateCalls.push(call);
      return handler(call, init?.signal ?? undefined);
    }
    return originalFetch(input, init);
  }) as typeof fetch);

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;

  const { scriptedRuntime } = await import("@botiverse/oar/testing");
  const inputs: string[] = [];
  let releaseGate: (() => void) | null = null;
  let turnIndex = 0;

  // Turn 1 (startup) completes cleanly so agent-1 commits; Turn 2 (triggered by
  // "HOLD_TURN") stays open until releaseTurnGate() is called so subsequent
  // deliveries queue in OarAgentHost.pending.
  const runtime = scriptedRuntime({
    turn: async (turn) => {
      turnIndex += 1;
      inputs.push(turn.input);
      if (turn.input.includes("HOLD_TURN")) {
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
          turn.signal.addEventListener("abort", () => resolve());
        });
      }
      turn.say("done");
    },
  });

  const sockets: FakeWebSocket[] = [];
  const core = new DaemonCore({
    serverUrl: "https://daemon.example.com",
    apiKey: "sk_machine_test",
    dataDir,
    slockHome: rootDir,
    slockCliPath: process.execPath,
    runtimeDetector: () => ({ ids: ["grok"], versions: { grok: "grok 1.0.77" } }),
    openOarSession: async (launch) => {
      const session = await runtime.session({ kind: "available", via: "bundled" }, launch.options);
      return new Proxy(session, {
        get(target, prop) {
          if (prop === "steer") return undefined;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    connectionOptions: {
      minReconnectDelayMs: 25,
      reconnectDelayFor: (backoffMs) => backoffMs,
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
    },
    ...(options.reconnectRevalidateTimeoutMs !== undefined
      ? { reconnectRevalidateTimeoutMs: options.reconnectRevalidateTimeoutMs }
      : {}),
  });

  const config: AgentConfig = {
    name: "grok-agent",
    displayName: "Grok Agent",
    description: "test agent",
    model: "default",
    runtime: "grok",
    reasoningEffort: null,
    envVars: null,
    sessionId: null,
    serverUrl: "https://daemon.example.com",
    authToken: "",
    agentCredentialKey: "sk_agent_secret_runner_key",
    runtimeHost: "oar",
    agentFocus: true,
  };

  const releaseTurnGate = () => {
    const fnRelease = releaseGate;
    releaseGate = null;
    fnRelease?.();
  };

  try {
    core.start();
    const firstSocket = sockets[0]!;
    openAckingServer(firstSocket);
    const ofType = <T extends MachineToServerMessage["type"]>(socket: FakeWebSocket, type: T) =>
      (socket.sent as MachineToServerMessage[]).filter((m): m is Extract<MachineToServerMessage, { type: T }> => m.type === type);

    await waitFor(() => ofType(firstSocket, "ready").length > 0, "daemon ready");
    firstSocket.emitServerMessage({
      type: "agent:start",
      agentId: "agent-1",
      startDispatchId: "dispatch-1",
      launchId: "launch-1",
      config,
    });
    await waitFor(() => inputs.length === 1 && ofType(firstSocket, "agent:runtime:outcome").length === 1, "startup turn committed");

    let seq = 100;
    let activeSocket: FakeWebSocket = firstSocket;
    const deliver = (partial: Partial<AgentMessage> & { content: string }) => {
      seq += 1;
      const message: AgentMessage = {
        channel_id: partial.channel_id ?? "ch-private-1",
        channel_name: partial.channel_name ?? "secret-room",
        channel_type: partial.channel_type ?? "private",
        sender_id: "user-1",
        sender_name: "alice",
        sender_type: "human",
        timestamp: "2026-12-02T20:00:00.000Z",
        focused: true,
        ...partial,
        seq,
      };
      activeSocket.emitServerMessage({
        type: "agent:deliver",
        agentId: "agent-1",
        seq,
        deliveryId: `delivery-${seq}`,
        message,
      });
      return seq;
    };

    // Open Turn 2 and hold it on releaseGate so subsequent deliveries sit in OarAgentHost.pending.
    deliver({ message_id: "msg-trigger-busy", channel_id: "ch-general", channel_name: "general", channel_type: "channel", content: "HOLD_TURN" });
    await waitFor(() => inputs.length === 2 && releaseGate !== null, "busy Turn 2 open");

    let disconnectedAtSocketCount: number | null = null;
    const disconnect = () => {
      // Capture socket count before terminating: DaemonConnection schedules its
      // reconnect timer immediately on close, so wsFactory() may create the next
      // (unopened) FakeWebSocket during an offline sleep before reconnect() runs.
      disconnectedAtSocketCount = sockets.length;
      activeSocket.terminate();
    };

    const reconnect = async (): Promise<FakeWebSocket> => {
      const baseline = disconnectedAtSocketCount ?? sockets.length;
      await waitFor(() => sockets.length > baseline, "reconnect websocket created");
      disconnectedAtSocketCount = null;
      const nextSocket = sockets[sockets.length - 1]!;
      assert.equal(nextSocket.readyState, 0, "replacement websocket must not be opened before reconnect()");
      activeSocket = nextSocket;
      openAckingServer(nextSocket);
      return nextSocket;
    };

    await fn({ core, inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect });
  } finally {
    releaseTurnGate();
    restoreFetch();
    await core.stop();
    process.env.PATH = previousPath;
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("disconnect -> removed from channel -> reconnect: nothing is delivered and check runs as agent credential", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: ["msg-revoked"],
      messageUpdates: [],
    } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-revoked", channel_id: "ch-secret", content: "top secret text" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(inputs.length, 2, "held while Turn 2 is running");

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(inputs.length, 2, "turn ended while disconnected must release nothing");

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "reconnect revalidation called");
      assert.equal(revalidateCalls[0]!.authHeader, "Bearer sk_agent_secret_runner_key", "must use agent's own credential, not machine key");
      assert.equal(revalidateCalls[0]!.agentIdHeader, "agent-1");
      assert.deepEqual(revalidateCalls[0]!.body.items, [{ messageId: "msg-revoked", channelId: "ch-secret" }]);

      // Give host time to flush if anything had survived — nothing should be delivered.
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(inputs.length, 2, "revoked message must never reach the model");
      assert.equal(inputs.join("\n").includes("top secret text"), false);
    },
  );
});

test("turn ends while disconnected: held update stays withheld until reconnect revalidation succeeds", { skip: process.platform === "win32" }, async () => {
  let resolveCheck: ((res: Response) => void) | null = null;
  await withReconnectCore(
    () => new Promise<Response>((resolve) => { resolveCheck = resolve; }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-valid", channel_id: "ch-1", content: "legitimate message" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(inputs.length, 2, "nothing released while disconnected even after turn ends");

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1 && resolveCheck !== null, "revalidation in flight");
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(inputs.length, 2, "still held while revalidation is in flight");

      resolveCheck!(new Response(JSON.stringify({
        dropMessageIds: [],
        messageUpdates: [],
      } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }));

      await waitFor(() => inputs.length === 3, "validated message released after check passes");
      assert.ok(inputs[2]!.includes("legitimate message"));
    },
  );
});

test("reconnect check fails (HTTP 500): held updates are dropped fail-closed and later post-reconnect messages still deliver", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({ error: "db unavailable" }), { status: 500, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-unverified", channel_id: "ch-1", content: "unverified offline payload" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation attempted");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(inputs.length, 2, "failed check must drop held message instead of releasing it");
      assert.equal(inputs.join("\n").includes("unverified offline payload"), false);

      // Fresh message arriving on the new connection flows normally.
      deliver({ message_id: "msg-fresh", channel_id: "ch-1", content: "fresh after reconnect" });
      await waitFor(() => inputs.length === 3, "fresh post-reconnect message delivered");
      assert.ok(inputs[2]!.includes("fresh after reconnect"));
      assert.equal(inputs[2]!.includes("unverified offline payload"), false);
    },
  );
});

test("reconnect check times out: held updates are dropped fail-closed", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    (_call, signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")));
    }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-timeout", channel_id: "ch-1", content: "timed out payload" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      disconnect();
      releaseTurnGate();
      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation started");
      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(inputs.length, 2, "timed out check must drop held message fail-closed");
      assert.equal(inputs.join("\n").includes("timed out payload"), false);
    },
    { reconnectRevalidateTimeoutMs: 120 },
  );
});

test("message edited while disconnected: reconnect delivers edited text and never old text", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: [],
      messageUpdates: [{
        messageId: "msg-edited",
        content: "redacted replacement text",
        editedAt: "2026-12-02T20:05:00.000Z",
      }],
    } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-edited", channel_id: "ch-1", content: "accidental secret before edit" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(inputs.length, 2);

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation called");
      await waitFor(() => inputs.length === 3, "edited message delivered after reconnect");
      assert.ok(inputs[2]!.includes("redacted replacement text"));
      assert.equal(inputs.join("\n").includes("accidental secret before edit"), false);
    },
  );
});

test("malformed reconnect revalidation payload fails closed and drops held updates", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: [123],
      messageUpdates: [],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({ message_id: "msg-corrupt", channel_id: "ch-1", content: "corrupt check payload" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation called");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(inputs.length, 2, "malformed payload must fail closed and drop held message");
      assert.equal(inputs.join("\n").includes("corrupt check payload"), false);
    },
  );
});

test("held third_party_event items revalidate with kind=third_party_event: permitted survives and revoked drops", { skip: process.platform === "win32" }, async () => {
  const keptEventId = "11111111-1111-4111-8111-111111111111";
  const revokedEventId = "22222222-2222-4222-8222-222222222222";
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: [revokedEventId],
      messageUpdates: [],
    } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({
        channel_id: "third-party-agent-events:agent-1",
        channel_name: "third-party-agent-events:agent-1",
        channel_type: "dm",
        sender_id: "stamp",
        sender_name: "stamp",
        sender_type: "third_party_app",
        message_id: keptEventId,
        content: "Third-party notification: PR #18011 approved",
        third_party_event: {
          id: keptEventId,
          kind: "notification",
          client_id: "stamp",
          client_name: "Stamp",
          payload_hash: "0".repeat(64),
          payload: {},
          expires_at: "2026-12-03T00:00:00.000Z",
          source: { client_id: "stamp", client_name: "Stamp", oauth_client_id: "oauth-stamp", resource: "urn:raft:test" },
        },
      });
      deliver({
        channel_id: "third-party-agent-events:agent-1",
        channel_name: "third-party-agent-events:agent-1",
        channel_type: "dm",
        sender_id: "system.reaction-notices",
        sender_name: "system.reaction-notices",
        sender_type: "third_party_app",
        message_id: revokedEventId,
        content: "System notification: alice reacted 👍 to your message: secret quote",
        third_party_event: {
          id: revokedEventId,
          kind: "notification",
          client_id: "system.reaction-notices",
          client_name: "system.reaction-notices",
          system_app: "system.reaction-notices",
          payload_hash: "0".repeat(64),
          payload: {},
          expires_at: "2026-12-03T00:00:00.000Z",
          source: { client_id: "system.reaction-notices", client_name: "system.reaction-notices", oauth_client_id: "system.reaction-notices", resource: "urn:raft:test" },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(inputs.length, 2);

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(inputs.length, 2);

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation called for third_party_events");
      assert.deepEqual(revalidateCalls[0]!.body.items, [
        { messageId: keptEventId, kind: "third_party_event" },
        { messageId: revokedEventId, kind: "third_party_event" },
      ]);

      await waitFor(() => inputs.length === 3, "permitted third_party_event delivered after reconnect");
      assert.ok(inputs[2]!.includes("PR #18011 approved"));
      assert.equal(inputs.join("\n").includes("secret quote"), false);
    },
  );
});

test("held non-conversation system notices survive reconnect while unverifiable id-less chat messages drop fail-closed", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: [],
      messageUpdates: [],
    } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      // 1. Audited non-conversation system notices (must NOT be lost on reconnect).
      deliver({
        channel_id: "action-cards",
        channel_name: "action-cards",
        channel_type: "channel",
        sender_id: "system",
        sender_name: "system",
        sender_type: "system",
        non_conversation_notice: true,
        content: "ONE_TIME_SECRET_HANDOFF",
      });
      deliver({
        channel_id: "delivery-hold",
        channel_name: "delivery-hold",
        channel_type: "channel",
        sender_id: "system",
        sender_name: "system",
        sender_type: "system",
        message_id: "delivery-hold-owed-agent-1-1234",
        content: "DELIVERY_HOLD_NOTICE",
      });
      // 2. Unverifiable id-less human message (must still drop fail-closed).
      deliver({
        channel_id: "ch-secret",
        channel_name: "secret-room",
        channel_type: "private",
        sender_id: "user-1",
        sender_name: "alice",
        sender_type: "human",
        content: "UNVERIFIABLE_IDLESS_CHAT_SECRET",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(inputs.length, 2);

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(inputs.length, 2);

      await reconnect();
      await waitFor(() => inputs.length === 3, "non-conversation notices delivered after reconnect");
      assert.equal(revalidateCalls.length, 0, "no server refs needed for non-conversation notices");
      assert.ok(inputs[2]!.includes("ONE_TIME_SECRET_HANDOFF"));
      assert.ok(inputs[2]!.includes("DELIVERY_HOLD_NOTICE"));
      assert.equal(inputs.join("\n").includes("UNVERIFIABLE_IDLESS_CHAT_SECRET"), false);
    },
  );
});

test("held Computer-local system.reminder (app-inbox) stays held while disconnected and delivers after reconnect on OAR", { skip: process.platform === "win32" }, async () => {
  await withReconnectCore(
    () => new Response(JSON.stringify({
      dropMessageIds: [],
      messageUpdates: [],
    } satisfies AgentInboxRevalidateResponse), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ core, inputs, releaseTurnGate, disconnect, reconnect }) => {
      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 60));

      const inbox = (core as unknown as {
        getAgentAppInbox: (id: string) => {
          mint: (input: Record<string, unknown>) => { ok: true; item: unknown } | { ok: false };
        };
      }).getAgentAppInbox("agent-1");
      const mint = inbox.mint({
        appId: "system.reminder",
        notificationClass: "due",
        sourceRef: { kind: "reminder", id: "33333333-3333-4333-8333-333333333333", revision: "1" },
        title: "Check deployment health",
        summary: "Reminder due",
      });
      assert.equal(mint.ok, true);
      if (!mint.ok) return;

      // Reminder fires while disconnected -> queued in OAR pending as app-inbox rawInput, held offline.
      const notifyPromise = (core as unknown as {
        agentHosts: { notifyAgentAppInbox: (id: string, item: unknown) => Promise<boolean> };
      }).agentHosts.notifyAgentAppInbox("agent-1", mint.item);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(inputs.length, 2, "reminder notice held while disconnected");

      await reconnect();
      await waitFor(() => inputs.length >= 3, "reminder delivered after reconnect");
      assert.equal(await notifyPromise, true);
      assert.match(inputs[2]!, /App items pending: 1|Check deployment health/);
    },
  );
});

test("failClosed with mixed items drops chat + third_party_event + id-less third_party_event while keeping non-conversation notice", { skip: process.platform === "win32" }, async () => {
  const eventId = "55555555-5555-4555-8555-555555555555";
  await withReconnectCore(
    () => new Response(JSON.stringify({ error: "server unavailable" }), { status: 503, headers: { "content-type": "application/json" } }),
    async ({ inputs, revalidateCalls, deliver, releaseTurnGate, disconnect, reconnect }) => {
      deliver({
        message_id: "66666666-6666-4666-8666-666666666666",
        channel_id: "ch-secret",
        content: "FAIL_CLOSED_CHAT_SECRET",
      });
      deliver({
        channel_id: "third-party-agent-events:agent-1",
        channel_name: "third-party-agent-events:agent-1",
        channel_type: "dm",
        sender_id: "system.reaction-notices",
        sender_name: "system.reaction-notices",
        sender_type: "third_party_app",
        message_id: eventId,
        content: "FAIL_CLOSED_EVENT_SECRET",
        third_party_event: {
          id: eventId,
          kind: "notification",
          client_id: "system.reaction-notices",
          client_name: "system.reaction-notices",
          system_app: "system.reaction-notices",
          payload_hash: "0".repeat(64),
          payload: {},
          expires_at: "2026-12-03T00:00:00.000Z",
          source: { client_id: "system.reaction-notices", client_name: "system.reaction-notices", oauth_client_id: "system.reaction-notices", resource: "urn:raft:test" },
        },
      });
      // Malformed id-less third_party_event must also drop fail-closed.
      deliver({
        channel_id: "third-party-agent-events:agent-1",
        channel_name: "third-party-agent-events:agent-1",
        channel_type: "dm",
        sender_id: "third-party",
        sender_name: "third-party",
        sender_type: "third_party_app",
        content: "FAIL_CLOSED_IDLESS_EVENT_SECRET",
        third_party_event: {
          id: "",
          kind: "notification",
          client_id: "third-party",
          client_name: "Third Party",
          payload_hash: "0".repeat(64),
          payload: {},
          expires_at: "2026-12-03T00:00:00.000Z",
          source: { client_id: "third-party", client_name: "Third Party", oauth_client_id: "oauth-x", resource: "urn:raft:test" },
        },
      });
      deliver({
        channel_id: "system",
        channel_name: "system",
        channel_type: "dm",
        sender_id: "system",
        sender_name: "system",
        sender_type: "system",
        message_id: "runtime-profile-daemon-release-v2",
        content: "SURVIVING_DAEMON_RELEASE_NOTICE",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(inputs.length, 2);

      disconnect();
      releaseTurnGate();
      await new Promise((resolve) => setTimeout(resolve, 80));

      await reconnect();
      await waitFor(() => revalidateCalls.length === 1, "revalidation attempted");
      await waitFor(() => inputs.length === 3, "only non-conversation notice survives failClosed");
      assert.ok(inputs[2]!.includes("SURVIVING_DAEMON_RELEASE_NOTICE"));
      assert.equal(inputs.join("\n").includes("FAIL_CLOSED_CHAT_SECRET"), false);
      assert.equal(inputs.join("\n").includes("FAIL_CLOSED_EVENT_SECRET"), false);
      assert.equal(inputs.join("\n").includes("FAIL_CLOSED_IDLESS_EVENT_SECRET"), false);
    },
  );
});
