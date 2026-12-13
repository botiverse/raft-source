// #raft-architecture:#64 (Tenny's note 4 on #18640): a managed agent claims
// its agent:create_external card's login through this proxy, and the Server's
// answer carries the new agent's raw key. The proxy hands it to the CLI as is
// and writes it nowhere else: not to the daemon log, not to the proxy span,
// not to the inbox coordinator's bookkeeping.
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { afterEach, test, vi } from "vitest";

import { registerAgentCredentialProxy, type AgentProxyInboxCoordinator } from "./agentCredentialProxy";
import { subscribeDaemonLogs } from "./logger";

const CLAIM_PATH = "/internal/agent-api/actions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/external-agent-login/claim";
const RAW_KEY = "sk_agent_claimed_secret_9f3c2e7a41d84b6c";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every call into the coordinator, with its arguments (whatever the method). */
function recordingCoordinator(): { coordinator: AgentProxyInboxCoordinator; calls: unknown[] } {
  const calls: unknown[] = [];
  const coordinator = new Proxy({} as AgentProxyInboxCoordinator, {
    get: (_target, name) => {
      if (name === "then") return undefined;
      return (...args: unknown[]) => {
        calls.push({ name: String(name), args });
        return undefined;
      };
    },
  });
  return { coordinator, calls };
}

async function claimThroughProxy(options: { gzip?: boolean; coordinator?: AgentProxyInboxCoordinator }) {
  const answer = JSON.stringify({
    credentialId: "cred-1",
    apiKey: RAW_KEY,
    scopes: ["read", "send"],
    agentId: "agent-new",
    agentName: "nightly-import",
    serverId: "server-1",
  });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const body = options.gzip ? gzipSync(answer) : Buffer.from(answer);
      res.writeHead(201, {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...(options.gzip ? { "content-encoding": "gzip" } : {}),
      });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const sink = new MemoryTraceSink();
  const logged: string[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => {
    logged.push(event.line, String(event.error ?? ""));
  });
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
  try {
    const handle = await registerAgentCredentialProxy({
      agentId: "agent-proposer",
      launchId: "launch-1",
      serverUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "sk_agent_server_side",
      activeCapabilities: "send,read,tasks",
      tracer: new BasicTracer({ sink }),
      ...(options.coordinator ? { inboxCoordinator: options.coordinator } : {}),
    });
    const res = await fetch(`${handle.proxyUrl}${CLAIM_PATH}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.proxyToken}`, "content-type": "application/json" },
    });
    const text = await res.text();
    // The proxy span ends after the response is written.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { status: res.status, cacheControl: res.headers.get("cache-control"), text, spans: sink.getAllSpans(), logged };
  } finally {
    unsubscribe();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

function assertKeyOnlyInAnswer(result: Awaited<ReturnType<typeof claimThroughProxy>>) {
  assert.equal(result.status, 201, result.text);
  assert.equal(result.cacheControl, "no-store", "no-store reaches the CLI");
  assert.equal(JSON.parse(result.text).apiKey, RAW_KEY, "the CLI gets the key");
  assert.ok(result.spans.some((span) => span.name === "daemon.agent_proxy.request"), "the call was traced");
  assert.ok(!JSON.stringify(result.spans).includes(RAW_KEY), "the raw key is on no span, attribute or event");
  assert.ok(!result.logged.join("\n").includes(RAW_KEY), "the raw key is in no daemon log line");
}

test("a claim's answer reaches the CLI with its key, and the key is in no daemon log or proxy span", async () => {
  assertKeyOnlyInAnswer(await claimThroughProxy({}));
});

test("with an inbox coordinator, the coordinator is handed nothing that holds the key", async () => {
  const { coordinator, calls } = recordingCoordinator();
  const result = await claimThroughProxy({ coordinator });
  assertKeyOnlyInAnswer(result);
  assert.ok(!JSON.stringify(calls).includes(RAW_KEY), "the raw key is in no coordinator call");
});

test("a gzip-encoded answer is decoded for the CLI and still logged and traced without its key", async () => {
  const { coordinator, calls } = recordingCoordinator();
  const result = await claimThroughProxy({ gzip: true, coordinator });
  assertKeyOnlyInAnswer(result);
  assert.ok(!JSON.stringify(calls).includes(RAW_KEY));
});
