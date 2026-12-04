// Worker v1: the shared fixture of the WorkerHost tests (split by module from
// worker/workerHost.test.ts; test support, never bundled): a parent on a real OAR host harness, its Workers'
// scripted runtime, the upstream server, and the helpers several test files use.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { __resetAgentCredentialProxyForTest, setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { prepareCliTransport } from "../drivers/cliTransport";
import type { SpawnContext } from "../drivers/types";
import type { OarLaunch } from "../agentHost/oarLaunch";
import { harness, makeConfig, message, request, until, type Harness } from "./oarAgentHostHarness";
import { WorkerHost, type WorkerEnded, type WorkerHostDeps } from "../worker/workerHost";
import type { AgentConfig, WorkerEvent } from "@botiverse/raft-shared";
import { parseWorkerName } from "../worker/workerIdentity";
import type { DelegationTable, ThreadTarget } from "../worker/delegationTable";
import { ProviderLimitLedger } from "../providerLimitLedger";
import { type OarAgentHostDeps } from "../agentHost/oarAgentHost";
import { workerProxyScopeProvider } from "../worker/workerProxyScopeProvider";

export type Prepared = { ctx: SpawnContext; slockDir: string; token: string; proxyUrl: string; env: NodeJS.ProcessEnv };

export type Seen = { authorization?: string; launchId?: string; agentId?: string };

/** What reached the "Server": method, path and body, beside the headers in `seen`. */
export type Request = { method: string; path: string; launchId?: string; body: string };

/** A distinct delegable thread per test Worker. */
export const thread = (n: number) => ({ target: `#general:${String(n).padStart(8, "0")}` });

/** Records what reaches the "Server" through the credential proxy. */
export async function upstream(): Promise<{ url: string; seen: Seen[]; requests: Request[]; respond: Map<string, unknown>; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const requests: Request[] = [];
  /** A path's JSON answer, by path without its query. */
  const respond = new Map<string, unknown>();
  const server = http.createServer((req, res) => {
    seen.push({
      authorization: req.headers.authorization,
      launchId: req.headers["x-agent-launch-id"] as string | undefined,
      agentId: req.headers["x-agent-id"] as string | undefined,
    });
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method ?? "GET", path: req.url ?? "/", launchId: req.headers["x-agent-launch-id"] as string | undefined, body: Buffer.concat(chunks).toString("utf8") });
      const send = req.url?.startsWith("/internal/agent-api/send") || req.url?.startsWith("/internal/agent-api/v2/send");
      const custom = respond.get((req.url ?? "/").split("?")[0]!);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(custom ?? (send ? { ok: true, state: "sent", messageId: "sent-1", messageSeq: 900 } : { ok: true, events: [], messages: [] })));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, seen, requests, respond, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** The real CLI transport (and so the real proxy registration), then a scripted grok launch. */
export function recordingPrepare(prepared: Prepared[]) {
  return async (ctx: SpawnContext): Promise<OarLaunch> => {
    const transport = await prepareCliTransport(ctx, {}, "linux");
    // The token file is named only in the wrapper, never in the runtime's env.
    const tokenFile = /SLOCK_AGENT_PROXY_TOKEN_FILE='([^']+)'/.exec(readFileSync(path.join(transport.slockDir, "raft"), "utf8"))?.[1];
    assert.ok(tokenFile && transport.agentCredentialProxyUrl, "the launch carries a runner credential");
    prepared.push({ ctx, slockDir: transport.slockDir, token: readFileSync(tokenFile, "utf8"), proxyUrl: transport.agentCredentialProxyUrl, env: transport.spawnEnv });
    return {
      runtimeId: "grok",
      installation: { kind: "available", via: "bundled" },
      options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
      busyDelivery: "now",
    };
  };
}

export interface Fixture {
  h: Harness;
  server: Awaited<ReturnType<typeof upstream>>;
  workers: WorkerHost;
  parentLaunch: Prepared;
  workerLaunches: Prepared[];
  workerInputs: string[];
  /** What was put into a Worker's `HOLD` turn while it ran (steered), recorded when that turn ends. */
  workerSteered: string[];
  ended: WorkerEnded[];
  /** The orphan-sweep calls the Worker host made (`opened:<key>:<launch>`, `closed:<key>`). */
  runtimeProcesses: string[];
  deps: WorkerHostDeps;
  /** Ends the Worker turns a `HOLD` input keeps open. */
  release(): void;
  /** Ends the process of a Worker whose `HOLD` turn is open, with this code. */
  exitHeld(code: number): void;
  newWorkerHost(): WorkerHost;
  /** A request through the proxy with `token`, as the CLI's stable entry when `stable`. */
  call(token: string, options?: { stable?: boolean }): Promise<number>;
  cleanup(): Promise<void>;
}

/** Work-state limits for tests that assert on a real git read's result (production: 2 s per call, 5 s in all). */
export const TEST_WORK_STATE = { budgetMs: 60_000, callTimeoutMs: 30_000 } as const;

export async function fixture({ workerV1 = true, parentConfig = {}, onLegacyHost = false, ledger, hostDeps = {} }: { workerV1?: boolean; parentConfig?: Partial<AgentConfig>; onLegacyHost?: boolean; ledger?: ProviderLimitLedger; hostDeps?: Partial<OarAgentHostDeps> } = {}): Promise<Fixture> {
  const server = await upstream();
  const parentLaunches: Prepared[] = [];
  const workerLaunches: Prepared[] = [];
  const workerInputs: string[] = [];
  const workerSteered: string[] = [];
  const ended: Fixture["ended"] = [];
  const runtimeProcesses: string[] = [];
  let workers: WorkerHost | null = null;
  const h = await harness({
    // The parent's runtime: `CRASH` in its input ends its process with code 1.
    turn: (turn) => { if (turn.input.includes("CRASH")) turn.exit(1); else turn.say("ok"); },
    deps: {
      prepareLaunch: recordingPrepare(parentLaunches),
      onAgentReleased: (agentId, release) => workers?.parentReleased(agentId, release),
      liveWorkerCount: (agentId) => workers?.liveWorkerCount(agentId) ?? 0,
      runningWorkers: (agentId) => workers?.runningWorkersOf(agentId) ?? [],
      holdingWorkers: (agentId) => workers?.holdingWorkersOf(agentId) ?? [],
      ...(ledger ? { providerLimits: ledger } : {}),
      ...hostDeps,
    },
  });
  // A Worker's own runtime: `EXIT <code>` in its input ends its process; `FAIL` fails its turn.
  // `HOLD` keeps its turn open until `release()`, or until `exitHeld(code)` ends its process.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let exitHeld!: (code: number) => void;
  const exitRequested = new Promise<number>((resolve) => { exitHeld = resolve; });
  const runtime = scriptedRuntime({
    turn: async (turn) => {
      workerInputs.push(turn.input);
      const exit = /EXIT (\d+)/.exec(turn.input);
      if (exit) turn.exit(Number(exit[1]));
      // `FAIL` ends its turn failed (as a usage limit or a provider error would).
      else if (turn.input.includes("FAIL")) throw new Error("scripted turn failure");
      else if (turn.input.includes("HOLD")) {
        const code = await Promise.race([held.then(() => null), exitRequested, new Promise<null>((resolve) => turn.signal.addEventListener("abort", () => resolve(null)))]);
        workerSteered.push(...turn.steered);
        if (typeof code === "number") turn.exit(code);
      }
      else turn.say("on it");
    },
  });
  const deps: WorkerHostDeps = {
    // A real git read on a loaded host can pass the production 2 s / 5 s and assert on what it did not read.
    workState: TEST_WORK_STATE,
    dataDir: h.dataDir,
    slockHome: h.dataDir,
    slockCliPath: process.execPath,
    daemonApiKey: "sk_machine_test",
    parent: (agentId) => h.host.workerParent(agentId),
    parentOnLegacyHost: () => onLegacyHost,
    onParentWorkersEnded: (agentId) => h.host.workersEnded(agentId),
    onParentWorkersChanged: (agentId) => h.host.workersChanged(agentId),
    runtimeProcesses: {
      opened: (key, launchId) => { runtimeProcesses.push(`opened:${key}:${launchId}`); },
      closed: (key) => { runtimeProcesses.push(`closed:${key}`); },
    },
    onWorkerEnded: (end) => { ended.push(end); },
    prepareLaunch: recordingPrepare(workerLaunches),
    openSession: (launch) => runtime.session(launch.installation, launch.options),
    platform: "linux",
  };
  const newWorkerHost = () => new WorkerHost(deps);
  workers = newWorkerHost();
  // As the daemon's core does: the proxy scopes requests by this host's Workers.
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers!));
  assert.deepEqual(await h.host.start(request({ config: makeConfig({ serverUrl: server.url, ...(workerV1 ? { workerV1: true } : {}), ...parentConfig }) })), { kind: "started" });
  await until(() => h.framesOf("agent:turn:ended").length > 0, "the parent's first turn");
  const call = async (token: string, { stable = false }: { stable?: boolean } = {}) => {
    // `raft manual` (knowledge): a route a Worker may use, carrying no conversation.
    const response = await fetch(`${parentLaunches[0]!.proxyUrl}/internal/agent-api/knowledge?topic=index`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Agent-Id": "agent-1",
        ...(stable ? { "X-Raft-Cli-Entry": "stable_entry" } : {}),
      },
    });
    await response.text();
    return response.status;
  };
  return {
    h,
    server,
    get workers() { return workers!; },
    parentLaunch: parentLaunches[0]!,
    workerLaunches,
    workerInputs,
    workerSteered,
    ended,
    runtimeProcesses,
    deps,
    release: () => release(),
    exitHeld: (code) => exitHeld(code),
    newWorkerHost,
    call,
    cleanup: async () => {
      await workers?.stopAll();
      await h.cleanup();
      await __resetAgentCredentialProxyForTest();
      setAgentProxyWorkerScope(null);
      await server.close();
    },
  };
}

/** The Worker a delivery was taken by; null when not delegated; the reason when held back. */
export function routedTo(result: ReturnType<WorkerHost["deliverDelegated"]>): string | null {
  if (result === null) return null;
  return result.kind === "taken" ? result.worker : `held_back:${result.reason}`;
}

export const SOURCE = "aaaa1111-0000-4000-8000-000000000001";

// From an agent unless a test says otherwise: a person's message goes into a running turn (steer), an agent's waits for its end.
export const inThread = (id: string, short: string, extra: Parameters<typeof message>[1] = {}) => message(id, {
  channel_type: "thread", channel_name: `thread-${short}`, parent_channel_name: "general", parent_channel_type: "channel", sender_type: "agent", sender_name: "otter", ...extra,
});

/** A message in task #7's own conversation (its thread anchors on another message than its source). */
export const inTask = (id: string) => inThread(id, "7a5c0000", { task_conversation_number: 7 });

/** A reply in task #7's source thread: nothing in it names the task. */
export const inSource = (id: string) => inThread(id, SOURCE.slice(0, 8));

export const task7 = { target: "#general:#7", taskSourceMessageId: SOURCE };

export function parseName(name: string) {
  const parsed = parseWorkerName(name);
  assert.ok(parsed);
  return parsed;
}

export async function proxyCall(f: Fixture, token: string, method: "GET" | "POST", route: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${f.parentLaunch.proxyUrl}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "X-Agent-Id": "agent-1", "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

export const itemsOf = (f: Fixture, target = "worker:w1") => f.workers.parentInbox.read("agent-1", target)?.items.map((item) => item.head) ?? [];

export const queuedIds = (workers: WorkerHost) => workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id);

export const worker = (f: Fixture, n = 0) => f.workerLaunches[n]!.token;

export const human = (id: string, content: string) => ({ ...inTask(id), sender_type: "human" as const, sender_name: "bob", content, seq: 500 });

/** A WorkerHost over the fixture whose timeline frames are collected (and acked at once), wired to the proxy as core.ts does. */
export function eventsHost(f: Fixture, extra: Partial<WorkerHostDeps> = {}) {
  const traces: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { traces.push({ name, attrs }); }, eventLog: { sendDelayMs: 0, writeDelayMs: 0 }, ...extra });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  const sent: WorkerEvent[] = [];
  workers.events.setTransport({
    send: (frame) => {
      sent.push(...frame.events);
      const upTo = new Map<string, number>();
      for (const event of frame.events) upTo.set(event.launchId, Math.max(upTo.get(event.launchId) ?? 0, event.seq));
      setImmediate(() => workers.events.onAck([...upTo].map(([launchId, upToSeq]) => ({ launchId, upToSeq }))));
      return true;
    },
    privacy: () => false,
  });
  workers.events.setServerReads(true);
  const kinds = () => sent.map((event) => event.kind);
  const of = <K extends WorkerEvent["kind"]>(kind: K) => sent.filter((event): event is Extract<WorkerEvent, { kind: K }> => event.kind === kind);
  return { workers, traces, sent, kinds, of };
}

export const STAMP_ITEM = "app:stamp/github/botiverse/slock#16909";

/** A Stamp notice the Server pushes on `item` (its `third_party_event.inbox_item_target`). */
export const appNotice = (id: string, item: string | null = STAMP_ITEM) => message(id, {
  channel_id: "third-party-agent-events:agent-1", channel_name: "third-party-agent-events:agent-1", channel_type: "dm",
  sender_type: "third_party_app", sender_name: "stamp", content: "Third-party notification: checks failed on 9ed73d5",
  third_party_event: {
    id, kind: "notification", client_id: "stamp", client_name: "Stamp", payload_hash: "0".repeat(64), payload: {}, expires_at: "2026-12-26T00:00:00.000Z",
    source: { client_id: "stamp", client_name: "Stamp", oauth_client_id: "oauth-client-1", resource: "urn:raft:example" },
    ...(item ? { inbox_item_target: item } : {}),
  },
});

/** A Stamp notice whose PR was opened from `related` (the Server's `third_party_event.related_target`). */
export const relatedNotice = (id: string, related: unknown, item: string | null = STAMP_ITEM) => {
  const notice = appNotice(id, item);
  return { ...notice, third_party_event: { ...notice.third_party_event!, related_target: related as string } };
};

export const endItemOf = (workers: WorkerHost, target = "worker:w1") => workers.parentInbox.read("agent-1", target)?.items.map((item) => ({ head: item.head, tail: item.tail ?? null })) ?? [];

// ── #22: a Worker holding more than one conversation (no verb yet: the second goes through the table) ──

/** The host's delegation table, for a holding a start cannot make yet. */
export const tableOf = (workers: WorkerHost) => (workers as unknown as { delegations: DelegationTable }).delegations;

/** Hands w1 (of agent-1) the thread `#general:<short>` as one more full holding, through the table. */
export function addThreadHolding(workers: WorkerHost, short: string, name = "w1"): void {
  const worker = parseName(name);
  tableOf(workers).addHolding("agent-1", worker, { worker, mode: "full", object: { kind: "thread", target: `#general:${short}` as ThreadTarget } });
}
