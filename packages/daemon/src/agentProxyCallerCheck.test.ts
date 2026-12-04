import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, test, vi } from "vitest";

import {
  __resetAgentCredentialProxyForTest,
  registerAgentCredentialProxy,
  setAgentProxyCallerCheck,
} from "./agentCredentialProxy";
import { readProcessIdentity } from "./drivers/processTree";
import {
  PROXY_CALLER_CHECK_EVENT,
  PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE,
  ProxyCallerCheck,
  type ProxyCallerCheckDeps,
  type ProxyCallerLaunchRoot,
  type ProxyCallerProcJob,
  type ProxyCallerToken,
} from "./agentProxyCallerCheck";

const SERVER_PORT = 40000;
const DAEMON_PID = 100;

// A fake /proc: every process below, its stat, and the CLI ones hold the client end of one proxy connection.
// Agent A: runtime 200 -> shell 201 -> CLI 202. Agent B: 300 -> CLI 302. A's Worker w1: 400 -> CLI 402.
// A's `raft proc` job: 500 (detached, ppid 1) -> CLI 502. A person's shell: 600 (ppid 1) -> CLI 602.
const PROCESSES: Array<{ pid: number; ppid: number; clientPort?: number }> = [
  { pid: 200, ppid: DAEMON_PID }, { pid: 201, ppid: 200 }, { pid: 202, ppid: 201, clientPort: 50202 },
  { pid: 300, ppid: DAEMON_PID }, { pid: 302, ppid: 300, clientPort: 50302 },
  { pid: 400, ppid: DAEMON_PID }, { pid: 402, ppid: 400, clientPort: 50402 },
  { pid: 500, ppid: 1 }, { pid: 502, ppid: 500, clientPort: 50502 },
  { pid: 600, ppid: 1 }, { pid: 602, ppid: 600, clientPort: 50602 },
  // Listed in /proc/net/tcp6: 702 (A's shell's child) over ::1, 802 (B's) over ::ffff:127.0.0.1.
  { pid: 702, ppid: 201, clientPort: 50702 }, { pid: 802, ppid: 300, clientPort: 50802 },
];
const TCP6_LOOPBACK = "00000000000000000000000001000000";
const TCP6_V4_MAPPED_LOOPBACK = "0000000000000000FFFF00000100007F";
const TCP6_ADDRESS: Record<number, string> = { 702: TCP6_LOOPBACK, 802: TCP6_V4_MAPPED_LOOPBACK };
/** A TIME_WAIT row (inode 0) on its own port, and one in front of 202's live row. */
const TIME_WAIT_ONLY_PORT = 50999;
const START = (pid: number) => `${pid}777`;

const LAUNCH_ROOTS: ProxyCallerLaunchRoot[] = [
  { pid: 200, startIdentity: `linux:${START(200)}`, owner: "agent-a", launchId: "launch-a" },
  { pid: 300, startIdentity: `linux:${START(300)}`, owner: "agent-b", launchId: "launch-b" },
  { pid: 400, startIdentity: `linux:${START(400)}`, owner: "agent-a#worker:w1", launchId: "worker-w1-1" },
];
const PROC_JOBS: ProxyCallerProcJob[] = [{ pid: 500, startIdentity: `linux:${START(500)}`, agentId: "agent-a" }];

const AGENT_A: ProxyCallerToken = { agentId: "agent-a", owner: "agent-a", launchId: "launch-a" };
const WORKER_A: ProxyCallerToken = { agentId: "agent-a", owner: "agent-a#worker:w1", launchId: "worker-w1-1" };

let procRoot: string;

function statLine(pid: number, ppid: number): string {
  // After ")": state ppid pgrp, 16 more fields, then starttime (field 22).
  return `${pid} (node (cli)) S ${ppid} ${pid} ${Array(16).fill("0").join(" ")} ${START(pid)} 0 0\n`;
}

function hexPort(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

beforeEach(() => {
  procRoot = mkdtempSync(path.join(os.tmpdir(), "caller-check-proc-"));
  mkdirSync(path.join(procRoot, "net"));
  const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  const row = (local: string, port: number, inode: number, state = "01") =>
    `   0: ${local}:${hexPort(port)} ${local}:${hexPort(SERVER_PORT)} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1`;
  const tcp = [header, row("0100007F", TIME_WAIT_ONLY_PORT, 0, "06"), row("0100007F", 50202, 0, "06")];
  const tcp6 = [header];
  for (const process of PROCESSES) {
    const dir = path.join(procRoot, String(process.pid));
    mkdirSync(path.join(dir, "fd"), { recursive: true });
    writeFileSync(path.join(dir, "stat"), statLine(process.pid, process.ppid));
    symlinkSync("/dev/null", path.join(dir, "fd", "0"));
    if (process.clientPort) {
      const inode = 90000 + process.pid;
      symlinkSync(`socket:[${inode}]`, path.join(dir, "fd", "7"));
      const v6 = TCP6_ADDRESS[process.pid];
      if (v6) tcp6.push(row(v6, process.clientPort, inode));
      else tcp.push(row("0100007F", process.clientPort, inode));
    }
  }
  writeFileSync(path.join(procRoot, "net", "tcp"), `${tcp.join("\n")}\n`);
  writeFileSync(path.join(procRoot, "net", "tcp6"), `${tcp6.join("\n")}\n`);
});

afterEach(async () => {
  rmSync(procRoot, { recursive: true, force: true });
  await __resetAgentCredentialProxyForTest();
});

type Recorded = { name: string; attrs: Record<string, unknown>; status?: string };

function makeCheck(overrides: Partial<ProxyCallerCheckDeps> = {}) {
  const events: Recorded[] = [];
  let nowMs = 1_000_000;
  const check = new ProxyCallerCheck({
    launchRoots: () => LAUNCH_ROOTS,
    procJobs: () => PROC_JOBS,
    record: (name, attrs, status) => { events.push({ name, attrs, status }); },
    platform: "linux",
    procRoot,
    ownPid: DAEMON_PID,
    now: () => nowMs,
    schedule: (run) => run(),
    ...overrides,
  });
  return {
    check,
    events,
    advance: (ms: number) => { nowMs += ms; },
    // A fresh registration object per token, as the proxy keys them.
    request: (token: ProxyCallerToken, clientPort: number, routeClass: "send" | "read" | "other" = "read", key: object = {}) => {
      check.observe(key, token, routeClass, { clientPort, serverPort: SERVER_PORT });
      return key;
    },
  };
}

async function onlyEvent(events: Recorded[]): Promise<Record<string, unknown>> {
  await vi.waitFor(() => assert.equal(events.length, 1));
  assert.equal(events[0]!.name, PROXY_CALLER_CHECK_EVENT);
  return events[0]!.attrs;
}

test("a caller from the token's own launch is a match", async () => {
  const { events, request } = makeCheck();
  request(AGENT_A, 50202);
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "match");
  assert.equal(attrs.caller_kind, "same_launch");
  assert.equal(attrs.sampled_by, "first");
  assert.equal(attrs.token_kind, "agent");
  assert.equal(attrs.route_class, "read");
  assert.equal(attrs.agentId, "agent-a");
  assert.equal(typeof attrs.duration_ms, "number");
  // Never a pid or a path.
  assert.ok(!JSON.stringify(attrs).includes("202"), JSON.stringify(attrs));
  assert.ok(!JSON.stringify(attrs).includes(procRoot));
});

test("another agent's process using the token is a mismatch (other_agent)", async () => {
  const { events, request } = makeCheck();
  request(AGENT_A, 50302);
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "mismatch");
  assert.equal(attrs.caller_kind, "other_agent");
});

test("a Worker using its parent's token is worker_of_agent; the parent using its Worker's is parent_of_worker", async () => {
  const first = makeCheck();
  first.request(AGENT_A, 50402);
  const workerCalls = await onlyEvent(first.events);
  assert.equal(workerCalls.outcome, "mismatch");
  assert.equal(workerCalls.caller_kind, "worker_of_agent");

  const second = makeCheck();
  second.request(WORKER_A, 50202);
  const parentCalls = await onlyEvent(second.events);
  assert.equal(parentCalls.outcome, "mismatch");
  assert.equal(parentCalls.caller_kind, "parent_of_worker");
  assert.equal(parentCalls.token_kind, "worker");
  assert.equal(parentCalls.worker, "w1");
});

test("the agent's own `raft proc` job (detached from the runtime) is proc_job_of_agent, not no_launch", async () => {
  const { events, request } = makeCheck();
  request(AGENT_A, 50502);
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "match");
  assert.equal(attrs.caller_kind, "proc_job_of_agent");
});

test("a caller under no launch (a person's shell) is no_launch", async () => {
  const { events, request } = makeCheck();
  request(AGENT_A, 50602);
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "no_launch");
  assert.equal(attrs.caller_kind, undefined);
});

test("/proc/net/tcp6: a ::1 caller and a ::ffff:127.0.0.1 caller are found", async () => {
  const v6 = makeCheck();
  v6.request(AGENT_A, 50702);
  const own = await onlyEvent(v6.events);
  assert.equal(own.outcome, "match");
  assert.equal(own.caller_kind, "same_launch");

  const mapped = makeCheck();
  mapped.request(AGENT_A, 50802);
  const other = await onlyEvent(mapped.events);
  assert.equal(other.outcome, "mismatch");
  assert.equal(other.caller_kind, "other_agent");
});

test("a TIME_WAIT row (inode 0) is skipped: alone it finds nothing; before a live row the live one wins", async () => {
  const alone = makeCheck();
  alone.request(AGENT_A, TIME_WAIT_ONLY_PORT);
  assert.equal((await onlyEvent(alone.events)).error_reason, "socket_not_found");

  const before = makeCheck();
  before.request(AGENT_A, 50202);
  assert.equal((await onlyEvent(before.events)).outcome, "match");
});

test("a root or job without a start identity never matches (its pid may have been reused)", async () => {
  const { events, request } = makeCheck({
    procJobs: () => [{ ...PROC_JOBS[0]!, startIdentity: null }],
  });
  request(AGENT_A, 50502);
  assert.equal((await onlyEvent(events)).outcome, "no_launch");
});

test("a cached parent chain is matched against the root's current start identity", async () => {
  let roots: ProxyCallerLaunchRoot[] = LAUNCH_ROOTS;
  const { events, request } = makeCheck({ launchRoots: () => roots });
  request(AGENT_A, 50202);
  await vi.waitFor(() => assert.equal(events.length, 1));
  assert.equal(events[0]!.attrs.outcome, "match");
  // Runtime 200 ended and its pid now names another recorded root: the cached chain must not match it.
  roots = [{ ...LAUNCH_ROOTS[0]!, startIdentity: "linux:999" }];
  request(AGENT_A, 50202);
  await vi.waitFor(() => assert.equal(events.length, 2));
  assert.equal(events[1]!.attrs.outcome, "no_launch");
});

test("a launch root whose pid was reused (start identity differs) is not taken for the launch", async () => {
  const { events, request } = makeCheck({
    launchRoots: () => [{ ...LAUNCH_ROOTS[0]!, startIdentity: "linux:1" }],
  });
  request(AGENT_A, 50202);
  assert.equal((await onlyEvent(events)).outcome, "no_launch");
});

test("a connection whose socket is not listed is an error, not a guess", async () => {
  const { events, request } = makeCheck();
  request(AGENT_A, 51111);
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "error");
  assert.equal(attrs.error_reason, "socket_not_found");
  // The client finished first: not a fault.
  assert.equal(events[0]!.status, "ok");
});

test("the fd scan is bounded: past the cap the caller is not found", async () => {
  const { events, request } = makeCheck({ maxFdsScanned: 1 });
  request(AGENT_A, 50202);
  assert.equal((await onlyEvent(events)).error_reason, "scan_capped");
});

test("off Linux: unsupported once per token (its first request), without a scan", async () => {
  const { events, request } = makeCheck({ platform: "darwin", findCallerChain: () => { throw new Error("must not scan"); } });
  const key = request(AGENT_A, 50202);
  for (let n = 2; n <= 50; n += 1) request(AGENT_A, 50202, "read", key); // the 50th would be `rate`
  request(AGENT_A, 50202, "send", key);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.attrs.outcome, "unsupported");
  assert.equal(events[0]!.attrs.sampled_by, "first");
});

test("sampling: the first request, then 1 in 50; a send at most once a minute", async () => {
  const { events, request, advance } = makeCheck();
  const key = request(AGENT_A, 50202);
  await vi.waitFor(() => assert.equal(events.length, 1));
  for (let n = 2; n < 50; n += 1) request(AGENT_A, 50202, "read", key);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, 1, "requests 2..49 are not checked");
  request(AGENT_A, 50202, "read", key); // the 50th
  await vi.waitFor(() => assert.equal(events.length, 2));
  assert.equal(events[1]!.attrs.sampled_by, "rate");

  request(AGENT_A, 50202, "send", key);
  await vi.waitFor(() => assert.equal(events.length, 3));
  assert.equal(events[2]!.attrs.sampled_by, "send");
  assert.equal(events[2]!.attrs.route_class, "send");
  advance(30_000);
  request(AGENT_A, 50202, "send", key);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, 3, "a second send within the minute is not checked");
  advance(30_000);
  request(AGENT_A, 50202, "send", key);
  await vi.waitFor(() => assert.equal(events.length, 4));
  assert.equal(events[3]!.attrs.sampled_by, "send");
});

test("the global scan cap: over it the scans are skipped and counted, reported at most once per 10 minutes", async () => {
  const { events, request, advance } = makeCheck();
  for (let n = 0; n < PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE; n += 1) request(AGENT_A, 50202);
  await vi.waitFor(() => assert.equal(events.length, PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE));
  request(AGENT_A, 50202); // skipped: the first cap report, at once
  request(AGENT_A, 50202); // skipped: counted for the next one
  await vi.waitFor(() => assert.equal(events.length, PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE + 1));
  const firstCap = events.at(-1)!.attrs;
  assert.equal(firstCap.sampled_by, "cap");
  assert.equal(firstCap.skipped_count, 1);
  // The daemon's count: no outcome, and no token's ids.
  assert.deepEqual(Object.keys(firstCap).sort(), ["sampled_by", "skipped_count"]);

  advance(10 * 60_000);
  for (let n = 0; n < PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE; n += 1) request(AGENT_A, 50202);
  request(AGENT_A, 50202);
  await vi.waitFor(() => assert.equal(events.length, 2 * PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE + 2));
  const capReports = events.filter((event) => event.attrs.sampled_by === "cap");
  assert.equal(capReports.length, 2);
  assert.equal(capReports[1]!.attrs.skipped_count, 2);
});

async function withUpstream(run: (serverUrl: string) => Promise<void>): Promise<void> {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

async function forwardOnce(): Promise<void> {
  await withUpstream(async (serverUrl) => {
    const handle = await registerAgentCredentialProxy({
      agentId: "agent-a", launchId: "launch-a", serverUrl, apiKey: "sk_agent", activeCapabilities: "read",
    });
    const response = await fetch(`${handle.proxyUrl}/internal/agent-api/server`, {
      headers: { Authorization: `Bearer ${handle.proxyToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
}

test("forwarding still succeeds when the caller check throws in the request's own path", async () => {
  let calls = 0;
  setAgentProxyCallerCheck({ observe: () => { calls += 1; throw new Error("observe exploded"); } });
  await forwardOnce();
  assert.equal(calls, 1, "the hook ran (and threw) in the handler");
});

test("forwarding still succeeds when the deferred lookup throws; the row says exception", async () => {
  const events: Recorded[] = [];
  setAgentProxyCallerCheck(new ProxyCallerCheck({
    launchRoots: () => { throw new Error("roots exploded"); },
    procJobs: () => [],
    record: (name, attrs, status) => { events.push({ name, attrs, status }); },
    platform: "linux",
    now: Date.now,
    findCallerChain: () => { throw new Error("resolver exploded"); },
  }));
  await forwardOnce();
  const attrs = await onlyEvent(events);
  assert.equal(attrs.outcome, "error");
  assert.equal(attrs.error_reason, "exception");
  assert.equal(events[0]!.status, "error");
});

test.runIf(process.platform === "linux")("real /proc: the proxy finds this process as the caller of its own launch", async () => {
  const events: Recorded[] = [];
  const self = await readProcessIdentity(process.pid);
  assert.ok(self);
  setAgentProxyCallerCheck(new ProxyCallerCheck({
    // This test process is both the proxy and the caller: count it as the launch's root.
    launchRoots: () => [{ pid: process.pid, startIdentity: self.startIdentity, owner: "agent-real", launchId: "launch-real" }],
    procJobs: () => [],
    record: (name, attrs, status) => { events.push({ name, attrs, status }); },
    now: Date.now,
    ownPid: -1,
  }));
  await withUpstream(async (serverUrl) => {
    const handle = await registerAgentCredentialProxy({
      agentId: "agent-real", launchId: "launch-real", serverUrl, apiKey: "sk_agent", activeCapabilities: "read",
    });
    const response = await fetch(`${handle.proxyUrl}/internal/agent-api/server`, {
      headers: { Authorization: `Bearer ${handle.proxyToken}` },
    });
    assert.equal(response.status, 200);
    await vi.waitFor(() => assert.equal(events.length, 1), { timeout: 10_000 });
  });
  assert.equal(events[0]!.attrs.outcome, "match", JSON.stringify(events[0]!.attrs));
  assert.equal(events[0]!.attrs.caller_kind, "same_launch");
});
