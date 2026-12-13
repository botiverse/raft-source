// #triage:#707: a read over the agent's read budget (the Server's
// agentApiReadBudget) is RATE_LIMITED, retryable, with the wait, from every
// read command alike, as a write's 429 is. The CLI never retries it itself,
// and never tells the agent to run again a command that already wrote.
import assert from "node:assert/strict";
import http from "node:http";

import type { AgentContext } from "./auth/env";
import { ApiClient, resetSentRequestsForTests } from "./client";
import { channelMembersCommand } from "./commands/channel/members";
import { createCommandContext } from "./core/context";
import { CliError } from "./core/errors";
import type { CliIo } from "./core/io";
import { formatErrorEnvelope } from "./core/renderer";

const SENTENCE = "This agent read this too many times in a minute (limit 100). Wait 23 seconds, then read again.";

function readRefusal(error = SENTENCE): Record<string, unknown> {
  return {
    code: "RATE_LIMITED",
    error,
    retryAfterSeconds: 23,
    details: { operation: "channelMembers", limit: 100, windowSeconds: 60, retryAfterSeconds: 23 },
  };
}

const io: CliIo = {
  stdout: { write: () => true },
  stderr: { write: () => true },
};

async function withServer(
  body: Record<string, unknown>,
  run: (context: AgentContext, requests: string[]) => Promise<void>,
  clientMode: AgentContext["clientMode"] = "self-hosted-runner",
): Promise<void> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(429, { "content-type": "application/json", "retry-after": "23" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  resetSentRequestsForTests();
  try {
    await run({
      agentId: "agent-1",
      serverId: "server-1",
      serverUrl: `http://127.0.0.1:${address.port}`,
      token: "sk_agent_x",
      clientMode,
      secretSource: clientMode === "managed-runner" ? "agent-proxy-token-file" : "profile-credential-file",
      activeCapabilities: null,
    }, requests);
  } finally {
    resetSentRequestsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a read command over its read budget fails RATE_LIMITED, retryable, with the Server's sentence and the wait", async () => {
  await withServer(readRefusal(), async (context, requests) => {
    const ctx = createCommandContext({ io, loadAgentContext: () => context, createApiClient: (c) => new ApiClient(c) });
    const error = await Promise.resolve(channelMembersCommand.handler(ctx, "#ops")).then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.retryable, true);
    assert.equal(error.message, SENTENCE);
    assert.equal(error.suggestedNextAction, "Wait 23 seconds, then run the same command again (the refused request changed nothing).");
    assert.doesNotMatch(formatErrorEnvelope(error), /MEMBERS_FAILED/);
    // Asked once: the CLI does not retry by itself.
    assert.deepEqual(requests, ["GET /internal/agent-api/channel-members?channel=%23ops"]);
  });
});

test("a read's refusal with no one-line sentence names reads, never writes", async () => {
  await withServer(readRefusal("too many\nreads"), async (context) => {
    const error = await new ApiClient(context).request("GET", "/internal/agent-api/history?channel=%23ops")
      .then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.message, "Too many reads of this kind: the limit is 100 per 60 seconds. Retry in 23 seconds.");
  });
});

test("a non-GET's 429 stays the command's to word (a write's wait names what it left behind)", async () => {
  await withServer(readRefusal(), async (context) => {
    const res = await new ApiClient(context).request("POST", "/internal/agent-api/send", { target: "#ops", content: "hi" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 429);
  });
});

test("after this process sent anything but a GET, a read's 429 is the command's own: running it again could repeat a write", async () => {
  await withServer(readRefusal(), async (context) => {
    const client = new ApiClient(context);
    await client.request("POST", "/internal/agent-api/send", { target: "#ops", content: "hi" });
    const res = await new ApiClient(context).request("GET", "/internal/agent-api/history?channel=%23ops");
    assert.equal(res.ok, false);
    assert.equal(res.status, 429);
  });
});

test("an unrelated 429 (no RATE_LIMITED body) is left to the command", async () => {
  await withServer({ error: "slow down" }, async (context) => {
    const res = await new ApiClient(context).request("GET", "/internal/agent-api/history?channel=%23ops");
    assert.equal(res.ok, false);
    assert.equal(res.status, 429);
  });
});

test("a managed runner's read refused by the budget (relayed by its Computer's proxy) is RATE_LIMITED too", async () => {
  await withServer(readRefusal(), async (context) => {
    const error = await new ApiClient(context).request("GET", "/internal/agent-api/history?channel=%23ops")
      .then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.message, SENTENCE);
  }, "managed-runner");
});

test("a binary download refused by the read budget is RATE_LIMITED, retryable, with the wait", async () => {
  await withServer(readRefusal(), async (context) => {
    const error = await new ApiClient(context).requestBinary("GET", "/internal/agent-api/attachments/att-1")
      .then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.retryable, true);
    assert.equal(error.message, SENTENCE);
    assert.match(error.suggestedNextAction ?? "", /^Wait 23 seconds, then run the same command again/);
  });
});
