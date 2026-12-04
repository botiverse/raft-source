// Worker v1: the Computer proxy's scope refusal is printed as it is, the
// reason and its `Next:` line, from whatever command met it, with no code.
import assert from "node:assert/strict";
import http from "node:http";
import { WORKER_SCOPE_REFUSED_CODE } from "@botiverse/raft-shared/src/agentCliSurface";
import { ApiClient } from "./client";
import { createDaemonApiSurfaceClient } from "./daemonApiPath";
import { CliError } from "./core/errors";
import { formatErrorEnvelope } from "./core/renderer";

const REFUSAL = "You can only post in #eng:#7 while it is delegated to you. #announcements is outside it.\n"
  + "Next: to pass this on to @tenny, run raft worker report --kind out_of_scope, quoting what was asked.";

test("a worker_scope_refused answer is the CLI error, word for word, with no code", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: REFUSAL, code: WORKER_SCOPE_REFUSED_CODE }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const client = new ApiClient({
      agentId: "agent-1",
      serverId: null,
      serverUrl: `http://127.0.0.1:${address.port}`,
      token: "sap_x",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-file",
      activeCapabilities: null,
    });
    for (const [method, path, body] of [["POST", "/internal/agent-api/send", { target: "#announcements", content: "hi" }], ["GET", "/internal/agent-api/history?channel=%23ops", undefined]] as const) {
      const error = await client.request(method, path, body).then(() => assert.fail("refused"), (err: unknown) => err);
      assert.ok(error instanceof CliError, String(error));
      assert.equal(formatErrorEnvelope(error), `Error: ${REFUSAL}\n`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("raft worker start: the daemon's 403 refusal reaches the command as its own text", async () => {
  // The daemon API path (`createDaemonApiSurfaceClient`) used to flatten it to
  // "Daemon API workerStart transport request failed".
  const text = "Workers are not available to you: you run on an older runtime host.\nNext: handle #eng:abcd1234 yourself.";
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url ?? "");
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: text, code: WORKER_SCOPE_REFUSED_CODE }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const client = new ApiClient({
      agentId: "agent-1",
      serverId: null,
      serverUrl: `http://127.0.0.1:${address.port}`,
      token: "sap_x",
      clientMode: "managed-runner",
      secretSource: "agent-proxy-token-file",
      activeCapabilities: null,
    });
    const error = await createDaemonApiSurfaceClient(client).worker.start({ target: "#eng:abcd1234", brief: "Goal: x", workerId: "a".repeat(32) })
      .then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(formatErrorEnvelope(error), `Error: ${text}\n`);
    assert.match(paths[0] ?? "", /\/worker\/start$/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
