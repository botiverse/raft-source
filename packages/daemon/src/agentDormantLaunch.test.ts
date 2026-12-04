// #154: an idle end while the agent's `raft proc` jobs run keeps the ended
// launch's credential "dormant" for them: through the stable entry only, only
// the allow-listed routes, with no read effects, never as a live launch; and
// it ends (next_launch, last_job, stop, refused_renewal, reset, shutdown).
// Reverse-verified: drop the allow list's default deny and the unlisted read
// reaches the Server; drop the stable-entry check and the ended session's own
// wrapper is served; drop the handover routing and the looping job gets
// LAUNCH_SUPERSEDED between registration and the stable entry write; drop
// each end's call and its credential is never revoked. Review fixes: allow
// `proc start` and it is not refused; drop the reaction's minimal answer and
// the message leaks; drop the 409 replay and the job gets the refusal; put a
// 30 s timer back on the handover and the call 61 s later is refused; drop
// the shutdown's pending-revoke loop and the handed-over key waits for its
// drain; end the older dormancy as next_launch and the cause is wrong.
import assert from "node:assert/strict";
import http from "node:http";
import { vi } from "vitest";
import { asMessageId, BasicTracer, MemoryTraceSink, NO_SESSION_LAUNCH_LIVE_CODE, RAFT_NO_SESSION_HEADER } from "@botiverse/raft-shared";
import { createAgentApiSurfaceClient } from "../../cli/src/agentApiPath";
import { ApiClient } from "../../cli/src/client";
import type { AgentContext } from "../../cli/src/auth/env";
import { CliError } from "../../cli/src/core/errors";
import { formatErrorEnvelope } from "../../cli/src/core/renderer";
import {
  __resetAgentCredentialProxyForTest,
  fetchAgentApiAsAgent,
  hasDormantAgentCredentialProxy,
  registerAgentCredentialProxy,
  setAgentProxyServerAcceptsNoSessionSend,
  unregisterAgentCredentialProxyForLaunch,
} from "./agentCredentialProxy";
import {
  __resetDormantLaunchesForTest,
  dormantRunnerCredentialIds,
  endAgentDormancy,
  endAllDormancy,
  endDormancyForRefusedCredential,
  installDormantLaunches,
  isAgentDormant,
  isDormantRunnerCredential,
  keepLaunchDormantForJobs,
  noteProcJobExited,
} from "./agentDormantLaunch";
import { __resetRunnerCredentialRenewalForTest } from "./runnerCredentialRenewal";

const AGENT = "agent-dormant";
const OLD_LAUNCH = "b5b6d993-0000-4000-8000-0000000000d1";
const NEW_LAUNCH = "360baf1f-0000-4000-8000-0000000000d2";
const STABLE_ENTRY = `/home/trader/.slock/cli-transport/${AGENT}/current/raft`;

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

type Answer = { status: number; body: unknown };
type UpstreamCtx = {
  serverUrl: string;
  seen: Seen[];
  revokedKeys: Set<string>;
  /** A test's own answer for a request (null: the default one). */
  answer: { next: ((request: Seen) => Answer | null | Promise<Answer | null>) | null };
};

async function withUpstream(fn: (ctx: UpstreamCtx) => Promise<void>): Promise<void> {
  const seen: Seen[] = [];
  const revokedKeys = new Set<string>();
  const answer: UpstreamCtx["answer"] = { next: null };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const request: Seen = { method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
        seen.push(request);
        const key = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        if (revokedKeys.has(key)) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid agent credential", code: "agent_credential_revoked" }));
          return;
        }
        const own = await answer.next?.(request);
        if (own) {
          res.writeHead(own.status, { "content-type": "application/json" }).end(JSON.stringify(own.body));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, state: "sent", messageId: "m-1", messageSeq: 7 }));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn({ serverUrl: `http://127.0.0.1:${address.port}`, seen, revokedKeys, answer });
  } finally {
    __resetDormantLaunchesForTest();
    await __resetAgentCredentialProxyForTest();
    // A key one test saw refused stays refused locally (refusedKeys): never into the next test.
    __resetRunnerCredentialRenewalForTest();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

type Hooks = { committed: unknown[]; seenAsked: string[]; outcomes: unknown[]; inboxReads: number };

function register(serverUrl: string, launchId: string, apiKey: string, hooks?: Hooks, tracer?: BasicTracer) {
  return registerAgentCredentialProxy({
    agentId: AGENT,
    launchId,
    serverUrl,
    apiKey,
    activeCapabilities: "read",
    stableEntryPath: STABLE_ENTRY,
    agentHandle: "simons",
    ...(tracer ? { tracer } : {}),
    ...(hooks ? {
      recordMessageCommitted: (input) => { hooks.committed.push(input); },
      recordSendOutcome: (input) => { hooks.outcomes.push(input); },
      recordInboxRead: () => { hooks.inboxReads += 1; },
      getExactSeenSeqs: (target) => { hooks.seenAsked.push(target); return [3, 4]; },
    } : {}),
  });
}

type DormantCtx = { revoked: string[]; events: Array<{ name: string; attrs: Record<string, unknown> }>; jobs: Set<string> };

function install(): DormantCtx {
  const ctx: DormantCtx = { revoked: [], events: [], jobs: new Set([AGENT]) };
  installDormantLaunches({
    hasRunningJob: (agentId) => ctx.jobs.has(agentId),
    recordEvent: (name, attrs) => ctx.events.push({ name, attrs }),
  });
  return ctx;
}

function goDormant(ctx: DormantCtx, launchId = OLD_LAUNCH, credentialId = "cred-old", onRevoke?: () => void): boolean {
  return keepLaunchDormantForJobs({
    agentId: AGENT,
    launchId,
    credentialIds: [credentialId],
    revoke: () => { ctx.revoked.push(credentialId); onRevoke?.(); },
    host: "oar",
    reason: "cold_idle_recycle",
  });
}

const endCauses = (ctx: DormantCtx) => ctx.events.filter((event) => event.name === "daemon.agent.dormant.ended").map((event) => event.attrs.cause);

/** A call through the agent's stable entry (or, `entry: false`, the ended session's own wrapper). */
function call(proxyUrl: string, token: string, method: string, path: string, options: { body?: unknown; entry?: boolean; headers?: Record<string, string> } = {}) {
  return fetch(`${proxyUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Agent-Id": AGENT,
      ...(options.entry === false ? {} : { "X-Raft-Cli-Entry": "stable_entry" }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

const SEND = "/internal/agent-api/v2/send";

test("no session: the allow-listed routes are forwarded with X-Raft-No-Session; every other route, read or write, is refused with NO_SESSION_NOT_ALLOWED", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    assert.equal(goDormant(ctx), true);

    const allowed: Array<[string, string, unknown?]> = [
      ["POST", SEND, { target: "#general", content: "build finished" }],
      ["POST", "/internal/agent-api/send", { target: "#general", content: "v1" }],
      ["POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 3, content: "done" }],
      ["POST", "/internal/agent-api/messages/m-9/reactions", { emoji: "👀" }],
      ["DELETE", "/internal/agent-api/messages/m-9/reactions", { emoji: "👀" }],
      ["GET", "/internal/agent-api/attachment-upload-capabilities"],
      ["POST", "/internal/agent-api/resolve-channel", { target: "#general" }],
      ["POST", "/internal/agent-api/upload", { file: "small" }],
      ["POST", "/internal/agent-api/attachment-upload-sessions", { channelId: "c", filename: "a.txt", mimeType: "text/plain", sizeBytes: 1, clientRequestId: "r" }],
      ["POST", "/internal/agent-api/attachment-upload-sessions/u-1/complete"],
      ["DELETE", "/internal/agent-api/attachment-upload-sessions/u-1"],
    ];
    for (const [method, path, body] of allowed) {
      const response = await call(old.proxyUrl, old.proxyToken, method, path, body === undefined ? {} : { body });
      assert.equal(response.status, 200, `${method} ${path}`);
      const forwarded = seen.at(-1)!;
      assert.equal(`${forwarded.method} ${forwarded.path}`, `${method} ${path}`);
      assert.equal(forwarded.headers[RAFT_NO_SESSION_HEADER.toLowerCase()], "1");
      assert.equal(forwarded.headers.authorization, "Bearer sk_agent_old", "the same credential");
      assert.equal(forwarded.headers["x-agent-launch-id"], OLD_LAUNCH);
      assert.equal(forwarded.headers["x-agent-context-id"], undefined, "an ended session's context is no one's");
    }

    const before = seen.length;
    for (const [method, path] of [
      ["GET", "/internal/agent-api/server"],
      ["GET", "/internal/agent-api/events"],
      ["GET", "/internal/agent-api/history?channel=%23general"],
      ["POST", "/internal/agent-api/inbox/read"],
      ["POST", "/internal/agent-api/messages/forward"],
      ["POST", "/internal/agent-api/tasks/claim"],
      ["GET", "/internal/agent-api/runtime-version"],
      ["GET", "/internal/agent-api/inbox"],
      ["POST", "/internal/agent-api/inbox/ack"],
      ["PUT", "/internal/agent-api/messages/m-9/reactions"],
      // No proc start without a session: a job could keep the access alive for ever by starting its successor.
      ["POST", "/internal/agent-api/proc/start"],
    ] as const) {
      const response = await call(old.proxyUrl, old.proxyToken, method, path, method === "GET" ? {} : { body: {} });
      assert.equal(response.status, 403, `${method} ${path}`);
      const body = await response.json() as { code?: string; error?: string };
      assert.equal(body.code, "no_session_not_allowed");
      assert.equal(body.error, "NO_SESSION_NOT_ALLOWED: @simons has no session right now, so its background jobs may only send messages, reply in tasks, react, upload attachments, and list, read the logs of or stop jobs (raft message send, raft task reply, raft message react, raft attachment upload, raft proc list/logs/stop). This call works again at @simons's next session. To not lose it, have the job keep a record of what it still has to do and retry then.");
    }
    assert.equal(seen.length, before, "nothing refused reaches the Server");

    // raft proc list / logs / stop: answered by this daemon's proc handler (no job manager here: proc_unsupported), never refused, never forwarded.
    for (const [method, path] of [
      ["GET", "/internal/agent-api/proc"],
      ["GET", "/internal/agent-api/proc/logs?name=build"],
      ["POST", "/internal/agent-api/proc/stop"],
    ] as const) {
      const response = await call(old.proxyUrl, old.proxyToken, method, path, method === "GET" ? {} : { body: { name: "build" } });
      assert.equal((await response.json() as { code?: string }).code, "proc_unsupported", `${method} ${path}`);
    }
    assert.equal(seen.length, before, "proc is never forwarded");

    // The CLI shows the proxy's sentence, which names the code.
    const response = await new ApiClient(cliContext(old.proxyUrl, old.proxyToken)).request("GET", "/internal/agent-api/server").catch((err: unknown) => err);
    const shown = response instanceof CliError ? formatErrorEnvelope(response) : JSON.stringify(response);
    assert.match(shown, /NO_SESSION_NOT_ALLOWED: @simons has no session right now/);
  });
});

function cliContext(proxyUrl: string, token: string): AgentContext {
  return {
    agentId: AGENT,
    serverId: null,
    serverUrl: proxyUrl,
    token,
    clientMode: "managed-runner",
    secretSource: "agent-proxy-token-file",
    activeCapabilities: null,
    entry: "stable_entry",
  };
}

test("no session: a send is refused locally until the Server says it reads X-Raft-No-Session; a react is not", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    const send = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" } });
    assert.equal(send.status, 403);
    assert.equal((await send.json() as { code?: string }).code, "no_session_not_allowed");
    const reply = await call(old.proxyUrl, old.proxyToken, "POST", "/internal/agent-api/tasks/reply", { body: { channel: "#general", task_number: 1, content: "x" } });
    assert.equal(reply.status, 403);
    assert.equal(seen.length, 0);
    const react = await call(old.proxyUrl, old.proxyToken, "POST", "/internal/agent-api/messages/m-1/reactions", { body: { emoji: "👀" } });
    assert.equal(react.status, 200);
    setAgentProxyServerAcceptsNoSessionSend(true);
    assert.equal((await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" } })).status, 200);
  });
});

test("no session: a send moves none of the ended session's seen state and gets no daemon seen boundary merged in", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const hooks: Hooks = { committed: [], seenAsked: [], outcomes: [], inboxReads: 0 };
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old", hooks);
    // While live: the session's own send gets the seen boundary and books its commit.
    await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "live" }, entry: false });
    assert.ok(hooks.seenAsked.length > 0, "a live send asks for the seen boundary");
    assert.ok(hooks.committed.length > 0, "a live send books its commit");
    hooks.seenAsked.length = 0;
    hooks.committed.length = 0;
    hooks.outcomes.length = 0;

    goDormant(ctx);
    const body = { target: "#general", content: "from the job" };
    const response = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, state: "sent", messageId: "m-1", messageSeq: 7 }, "the Server's answer as it is");
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), body, "forwarded as the job sent it: no seenExactSeqs / seenUpToSeq added");
    assert.deepEqual(hooks, { committed: [], seenAsked: [], outcomes: [], inboxReads: 0 });
  });
});

test("no session: a caller's own X-Raft-No-Session, X-Agent-Launch-Id and X-Agent-Context-Id never pass, live or not", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    install();
    const live = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    const forged = { [RAFT_NO_SESSION_HEADER]: "1", "X-Agent-Launch-Id": "worker-forged-1", "X-Agent-Context-Id": "ctx-forged" };
    await call(live.proxyUrl, live.proxyToken, "GET", "/internal/agent-api/server", { headers: forged });
    await call(live.proxyUrl, live.proxyToken, "GET", "/internal/agent-api/server", { headers: forged, entry: false });
    for (const request of seen) {
      assert.equal(request.headers[RAFT_NO_SESSION_HEADER.toLowerCase()], undefined);
      assert.equal(request.headers["x-agent-launch-id"], OLD_LAUNCH);
      assert.equal(request.headers["x-agent-context-id"], undefined);
    }
  });
});

test("no session: only the stable entry is served; the ended session's own wrapper is refused AGENT_NOT_RUNNING", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    const own = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" }, entry: false });
    assert.equal(own.status, 410);
    assert.equal((await own.json() as { code?: string }).code, "agent_not_running");
    assert.equal(seen.length, 0);
  });
});

test("no session is never a live launch: not the stable entry's live route, not the daemon's as-agent requests", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    assert.equal(isAgentDormant(AGENT), true);
    // latestRegistrationOf: the daemon's own as-agent request finds no live launch.
    assert.equal(await fetchAgentApiAsAgent(AGENT, "/internal/agent-api/tasks/idle-nudge", { method: "POST", body: {} }), null);
    assert.equal(seen.length, 0);
    assert.deepEqual(dormantRunnerCredentialIds(), ["cred-old"], "held (renewal, ready), nothing else");
    assert.equal(isDormantRunnerCredential("cred-old"), true);
  });
});

test("no session: nothing is kept without a running job, or without a registration", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    ctx.jobs.clear();
    assert.equal(goDormant(ctx), false);
    ctx.jobs.add(AGENT);
    assert.equal(goDormant(ctx, "launch-without-registration"), false);
    assert.equal(hasDormantAgentCredentialProxy(AGENT), false);
  });
});

test("next_launch: a job calling raft in a loop never falls into a gap while the next launch registers and writes the stable entry; then the old key is revoked after its calls in flight", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const sink = new MemoryTraceSink();
    const tracer = new BasicTracer({ sink });
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old", undefined, tracer);
    goDormant(ctx);

    // The job's stable entry file: the old token until the next launch rewrites it.
    let entryToken = old.proxyToken;
    let stop = false;
    const outcomes: Array<{ status: number; key: string | undefined }> = [];
    const loop = (async () => {
      while (!stop) {
        const response = await call(old.proxyUrl, entryToken, "POST", SEND, { body: { target: "#general", content: "tick" } });
        outcomes.push({ status: response.status, key: seen.at(-1)?.headers.authorization });
        await response.arrayBuffer();
      }
    })();
    const ticks = async (n: number) => {
      const target = outcomes.length + n;
      while (outcomes.length < target) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    await ticks(3);
    // The next launch registers (cliTransport.ts, before its stable entry write).
    const next = await register(serverUrl, NEW_LAUNCH, "sk_agent_new", undefined, tracer);
    await ticks(3);
    // It writes the stable entry, then ends the dormancy (`next_launch`).
    entryToken = next.proxyToken;
    endAgentDormancy(AGENT, "next_launch");
    await ticks(3);
    // A CLI that read the old wrapper just before the rewrite: still served, by the new launch.
    const late = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "late" } });
    assert.equal(late.status, 200);
    assert.equal(seen.at(-1)?.headers.authorization, "Bearer sk_agent_new");
    stop = true;
    await loop;

    assert.deepEqual(outcomes.filter((outcome) => outcome.status !== 200), [], "no call fell into a gap");
    assert.ok(outcomes.some((outcome) => outcome.key === "Bearer sk_agent_old"), "no session before the next launch");
    assert.ok(outcomes.some((outcome) => outcome.key === "Bearer sk_agent_new"));
    const firstNew = outcomes.findIndex((outcome) => outcome.key === "Bearer sk_agent_new");
    assert.ok(outcomes.slice(firstNew).every((outcome) => outcome.key === "Bearer sk_agent_new"), "never back to the old key");
    await until(() => ctx.revoked.length > 0, "the old key revoked");
    assert.deepEqual(ctx.revoked, ["cred-old"]);
    assert.deepEqual(endCauses(ctx), ["next_launch"]);
    const dormantAttrs = sink.getAllSpans().filter((span) => span.name === "daemon.agent_proxy.request").map((span) => span.attrs?.dormant);
    assert.ok(dormantAttrs.includes(true) && dormantAttrs.includes(false), "the request span says whether it was a no-session call");
    // The new launch ends: the old token is not served any more (no session left).
    unregisterAgentCredentialProxyForLaunch({ agentId: AGENT, launchId: NEW_LAUNCH });
    const after = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" } });
    assert.equal(after.status, 410);
  });
});

test("next_launch: the old key is revoked only after a no-session call in flight finishes", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    // An upstream that answers the first send only when told.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => { void gate.then(() => res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}")); });
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const address = slow.address();
    assert.ok(address && typeof address === "object");
    try {
      const old = await register(`http://127.0.0.1:${address.port}`, OLD_LAUNCH, "sk_agent_old");
      goDormant(ctx);
      const inFlight = call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "slow" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      endAgentDormancy(AGENT, "next_launch");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(ctx.revoked, [], "not while the call is in flight");
      release();
      assert.equal((await inFlight).status, 200);
      await until(() => ctx.revoked.length > 0, "revoked once it finished");
    } finally {
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
    void serverUrl;
  });
});

test("last_job: the agent's last job exits and the credential is revoked at once", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    ctx.jobs.add("another-agent");
    noteProcJobExited("another-agent");
    assert.equal(isAgentDormant(AGENT), true, "another agent's job is not this one's");
    noteProcJobExited(AGENT);
    assert.equal(isAgentDormant(AGENT), true, "a job still runs");
    ctx.jobs.delete(AGENT);
    noteProcJobExited(AGENT);
    assert.equal(isAgentDormant(AGENT), false);
    assert.deepEqual(ctx.revoked, ["cred-old"]);
    assert.deepEqual(endCauses(ctx), ["last_job"]);
    const after = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: {} });
    assert.equal(after.status, 410);
    assert.equal((await after.json() as { code?: string }).code, "agent_not_running");
  });
});

test("stop and shutdown: the credential is revoked at once and the stable entry answers AGENT_NOT_RUNNING", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    assert.equal(endAgentDormancy(AGENT, "stop"), true);
    assert.deepEqual(ctx.revoked, ["cred-old"]);
    assert.equal((await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: {} })).status, 410);

    const again = await register(serverUrl, "launch-3", "sk_agent_3");
    assert.equal(goDormant(ctx, "launch-3", "cred-3"), true);
    endAllDormancy("shutdown");
    assert.deepEqual(ctx.revoked, ["cred-old", "cred-3"]);
    assert.deepEqual(endCauses(ctx), ["stop", "shutdown"]);
    assert.equal((await call(again.proxyUrl, again.proxyToken, "POST", SEND, { body: {} })).status, 410);
  });
});

test("refused_renewal: retired locally and revoked, never replaced", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    endDormancyForRefusedCredential("cred-other", "refused_renewal");
    assert.equal(isAgentDormant(AGENT), true);
    endDormancyForRefusedCredential("cred-old", "refused_renewal");
    assert.equal(isAgentDormant(AGENT), false);
    assert.deepEqual(endCauses(ctx), ["refused_renewal"]);
  });
});

test("reset: a person's reset revokes the dormant key at the new key's first use; the no-session call ends the dormancy, and the job then works on the new launch's key", async () => {
  await withUpstream(async ({ serverUrl, seen, revokedKeys }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    // The reset's revoke (server: revokeOnFirstUse) took the dormant key.
    revokedKeys.add("sk_agent_old");
    const refused = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" } });
    assert.equal(refused.status, 410, "an ended launch's answer, not the credential refusal (no exit 77 for the job)");
    assert.equal((await refused.json() as { code?: string }).code, "agent_not_running");
    assert.equal(isAgentDormant(AGENT), false);
    assert.deepEqual(endCauses(ctx), ["reset"]);

    // The reset's new launch registers and writes the stable entry.
    const next = await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    const ok = await call(next.proxyUrl, next.proxyToken, "POST", SEND, { body: { target: "#general", content: "y" } });
    assert.equal(ok.status, 200);
    assert.equal(seen.at(-1)?.headers.authorization, "Bearer sk_agent_new");
    assert.equal(seen.at(-1)?.headers[RAFT_NO_SESSION_HEADER.toLowerCase()], undefined, "a live launch's call");
  });
});

test("one dormancy per agent: a newer one retires and revokes the older", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    assert.equal(goDormant(ctx, NEW_LAUNCH, "cred-new"), true);
    assert.deepEqual(ctx.revoked, ["cred-old"], "at once: no launch took over");
    assert.deepEqual(endCauses(ctx), ["replaced"]);
    assert.deepEqual(dormantRunnerCredentialIds(), ["cred-new"]);
  });
});

/** A request sent with its path exactly as written (fetch would normalise it first). */
function rawCall(proxyUrl: string, token: string, method: string, rawPath: string): Promise<{ status: number; body: string }> {
  const url = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      method,
      path: rawPath,
      headers: { Authorization: `Bearer ${token}`, "X-Agent-Id": AGENT, "X-Raft-Cli-Entry": "stable_entry", "content-type": "application/json" },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(method === "GET" || method === "HEAD" ? undefined : "{}");
  });
}

test("no session: the allow list matches the normalised path; dot segments, encoded dots, case, a trailing slash or HEAD never reach an unlisted route", async () => {
  await withUpstream(async ({ serverUrl, seen }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    for (const [method, path] of [
      ["GET", "/internal/agent-api/messages/m-9/reactions/../../../server"],
      ["POST", "/internal/agent-api/v2/send/../../events"],
      ["GET", "/internal/agent-api/proc/%2e%2e/events"],
      ["GET", "/internal/agent-api/proc/%2E%2E/history"],
      ["POST", "/internal/agent-api/proc/logs/../start"],
      ["POST", "/internal/agent-api/v2/send/..%2F..%2Fevents"],
      ["POST", "/internal/agent-api/v2/send/"],
      ["POST", "/internal/agent-api/V2/send"],
      ["HEAD", "/internal/agent-api/v2/send"],
      ["GET", "/internal/agent-api/proc/"],
    ] as const) {
      const response = await rawCall(old.proxyUrl, old.proxyToken, method, path);
      assert.equal(response.status, 403, `${method} ${path}`);
      if (method !== "HEAD") assert.equal((JSON.parse(response.body) as { code?: string }).code, "no_session_not_allowed", `${method} ${path}`);
    }
    assert.equal(seen.length, 0, "no probe reached the Server");

    // An encoded slash stays inside its one segment: still the reaction route (the Server matches the raw path too).
    const encoded = await rawCall(old.proxyUrl, old.proxyToken, "POST", "/internal/agent-api/messages/m-9%2F..%2F..%2Fserver/reactions");
    assert.equal(encoded.status, 200);
    assert.equal(seen.at(-1)?.path, "/internal/agent-api/messages/m-9%2F..%2F..%2Fserver/reactions");
  });
});

test("no session: a reaction's answer carries no message (react and un-react), and `raft message react` still succeeds on it", async () => {
  await withUpstream(async ({ serverUrl, answer }) => {
    const ctx = install();
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    // The Server answers a reaction with the whole message envelope.
    answer.next = (request) => request.path.endsWith("/reactions")
      ? { status: 200, body: { message_id: "m-9", content: "a secret the job may not read", reactions: [{ emoji: "👀", count: 1 }] } }
      : null;
    for (const method of ["POST", "DELETE"]) {
      const response = await call(old.proxyUrl, old.proxyToken, method, "/internal/agent-api/messages/m-9/reactions", { body: { emoji: "👀" } });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.doesNotMatch(text, /secret/, method);
      assert.deepEqual(JSON.parse(text), { ok: true });
    }
    // What `raft message react` reads (react.ts): only whether it went through; it prints from its own arguments.
    const agentApi = createAgentApiSurfaceClient(new ApiClient(cliContext(old.proxyUrl, old.proxyToken)));
    const added = await agentApi.messages.addReaction({ msgId: asMessageId("m-9") }, { emoji: "👀" });
    assert.equal(added.ok, true);
    const removed = await agentApi.messages.removeReaction({ msgId: asMessageId("m-9") }, { emoji: "👀" });
    assert.equal(removed.ok, true);

    // A live launch's reaction gets the Server's answer as it is.
    const next = await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    const live = await call(next.proxyUrl, next.proxyToken, "POST", "/internal/agent-api/messages/m-9/reactions", { body: { emoji: "👀" }, entry: false });
    assert.match(await live.text(), /secret/);
  });
});

test("no session: the Server sees a live launch (409 no_session_launch_live): sent once more on the launch that registered here meanwhile", async () => {
  await withUpstream(async ({ serverUrl, seen, answer }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    let release: () => void = () => {};
    const arrived = new Promise<void>((resolve) => {
      answer.next = async (request) => {
        if (request.headers[RAFT_NO_SESSION_HEADER.toLowerCase()] !== "1") return null;
        resolve();
        await new Promise<void>((done) => { release = done; });
        return { status: 409, body: { error: "@simons has a session again; send the same request again in a few seconds.", code: NO_SESSION_LAUNCH_LIVE_CODE } };
      };
    });
    const sending = call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "build finished" } });
    await arrived;
    // The next launch registers while the job's call is on its way.
    await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    release();
    const response = await sending;
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(seen.length, 2);
    const replayed = seen[1]!;
    assert.equal(replayed.headers.authorization, "Bearer sk_agent_new", "the live launch's credential");
    assert.equal(replayed.headers[RAFT_NO_SESSION_HEADER.toLowerCase()], undefined, "as the live launch's own call");
    assert.equal(replayed.headers["x-agent-launch-id"], NEW_LAUNCH);
    assert.equal(JSON.parse(replayed.body).content, "build finished", "the same body");
  });
});

test("no session: the Server sees a live launch this daemon has not: the job gets the retryable refusal, sent once only", async () => {
  await withUpstream(async ({ serverUrl, seen, answer }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    answer.next = () => ({ status: 409, body: { error: "@simons has a session again; send the same request again in a few seconds.", code: NO_SESSION_LAUNCH_LIVE_CODE } });
    const response = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "x" } });
    assert.equal(response.status, 409);
    const body = await response.json() as { code?: string; error?: string };
    assert.equal(body.code, NO_SESSION_LAUNCH_LIVE_CODE);
    assert.equal(body.error, "@simons has a session again; send the same request again in a few seconds.");
    assert.equal(seen.length, 1, "not sent again");
    assert.equal(isAgentDormant(AGENT), true, "the dormancy goes on");
  });
});

test("next_launch: the old token keeps going to the new launch as long as that launch lives (60 s and more later), then is refused; the old Server credential is revoked after the drain and refused upstream", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await withUpstream(async ({ serverUrl, seen, revokedKeys }) => {
      const ctx = install();
      setAgentProxyServerAcceptsNoSessionSend(true);
      const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
      goDormant(ctx, OLD_LAUNCH, "cred-old", () => revokedKeys.add("sk_agent_old"));
      await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
      endAgentDormancy(AGENT, "next_launch");
      await until(() => ctx.revoked.length > 0, "the old credential revoked after the (empty) drain");
      assert.deepEqual(ctx.revoked, ["cred-old"]);
      // The old Server credential, presented directly to the Server: refused.
      const direct = await fetch(`${serverUrl}${SEND}`, { method: "POST", headers: { Authorization: "Bearer sk_agent_old" }, body: "{}" });
      assert.equal(direct.status, 401);

      // A multi-step upload spanning the handover: its last step 61 s later still goes to the new launch.
      vi.advanceTimersByTime(61_000);
      const late = await call(old.proxyUrl, old.proxyToken, "POST", "/internal/agent-api/attachment-upload-sessions/u-1/complete");
      assert.equal(late.status, 200);
      assert.equal(seen.at(-1)?.headers.authorization, "Bearer sk_agent_new");
      assert.equal(seen.at(-1)?.headers[RAFT_NO_SESSION_HEADER.toLowerCase()], undefined);

      // That launch ends: the old token is refused from now on.
      unregisterAgentCredentialProxyForLaunch({ agentId: AGENT, launchId: NEW_LAUNCH });
      const after = await call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: {} });
      assert.equal(after.status, 410);
      assert.equal((await after.json() as { code?: string }).code, "agent_not_running");
    });
  } finally {
    vi.useRealTimers();
  }
});

test("next_launch then the new launch goes dormant itself: the old handed-over token ends with it", async () => {
  await withUpstream(async ({ serverUrl }) => {
    const ctx = install();
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    endAgentDormancy(AGENT, "next_launch");
    assert.equal(goDormant(ctx, NEW_LAUNCH, "cred-new"), true);
    const response = await call(old.proxyUrl, old.proxyToken, "POST", "/internal/agent-api/messages/m-1/reactions", { body: { emoji: "👀" } });
    assert.equal(response.status, 410, "only the newer dormant launch's own token is served");
  });
});

test("shutdown: a handed-over credential still waiting for its calls in flight is revoked at once", async () => {
  await withUpstream(async ({ serverUrl, answer }) => {
    const ctx = install();
    setAgentProxyServerAcceptsNoSessionSend(true);
    let release: () => void = () => {};
    const arrived = new Promise<void>((resolve) => {
      answer.next = async () => {
        resolve();
        await new Promise<void>((done) => { release = done; });
        return null;
      };
    });
    const old = await register(serverUrl, OLD_LAUNCH, "sk_agent_old");
    goDormant(ctx);
    const inFlight = call(old.proxyUrl, old.proxyToken, "POST", SEND, { body: { target: "#general", content: "slow" } });
    await arrived;
    await register(serverUrl, NEW_LAUNCH, "sk_agent_new");
    endAgentDormancy(AGENT, "next_launch");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ctx.revoked, [], "waiting for the call in flight");
    endAllDormancy("shutdown");
    assert.deepEqual(ctx.revoked, ["cred-old"], "revoked at shutdown, not left to its TTL");
    release();
    await (await inFlight).arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ctx.revoked, ["cred-old"], "revoked once only");
  });
});

async function until(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
