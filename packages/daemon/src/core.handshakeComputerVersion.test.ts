// task #432: a daemon running under a Computer sends the Computer's version on
// the `/daemon/connect` upgrade request, so a Server can let an upgraded
// Computer through before `ready`. A standalone daemon has no Computer version
// and sends no such header.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER } from "@botiverse/raft-shared";
import { DaemonCore } from "./core";
import type { WebSocketLike } from "./connection";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  send(): void {}
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
}

async function upgradeHeadersFor(computerVersion: string | undefined): Promise<Record<string, string> | undefined> {
  const root = await mkdtemp(path.join(os.tmpdir(), "raft-daemon-handshake-version-"));
  let headers: Record<string, string> | undefined;
  const core = new DaemonCore({
    serverUrl: "https://api.raft.build",
    apiKey: `sk_computer_handshake_version_${process.pid}`,
    slockHome: root,
    dataDir: path.join(root, "agents"),
    machineStateDir: path.join(root, "machines"),
    runtimeDetector: () => ({ ids: [], versions: {} }),
    ...(computerVersion !== undefined ? { computerVersion } : {}),
    connectionOptions: {
      wsFactory: (_url, options) => {
        headers = options?.headers as Record<string, string> | undefined;
        return new FakeWebSocket();
      },
    },
  });
  try {
    core.start();
    return headers;
  } finally {
    await core.stop();
    await rm(root, { recursive: true, force: true });
  }
}

test("a daemon under a Computer sends the Computer version on the upgrade request", async () => {
  const headers = await upgradeHeadersFor("1.54.0");
  assert.equal(headers?.[RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER], "1.54.0");
  assert.equal(headers?.Authorization, `Bearer sk_computer_handshake_version_${process.pid}`);
});

test("a standalone daemon sends no Computer version header", async () => {
  const headers = await upgradeHeadersFor(undefined);
  assert.ok(headers);
  assert.equal(RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER in headers, false);
});
