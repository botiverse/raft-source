// #431 at the core boundary: the daemon asks for scope attestations on its
// socket only after a `machine:context` advertising the capability and its
// own `ready`, routes the server's answer back, and sends what waits over
// HTTP when the socket closes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1, type ServerToMachineMessage } from "@botiverse/raft-shared";
import { DaemonCore } from "./core";
import type { WebSocketLike } from "./connection";
import { requestDaemonScopeAttestation } from "./directUploadCapability";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: Array<{ type?: string; requestId?: string }> = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitOpen(): void { this.readyState = 1; this.emit("open"); }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
  requests() { return this.sent.filter((msg) => msg.type === "machine:scope_attestation:request"); }
}

const SERVER_URL = "https://daemon.example.com";
let coreSeq = 0;
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function withCore(fn: (ctx: { socket: FakeWebSocket; apiKey: string }) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-daemon-scope-attestation-"));
  const sockets: FakeWebSocket[] = [];
  const apiKey = `sk_computer_scope_${process.pid}_${++coreSeq}`;
  const core = new DaemonCore({
    serverUrl: SERVER_URL,
    apiKey,
    dataDir,
    runtimeDetector: () => ({ ids: [], versions: {} }),
    connectionOptions: { wsFactory: () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket; } },
  });
  try {
    core.start();
    const socket = sockets[0]!;
    socket.emitOpen();
    for (let i = 0; i < 100 && !socket.sent.some((msg) => msg.type === "ready"); i += 1) await tick();
    assert.ok(socket.sent.some((msg) => msg.type === "ready"), "the daemon sent its ready");
    await fn({ socket, apiKey });
  } finally {
    await core.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

const grant = {
  attestation: "signed-over-socket",
  scope: "daemon-trace-bundle:create",
  audience: "trace-ingest-worker",
  resource: "servers/s/machines/m/trace-bundles",
  expiresAt: "2026-12-08T00:02:00.000Z",
};

function httpRecorder() {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify({ ...grant, attestation: "signed-over-http" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { calls, fetchImpl };
}

test("after a capable context and the ready, the attestation comes over the socket; a closed socket sends what waits to HTTP", async () => {
  await withCore(async ({ socket, apiKey }) => {
    const http = httpRecorder();
    const ask = () => requestDaemonScopeAttestation({ serverUrl: SERVER_URL, apiKey, scope: "daemon-trace-bundle:create", fetchImpl: http.fetchImpl });

    // No context yet: HTTP.
    assert.equal((await ask()).attestation, "signed-over-http");
    assert.equal(socket.requests().length, 0);

    socket.emitServerMessage({ type: "machine:context", machineId: "machine-test", serverId: "server-test", capabilities: [SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1] });
    await tick();
    const viaSocket = ask();
    await tick();
    const [request] = socket.requests();
    assert.ok(request?.requestId);
    socket.emitServerMessage({ type: "machine:scope_attestation:result", requestId: request.requestId, outcome: "signed", grant });
    assert.equal((await viaSocket).attestation, "signed-over-socket");
    assert.equal(http.calls.length, 1);

    const waiting = ask();
    await tick();
    assert.equal(socket.requests().length, 2);
    socket.terminate();
    assert.equal((await waiting).attestation, "signed-over-http");
    assert.equal(http.calls.length, 2);
  });
});
