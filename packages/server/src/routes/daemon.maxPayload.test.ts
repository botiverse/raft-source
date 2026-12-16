import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";

import {
  MACHINE_WS_MAX_PAYLOAD_BYTES,
  createMachineWebSocketUpgradeHandler,
} from "./daemon";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { __resetMachineConnectRateLimitForTests } from "../services/machineConnectRateLimit";

function makeStubOrchestrator(onMessage: (msg: unknown) => void, onDisconnect: (details: unknown) => void): AgentOrchestrator {
  return {
    registerMachine() {},
    isParkedRefusedSocket() {
      return false;
    },
    async handleMachineMessage(_machineId: string, msg: unknown) {
      onMessage(msg);
    },
    async handleMachineDisconnect(_machineId: string, _ws: WebSocket, details: unknown) {
      onDisconnect(details);
    },
  } as unknown as AgentOrchestrator;
}

afterEach(() => {
  __resetMachineConnectRateLimitForTests();
});

test("sets an explicit maxPayload on the /daemon/connect WebSocketServer", () => {
  const handle = createMachineWebSocketUpgradeHandler(
    makeStubOrchestrator(() => {}, () => {}),
  );
  try {
    assert.equal(MACHINE_WS_MAX_PAYLOAD_BYTES, 32 * 1024 * 1024);
    assert.equal(handle.wss.options.maxPayload, MACHINE_WS_MAX_PAYLOAD_BYTES);
  } finally {
    handle.close();
  }
});

test("accepts frames within maxPayload and closes oversized frames with 1009 without dispatching", async () => {
  const received: unknown[] = [];
  const disconnects: unknown[] = [];
  const maxPayloadBytes = 4096;

  const handle = createMachineWebSocketUpgradeHandler(
    makeStubOrchestrator(
      (msg) => received.push(msg),
      (details) => disconnects.push(details),
    ),
    null,
    {
      maxPayloadBytes,
      resolveAuth: async () => ({
        outcome: "accepted",
        principalKind: "computer",
        machine: {
          id: "machine-max-payload",
          serverId: "server-max-payload",
          daemonVersion: "1.67.0",
          computerVersion: "1.67.0",
        },
      }),
    },
  );

  const server = createServer();
  server.on("upgrade", handle.handleUpgrade);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon/connect`, {
      headers: { Authorization: "Bearer sk_computer_test_max_payload" },
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Small valid frame within maxPayload reaches orchestrator.handleMachineMessage.
    ws.send(JSON.stringify({ type: "machine:heartbeat" }));
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for small frame")), 2_000);
      const poll = setInterval(() => {
        if (received.length > 0) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 10);
    });
    assert.deepEqual(received, [{ type: "machine:heartbeat" }]);

    // Oversized frame is rejected with 1009 and never delivered to handleMachineMessage.
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    const oversized = JSON.stringify({
      type: "machine:runtime_models:catalog",
      runtime: "builtin",
      models: [{ id: "m", label: "x".repeat(maxPayloadBytes + 512) }],
    });
    assert.ok(Buffer.byteLength(oversized, "utf8") > maxPayloadBytes);
    ws.send(oversized);

    const closed = await closePromise;
    assert.equal(closed.code, 1009);
    assert.equal(received.length, 1, "oversized frame must not reach handleMachineMessage");
    assert.ok(
      disconnects.some((d) => typeof d === "object" && d !== null && (d as { cause?: string }).cause === "socket_error"),
      "server error handler should record socket_error disconnect",
    );
  } finally {
    handle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
