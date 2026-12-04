// Log-only: does the process calling the credential proxy belong to the
// launch whose proxy token it presented? Every agent and Worker on a Computer
// runs as the same OS user, so one launch can read another's token file and
// use it. This only measures that (`daemon.proxy.caller_check`); it refuses
// nothing, and it never slows or breaks forwarding: sampling is decided
// synchronously in a few map lookups when the request arrives, the lookup
// itself is queued with setImmediate (it runs while the handler is still
// forwarding, so the client's socket is usually still open), and nothing it
// does can throw into the request.
//
// Linux only (v1): the accepted connection's client port -> its socket inode
// in /proc/net/tcp{,6} -> the pid holding `socket:[inode]` in /proc/<pid>/fd
// -> its parent chain (/proc/<pid>/stat) up to a launch's runtime root (the
// runtime ledger) or a `raft proc` job, each only with its recorded start
// identity (a root without one never matches: its pid may have been reused).

import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { parseProcStat, readProcessIdentity } from "./drivers/processTree";
import { parseWorkerKey } from "./worker/workerIdentity";

export const PROXY_CALLER_CHECK_EVENT = "daemon.proxy.caller_check";

/** Non-send requests: one in this many on a token is checked (after its first). */
export const PROXY_CALLER_CHECK_RATE_EVERY = 50;
/** Sends: at most one checked per token per this window. */
export const PROXY_CALLER_CHECK_SEND_INTERVAL_MS = 60_000;
/** /proc scans per minute, for the whole daemon. */
export const PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE = 20;
/** Scans skipped over the cap are reported at most this often. */
export const PROXY_CALLER_CHECK_CAP_REPORT_INTERVAL_MS = 10 * 60_000;
/** One scan reads at most this many fd links; past it the caller is not found (`scan_capped`). */
export const PROXY_CALLER_CHECK_MAX_FDS_SCANNED = 20_000;
const MAX_ANCESTOR_DEPTH = 64;
const CHAIN_CACHE_MAX = 512;

export type ProxyCallerCheckOutcome = "match" | "mismatch" | "no_launch" | "unsupported" | "error";
export type ProxyCallerKind =
  | "same_launch"
  | "parent_of_worker"
  | "worker_of_agent"
  | "other_launch_same_agent"
  | "proc_job_of_agent"
  | "other_agent";
export type ProxyCallerRouteClass = "send" | "read" | "other";
export type ProxyCallerSampledBy = "first" | "rate" | "send" | "cap";
export type ProxyCallerErrorReason = "socket_not_found" | "pid_not_found" | "scan_capped" | "exception";

/** The launch a proxy token belongs to: `agentId` speaks (a Worker's is its parent's), `owner` is the agent id or the Worker's key. */
export interface ProxyCallerToken {
  agentId: string;
  owner: string;
  launchId: string | null;
}

/** A launch's runtime root process, as the runtime ledger recorded it. */
export interface ProxyCallerLaunchRoot {
  pid: number;
  startIdentity: string;
  owner: string;
  launchId: string | null;
}

/** A running `raft proc` job (it detaches from its runtime's tree). `startIdentity` null: not read, never matched. */
export interface ProxyCallerProcJob {
  pid: number;
  startIdentity: string | null;
  agentId: string;
}

/** The accepted connection, as the proxy saw it. */
export interface ProxyCallerConnection {
  clientPort: number;
  serverPort: number;
}

export type ProxyCallerRoot =
  | { kind: "launch"; owner: string; launchId: string | null }
  | { kind: "proc_job"; agentId: string };

type ChainEntry = { pid: number; startIdentity: string | null };
type CallerChain = { ok: true; chain: readonly ChainEntry[] } | { ok: false; reason: Exclude<ProxyCallerErrorReason, "exception"> };

export interface ProxyCallerCheckDeps {
  launchRoots(): readonly ProxyCallerLaunchRoot[];
  procJobs(): readonly ProxyCallerProcJob[];
  record(name: string, attrs: Record<string, unknown>, status?: "ok" | "error"): void;
  platform?: NodeJS.Platform;
  /** Tests: a fake /proc tree. */
  procRoot?: string;
  /** The daemon's pid: never the caller, and where a parent walk stops. */
  ownPid?: number;
  /** The daemon's clock (ms). */
  now: () => number;
  maxFdsScanned?: number;
  /** Tests: replace the /proc lookup (e.g. one that throws). */
  findCallerChain?: (connection: ProxyCallerConnection) => Promise<CallerChain>;
  /** Tests: run the lookup now instead of after the handler returned. */
  schedule?: (run: () => void) => void;
}

export function proxyCallerRouteClass(routeFamily: string, method: string): ProxyCallerRouteClass {
  if (routeFamily === "agent-api/send") return "send";
  return method === "GET" || method === "HEAD" ? "read" : "other";
}

/** Pure: what a caller descending from `root` is to the token's launch. */
export function classifyProxyCaller(
  token: ProxyCallerToken,
  root: ProxyCallerRoot | null,
): { outcome: "match" | "mismatch" | "no_launch"; callerKind?: ProxyCallerKind } {
  if (!root) return { outcome: "no_launch" };
  const tokenWorker = parseWorkerKey(token.owner);
  if (root.kind === "proc_job") {
    if (root.agentId !== token.agentId) return { outcome: "mismatch", callerKind: "other_agent" };
    // An agent's own job runs as the agent; a Worker has no jobs (proc is refused to it).
    return { outcome: tokenWorker ? "mismatch" : "match", callerKind: "proc_job_of_agent" };
  }
  if (root.owner === token.owner && root.launchId === token.launchId) return { outcome: "match", callerKind: "same_launch" };
  const callerWorker = parseWorkerKey(root.owner);
  if (tokenWorker && !callerWorker && root.owner === token.agentId) return { outcome: "mismatch", callerKind: "parent_of_worker" };
  if (!tokenWorker && callerWorker?.parentAgentId === token.agentId) return { outcome: "mismatch", callerKind: "worker_of_agent" };
  if ((callerWorker?.parentAgentId ?? root.owner) === token.agentId) return { outcome: "mismatch", callerKind: "other_launch_same_agent" };
  return { outcome: "mismatch", callerKind: "other_agent" };
}

type TokenState = { requests: number; lastSendCheckMs: number | null };

export class ProxyCallerCheck {
  /** Keyed by the token's registration object: no token is kept. */
  private readonly tokens = new WeakMap<object, TokenState>();
  private readonly scanTimes: number[] = [];
  private skipped = 0;
  private lastCapReportMs: number | null = null;
  /** pid -> its parent chain, valid while the pid keeps its start identity. */
  private readonly chains = new Map<number, { startIdentity: string; chain: readonly ChainEntry[] }>();

  constructor(private readonly deps: ProxyCallerCheckDeps) {}

  /** Called on every authenticated request; decides synchronously, looks up later. Never throws. */
  observe(tokenKey: object, token: ProxyCallerToken, routeClass: ProxyCallerRouteClass, connection: ProxyCallerConnection | null): void {
    try {
      const sampledBy = this.sample(tokenKey, routeClass);
      if (!sampledBy) return;
      const base = this.baseAttrs(token, routeClass);
      const platform = this.deps.platform ?? process.platform;
      if (platform !== "linux") {
        // Once per token: there is nothing more to learn from its later requests.
        if (sampledBy === "first") this.schedule(() => this.emit({ ...base, sampled_by: sampledBy, outcome: "unsupported", duration_ms: 0 }));
        return;
      }
      if (!this.takeScan()) {
        this.skipped += 1;
        const now = this.now();
        if (this.lastCapReportMs === null || now - this.lastCapReportMs >= PROXY_CALLER_CHECK_CAP_REPORT_INTERVAL_MS) {
          const skippedCount = this.skipped;
          this.skipped = 0;
          this.lastCapReportMs = now;
          // The count is the whole daemon's: no token's ids on it.
          this.schedule(() => this.emit({ sampled_by: "cap", skipped_count: skippedCount }));
        }
        return;
      }
      this.schedule(() => { void this.check(token, base, sampledBy, connection); });
    } catch {
      // Telemetry only: never the request's problem.
    }
  }

  private sample(tokenKey: object, routeClass: ProxyCallerRouteClass): Exclude<ProxyCallerSampledBy, "cap"> | null {
    const now = this.now();
    let state = this.tokens.get(tokenKey);
    const first = !state;
    if (!state) {
      state = { requests: 0, lastSendCheckMs: null };
      this.tokens.set(tokenKey, state);
    }
    state.requests += 1;
    if (routeClass === "send") {
      const due = state.lastSendCheckMs === null || now - state.lastSendCheckMs >= PROXY_CALLER_CHECK_SEND_INTERVAL_MS;
      if (!first && !due) return null;
      state.lastSendCheckMs = now;
      return first ? "first" : "send";
    }
    if (first) return "first";
    return state.requests % PROXY_CALLER_CHECK_RATE_EVERY === 0 ? "rate" : null;
  }

  private takeScan(): boolean {
    const now = this.now();
    while (this.scanTimes.length > 0 && now - this.scanTimes[0]! >= 60_000) this.scanTimes.shift();
    if (this.scanTimes.length >= PROXY_CALLER_CHECK_SCAN_CAP_PER_MINUTE) return false;
    this.scanTimes.push(now);
    return true;
  }

  private async check(
    token: ProxyCallerToken,
    base: Record<string, unknown>,
    sampledBy: Exclude<ProxyCallerSampledBy, "cap">,
    connection: ProxyCallerConnection | null,
  ): Promise<void> {
    const started = this.now();
    try {
      const found: CallerChain = connection
        ? await (this.deps.findCallerChain ?? ((c) => this.findCallerChain(c)))(connection)
        : { ok: false, reason: "socket_not_found" };
      const duration_ms = this.now() - started;
      if (!found.ok) {
        // Usually the client finished first: not a fault, so the status stays ok.
        this.emit({ ...base, sampled_by: sampledBy, outcome: "error", error_reason: found.reason, duration_ms });
        return;
      }
      const { outcome, callerKind } = classifyProxyCaller(token, this.rootOf(found.chain));
      this.emit({ ...base, sampled_by: sampledBy, outcome, ...(callerKind ? { caller_kind: callerKind } : {}), duration_ms });
    } catch {
      this.emit({ ...base, sampled_by: sampledBy, outcome: "error", error_reason: "exception", duration_ms: this.now() - started }, "error");
    }
  }

  /** The nearest launch root or job in the chain, each only while its pid keeps the recorded start identity. */
  private rootOf(chain: readonly ChainEntry[]): ProxyCallerRoot | null {
    const launches = new Map<number, ProxyCallerLaunchRoot>();
    for (const root of this.deps.launchRoots()) if (!launches.has(root.pid)) launches.set(root.pid, root);
    const jobs = new Map(this.deps.procJobs().map((job) => [job.pid, job]));
    // The chain may be cached: a root whose pid now names another process has another start identity.
    const same = (recorded: string | null, entry: ChainEntry) => recorded !== null && recorded === entry.startIdentity;
    for (const entry of chain) {
      const launch = launches.get(entry.pid);
      if (launch && same(launch.startIdentity, entry)) return { kind: "launch", owner: launch.owner, launchId: launch.launchId };
      const job = jobs.get(entry.pid);
      if (job && same(job.startIdentity, entry)) return { kind: "proc_job", agentId: job.agentId };
    }
    return null;
  }

  private async findCallerChain(connection: ProxyCallerConnection): Promise<CallerChain> {
    const inode = await this.socketInode(connection);
    if (!inode) return { ok: false, reason: "socket_not_found" };
    const pid = await this.pidHolding(inode);
    if (pid === "capped") return { ok: false, reason: "scan_capped" };
    if (pid === null) return { ok: false, reason: "pid_not_found" };
    const identity = await this.identityOf(pid);
    if (!identity) return { ok: false, reason: "pid_not_found" };
    const cached = this.chains.get(pid);
    if (cached && cached.startIdentity === identity.startIdentity) return { ok: true, chain: cached.chain };
    const chain = await this.parentChain(pid);
    if (this.chains.size >= CHAIN_CACHE_MAX) this.chains.clear();
    this.chains.set(pid, { startIdentity: identity.startIdentity, chain });
    return { ok: true, chain };
  }

  /** The client end's socket inode: local = loopback:clientPort, remote = loopback:serverPort. */
  private async socketInode(connection: ProxyCallerConnection): Promise<string | null> {
    for (const file of ["tcp", "tcp6"]) {
      let text: string;
      try {
        text = await readFile(path.join(this.procRoot(), "net", file), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n").slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 10) continue;
        const local = parseHexEndpoint(fields[1]!);
        const remote = parseHexEndpoint(fields[2]!);
        if (!local || !remote) continue;
        if (local.port !== connection.clientPort || remote.port !== connection.serverPort) continue;
        if (!isLoopbackHex(local.addr) || !isLoopbackHex(remote.addr)) continue;
        const inode = fields[9]!;
        if (/^[1-9][0-9]*$/.test(inode)) return inode;
      }
    }
    return null;
  }

  private async pidHolding(inode: string): Promise<number | "capped" | null> {
    const target = `socket:[${inode}]`;
    const maxFds = this.deps.maxFdsScanned ?? PROXY_CALLER_CHECK_MAX_FDS_SCANNED;
    const ownPid = this.deps.ownPid ?? process.pid;
    const pids = (await readdir(this.procRoot()))
      .filter((name) => /^[1-9][0-9]*$/.test(name))
      .map(Number)
      .filter((pid) => pid !== ownPid)
      // Callers are usually recent processes.
      .sort((a, b) => b - a);
    let scanned = 0;
    for (const pid of pids) {
      const fdDir = path.join(this.procRoot(), String(pid), "fd");
      let fds: string[];
      try {
        fds = await readdir(fdDir);
      } catch {
        continue; // Gone, or not ours.
      }
      for (const fd of fds) {
        scanned += 1;
        if (scanned > maxFds) return "capped";
        try {
          if ((await readlink(path.join(fdDir, fd))) === target) return pid;
        } catch {
          // Closed while reading.
        }
      }
    }
    return null;
  }

  private async parentChain(pid: number): Promise<ChainEntry[]> {
    const ownPid = this.deps.ownPid ?? process.pid;
    const chain: ChainEntry[] = [];
    for (let current = pid; current > 1 && current !== ownPid && chain.length < MAX_ANCESTOR_DEPTH;) {
      if (chain.some((entry) => entry.pid === current)) break;
      let text: string;
      try {
        text = await this.readStat(current);
      } catch {
        break;
      }
      const identity = await readProcessIdentity(current, { platform: "linux", readProcStat: () => text });
      chain.push({ pid: current, startIdentity: identity?.startIdentity ?? null });
      const stat = parseProcStat(text);
      if (!stat) break;
      current = stat.ppid;
    }
    return chain;
  }

  private async identityOf(pid: number) {
    try {
      const text = await this.readStat(pid);
      return await readProcessIdentity(pid, { platform: "linux", readProcStat: () => text });
    } catch {
      return null;
    }
  }

  private readStat(pid: number): Promise<string> {
    return readFile(path.join(this.procRoot(), String(pid), "stat"), "utf8");
  }

  private baseAttrs(token: ProxyCallerToken, routeClass: ProxyCallerRouteClass): Record<string, unknown> {
    const worker = parseWorkerKey(token.owner);
    return {
      agentId: token.agentId,
      ...(worker ? { worker: worker.name } : {}),
      launchId: token.launchId,
      token_kind: worker ? "worker" : "agent",
      route_class: routeClass,
    };
  }

  private emit(attrs: Record<string, unknown>, status: "ok" | "error" = "ok"): void {
    try {
      this.deps.record(PROXY_CALLER_CHECK_EVENT, attrs, status);
    } catch {
      // Telemetry only.
    }
  }

  private schedule(run: () => void): void {
    (this.deps.schedule ?? ((fn) => { setImmediate(fn); }))(() => {
      try {
        run();
      } catch {
        // Telemetry only.
      }
    });
  }

  private procRoot(): string {
    return this.deps.procRoot ?? "/proc";
  }

  private now(): number {
    return this.deps.now();
  }
}

/** `/proc/net/tcp{,6}` endpoint `ADDR:PORT` (hex). */
function parseHexEndpoint(value: string): { addr: string; port: number } | null {
  const [addr, port] = value.split(":");
  if (!addr || !port || !/^[0-9A-Fa-f]+$/.test(addr) || !/^[0-9A-Fa-f]{4}$/.test(port)) return null;
  return { addr: addr.toUpperCase(), port: parseInt(port, 16) };
}

/** 127.0.0.0/8 (kernel byte order: the first octet is the last byte), its v4-mapped form, or ::1. */
function isLoopbackHex(addr: string): boolean {
  if (addr.length === 8) return addr.endsWith("7F");
  if (addr.length === 32) {
    return addr === "00000000000000000000000001000000"
      || (addr.startsWith("0000000000000000FFFF0000") && addr.endsWith("7F"));
  }
  return false;
}
