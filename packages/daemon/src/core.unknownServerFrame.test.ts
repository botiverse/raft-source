// A Server frame this daemon has no handler for is ignored: no throw, no
// disconnect, and the connection keeps serving the frames after it. An older
// or self-hosted Server can still send frame types a newer daemon dropped
// (e.g. `reminder.fire_receipt.ack`, removed in #148 wave 3), or one added
// after this daemon was built.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DaemonCore } from "./core";
import type { WebSocketLike } from "./connection";
import { subscribeDaemonLogs, type DaemonLogEvent } from "./logger";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  closes = 0;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.closes += 1; this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.closes += 1; this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitOpen(): void { this.readyState = 1; this.emit("open"); }
  emitServerFrame(frame: Record<string, unknown>): void { this.emit("message", Buffer.from(JSON.stringify(frame))); }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("an unknown Server frame type is ignored and the connection keeps working", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "raft-daemon-unknown-frame-"));
  let socket!: FakeWebSocket;
  const errors: DaemonLogEvent[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => {
    if (event.level === "ERROR") errors.push(event);
  });
  const core = new DaemonCore({
    serverUrl: "https://api.raft.build",
    apiKey: `sk_machine_unknown_frame_${process.pid}`,
    slockHome: root,
    dataDir: path.join(root, "agents"),
    machineStateDir: path.join(root, "machines"),
    runtimeDetector: () => ({ ids: [], versions: {} }),
    connectionOptions: { wsFactory: () => { socket = new FakeWebSocket(); return socket; } },
  });
  try {
    core.start();
    socket.emitOpen();
    socket.emitServerFrame({ type: "machine:context", machineId: "machine-unknown-frame", serverId: "server-unknown-frame" });
    await tick();

    // The v1 reminder receipt ack an older Server may still send, and a type no daemon knows.
    socket.emitServerFrame({
      type: "reminder.fire_receipt.ack",
      agentId: "agent-unknown-frame",
      reminderId: "22222222-2222-4222-8222-222222222222",
      version: 1,
    });
    socket.emitServerFrame({ type: "server:frame-from-the-future", agentId: "agent-unknown-frame", payload: { a: 1 } });
    await tick();

    assert.equal(socket.closes, 0, "an unknown frame does not close the connection");
    assert.equal(socket.readyState, 1);
    assert.deepEqual(
      errors.map((event) => event.message).filter((message) => message.startsWith("[Daemon] Failed to handle message from server")),
      [],
      "an unknown frame is not a handler failure",
    );

    socket.sent.length = 0;
    socket.emitServerFrame({ type: "ping" });
    await tick();
    assert.ok(socket.sent.some((frame) => frame.type === "pong"), "frames after an unknown one are still handled");
  } finally {
    unsubscribe();
    await core.stop();
    await rm(root, { recursive: true, force: true });
  }
});
