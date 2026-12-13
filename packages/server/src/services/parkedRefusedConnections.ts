/**
 * Parked sockets of Computers refused on `ready` for being below the built-in
 * version floor (agentOrchestrator refuseUnsupportedComputerAtReady).
 *
 * Closing such a socket does not make the daemon go away. Every Computer below
 * 1.0.53 (computer-v1.0.4..1.0.52, packages/daemon/src/connection.ts) resets
 * its 1-30 s reconnect backoff as soon as a socket opens and ignores close
 * codes, close reasons and Retry-After, so a 4005 close only brings it back:
 * about 750 of them made ~3.9M requests a day. A parked socket instead stays
 * open and idle, so the daemon has nothing to reconnect from. The machine is
 * offline and released as before; the socket only carries keepalives.
 *
 * Keepalive: those daemons run a 70 s inbound watchdog that counts JSON
 * (application) messages only, not WebSocket protocol pings: after 70 s of
 * silence they send `{"type":"ping"}`, and 70 s later without any inbound
 * message they terminate and reconnect. So a parked socket gets an
 * application `{"type":"ping"}` every 20 s (their core answers
 * `{"type":"pong"}`; 20 s stays clear of CloudFront's 30 s origin read
 * timeout), and the daemon's own `{"type":"ping"}` is answered with
 * `{"type":"pong"}`. Every other inbound frame is dropped unread.
 *
 * It also gets a WebSocket protocol ping every 5 s, like a live machine
 * connection (agentOrchestrator MACHINE_WS_PING_DEFAULT_INTERVAL_MS, task
 * #354): some proxies/NATs/VPNs drop connections idle for ~12-20 s, and a
 * parked socket cut there would bring the daemon straight back. The `ws`
 * client answers protocol pings itself, on every daemon version.
 *
 * Liveness: any inbound frame (the pong, the daemon's own ping, anything
 * else) counts; a socket with no inbound frame for 2 minutes is terminated,
 * so half-open sockets do not stay parked.
 *
 * Still refused: a parked daemon never sends another `ready`, so the refusal
 * time (machines.versionRefusedAt) would stop moving and the web's reinstall
 * notice, which shows only for a refusal in the last 7 days, would end 7
 * days after parking although the open socket proves the Computer still runs.
 * So while a socket stays parked (and alive, see Liveness), `onStillRefused`
 * runs for its machine at most every PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS
 * (not at park: the refusal itself just wrote it). Best effort: a failure is
 * logged and never touches the socket.
 *
 * Bounds: one parked socket per key fingerprint (per machine without one); a
 * new park on the same key closes the older one. At most 5,000 per replica:
 * over the cap the caller falls back to the 4005 close.
 */

import type { RawData } from "ws";

import { parkedRefusedConnectionEventsTotal, parkedRefusedConnections as parkedRefusedConnectionsGauge } from "../metrics";

export const PARKED_REFUSED_PING_INTERVAL_MS = 20_000;
export const PARKED_REFUSED_WS_PING_INTERVAL_MS = 5_000;
export const PARKED_REFUSED_INBOUND_TIMEOUT_MS = 120_000;
export const PARKED_REFUSED_MAX_CONNECTIONS = 5_000;
/** How often a parked socket's machine gets its refusal time refreshed (onStillRefused). */
export const PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS = 60 * 60 * 1000;
/** The close a replaced parked socket gets: the version refusal's own. */
export const PARKED_REFUSED_REPLACED_CLOSE_CODE = 4005;
export const PARKED_REFUSED_REPLACED_CLOSE_REASON = "computer_version_unsupported";
/** Larger frames are never a ping; they are dropped without parsing. */
const MAX_PING_FRAME_BYTES = 256;

const PING_FRAME = JSON.stringify({ type: "ping" });
const PONG_FRAME = JSON.stringify({ type: "pong" });

/** The `ws` WebSocket surface parking needs (narrow, so tests can fake it). */
export interface ParkableSocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: "message", listener: (data: RawData | string, isBinary?: boolean) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
  off(event: "message", listener: (data: RawData | string, isBinary?: boolean) => void): unknown;
  off(event: "close" | "error", listener: () => void): unknown;
}

export interface ParkedRefusedClock {
  now(): number;
  scheduleRepeated(fn: () => void, ms: number): unknown;
  cancelRepeated(timer: unknown): void;
}

/** Outcomes counted in slock_machine_parked_refused_connection_events_total. */
export type ParkedRefusedEvent = "parked" | "replaced" | "cap_exceeded" | "pong_timeout" | "closed";

export type ParkOutcome =
  /** Parked (a previous parked socket on the same key, if any, was closed). */
  | "parked"
  /** Over the cap: not parked; the caller closes it as before. */
  | "cap_exceeded"
  /** Already closing or closed: nothing to park, nothing to close. */
  | "not_open";

interface ParkedEntry {
  ws: ParkableSocket;
  key: string;
  machineId: string;
  lastInboundAt: number;
  /** Last onStillRefused run (the park itself counts: the refusal just wrote it). */
  stillRefusedAt: number;
  timer: unknown;
  wsPingTimer: unknown;
  onMessage: (data: RawData | string, isBinary?: boolean) => void;
  onGone: () => void;
}

const OPEN = 1;

const systemClock: ParkedRefusedClock = {
  now: () => Date.now(),
  scheduleRepeated: (fn, ms) => setInterval(fn, ms),
  cancelRepeated: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

function frameText(data: RawData | string): string | null {
  if (typeof data === "string") return data.length <= MAX_PING_FRAME_BYTES ? data : null;
  if (Buffer.isBuffer(data)) return data.length <= MAX_PING_FRAME_BYTES ? data.toString("utf8") : null;
  return null;
}

function isPingFrame(data: RawData | string): boolean {
  const text = frameText(data);
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "ping";
  } catch {
    return false;
  }
}

export class ParkedRefusedConnections {
  private readonly byWs = new Map<ParkableSocket, ParkedEntry>();
  private readonly byKey = new Map<string, ParkedEntry>();
  /** Every socket ever parked here: its later close/error must not run machine disconnect handling again. */
  private readonly everParked = new WeakSet<object>();
  private readonly clock: ParkedRefusedClock;
  private readonly maxConnections: number;
  private readonly pingIntervalMs: number;
  private readonly wsPingIntervalMs: number;
  private readonly inboundTimeoutMs: number;
  private readonly onStillRefused: ((machineId: string) => Promise<unknown> | unknown) | null;
  private readonly stillRefusedIntervalMs: number;

  constructor(options: {
    clock?: ParkedRefusedClock;
    maxConnections?: number;
    pingIntervalMs?: number;
    wsPingIntervalMs?: number;
    inboundTimeoutMs?: number;
    /** Refreshes the machine's refusal time while its socket stays parked; see the file comment. */
    onStillRefused?: (machineId: string) => Promise<unknown> | unknown;
    stillRefusedIntervalMs?: number;
  } = {}) {
    this.clock = options.clock ?? systemClock;
    this.maxConnections = options.maxConnections ?? PARKED_REFUSED_MAX_CONNECTIONS;
    this.pingIntervalMs = options.pingIntervalMs ?? PARKED_REFUSED_PING_INTERVAL_MS;
    this.wsPingIntervalMs = options.wsPingIntervalMs ?? PARKED_REFUSED_WS_PING_INTERVAL_MS;
    this.inboundTimeoutMs = options.inboundTimeoutMs ?? PARKED_REFUSED_INBOUND_TIMEOUT_MS;
    this.onStillRefused = options.onStillRefused ?? null;
    this.stillRefusedIntervalMs = options.stillRefusedIntervalMs ?? PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS;
  }

  get size(): number {
    return this.byWs.size;
  }

  /** Parked right now. */
  has(ws: object): boolean {
    return this.byWs.has(ws as ParkableSocket);
  }

  /** Parked now or earlier on this replica (closed parked sockets included). */
  wasParked(ws: object): boolean {
    return this.everParked.has(ws);
  }

  /** The parked sockets, for the drain going-away. */
  snapshot(): Array<{ machineId: string; ws: ParkableSocket }> {
    return [...this.byWs.values()].map(({ machineId, ws }) => ({ machineId, ws }));
  }

  /**
   * Parks `ws`, keyed on the key fingerprint (`machine:<id>` without one).
   * The caller has already released the machine; from here on this registry
   * owns the socket until it closes.
   */
  park(ws: ParkableSocket, input: { fingerprint: string | null; machineId: string }): ParkOutcome {
    if (ws.readyState !== OPEN) return "not_open";
    if (this.byWs.has(ws)) return "parked";
    const key = input.fingerprint ? `key:${input.fingerprint}` : `machine:${input.machineId}`;
    const previous = this.byKey.get(key);
    if (previous) {
      // The same key again: the older socket is a daemon that already
      // reconnected (or a half-open leftover). Keep one per key.
      this.remove(previous, "replaced");
      try {
        previous.ws.close(PARKED_REFUSED_REPLACED_CLOSE_CODE, PARKED_REFUSED_REPLACED_CLOSE_REASON);
      } catch {
        try { previous.ws.terminate(); } catch { /* already gone */ }
      }
    }
    if (this.byWs.size >= this.maxConnections) {
      parkedRefusedConnectionEventsTotal.inc({ outcome: "cap_exceeded" });
      return "cap_exceeded";
    }
    const entry: ParkedEntry = {
      ws,
      key,
      machineId: input.machineId,
      lastInboundAt: this.clock.now(),
      stillRefusedAt: this.clock.now(),
      timer: null,
      wsPingTimer: null,
      onMessage: (data) => this.onInbound(entry, data),
      onGone: () => this.remove(entry, "closed"),
    };
    ws.on("message", entry.onMessage);
    ws.on("close", entry.onGone);
    ws.on("error", entry.onGone);
    entry.timer = this.clock.scheduleRepeated(() => this.tick(entry), this.pingIntervalMs);
    if (this.wsPingIntervalMs > 0) {
      entry.wsPingTimer = this.clock.scheduleRepeated(() => this.wsPing(entry), this.wsPingIntervalMs);
    }
    this.byWs.set(ws, entry);
    this.byKey.set(key, entry);
    this.everParked.add(ws);
    parkedRefusedConnectionsGauge.inc();
    parkedRefusedConnectionEventsTotal.inc({ outcome: "parked" });
    return "parked";
  }

  /** Shutdown: closes every parked socket now and stops all timers. */
  closeAll(code: number, reason: string): number {
    let closed = 0;
    for (const entry of [...this.byWs.values()]) {
      this.remove(entry, "closed");
      try {
        if (entry.ws.readyState === OPEN) {
          entry.ws.close(code, reason);
          closed += 1;
        }
      } catch {
        // Already gone.
      }
    }
    return closed;
  }

  private onInbound(entry: ParkedEntry, data: RawData | string): void {
    if (this.byWs.get(entry.ws) !== entry) return;
    entry.lastInboundAt = this.clock.now();
    // The daemon's watchdog probe; everything else is dropped unread.
    if (!isPingFrame(data)) return;
    try {
      if (entry.ws.readyState === OPEN) entry.ws.send(PONG_FRAME);
    } catch {
      // A failed send ends in close/error, which removes the entry.
    }
  }

  private wsPing(entry: ParkedEntry): void {
    if (this.byWs.get(entry.ws) !== entry) return;
    try {
      if (entry.ws.readyState === OPEN) entry.ws.ping();
    } catch {
      // Best effort, as for live connections; liveness is the JSON ping's.
    }
  }

  private tick(entry: ParkedEntry): void {
    if (this.byWs.get(entry.ws) !== entry) return;
    if (this.clock.now() - entry.lastInboundAt >= this.inboundTimeoutMs) {
      this.remove(entry, "pong_timeout");
      try { entry.ws.terminate(); } catch { /* already gone */ }
      return;
    }
    try {
      if (entry.ws.readyState === OPEN) entry.ws.send(PING_FRAME);
    } catch {
      // As above.
    }
    this.refreshStillRefused(entry);
  }

  /** Runs onStillRefused when due; never throws and never waits for it. */
  private refreshStillRefused(entry: ParkedEntry): void {
    if (!this.onStillRefused) return;
    const now = this.clock.now();
    if (now - entry.stillRefusedAt < this.stillRefusedIntervalMs) return;
    entry.stillRefusedAt = now;
    const warn = (error: unknown) => {
      console.warn(`[Machine ${entry.machineId}] parked refusal not refreshed: ${error instanceof Error ? error.message : String(error)}`);
    };
    try {
      void Promise.resolve(this.onStillRefused(entry.machineId)).catch(warn);
    } catch (error) {
      warn(error);
    }
  }

  /** Idempotent: each parked socket is removed and counted once. */
  private remove(entry: ParkedEntry, outcome: Exclude<ParkedRefusedEvent, "parked" | "cap_exceeded">): void {
    if (this.byWs.get(entry.ws) !== entry) return;
    this.byWs.delete(entry.ws);
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
    this.clock.cancelRepeated(entry.timer);
    entry.timer = null;
    if (entry.wsPingTimer !== null) this.clock.cancelRepeated(entry.wsPingTimer);
    entry.wsPingTimer = null;
    entry.ws.off("message", entry.onMessage);
    entry.ws.off("close", entry.onGone);
    entry.ws.off("error", entry.onGone);
    parkedRefusedConnectionsGauge.dec();
    parkedRefusedConnectionEventsTotal.inc({ outcome });
  }
}
