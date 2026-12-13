/**
 * Reconnect admission (deployment postmortem improvement 5, task
 * #raft-botiverse-deployment:#304).
 *
 * During a deploy each old task closes its connections over the drain spread,
 * and every reconnecting browser session and Computer then reloads its state
 * from primary PG (a web session's `sync:resume`, then its HTTP rereads; a
 * Computer's `ready` reconcile). Unbounded, ~800 sessions per batch put ~293
 * concurrent connections on PG. This module bounds how many reconnects ONE
 * task (process) recovers at a time: a fixed number of slots per kind, taken
 * when a reconnect is admitted and given back when its recovery is over.
 * A reconnect that finds every slot taken is refused before it connects
 * (`Slock-Reason: server_busy` with Retry-After: 503 on the web handshake,
 * socket/index.ts; 429 on /daemon/connect, routes/daemon.ts), and
 * the client retries with its own growing backoff, as for a draining task's
 * 503 `server_draining`.
 *
 * Off unless configured (SLOCK_RECONNECT_ADMISSION_WEB_SLOTS /
 * SLOCK_RECONNECT_ADMISSION_DAEMON_SLOTS; 0 or unset = no gate).
 * Web handshakes that have not authenticated are bounded apart (Tenny,
 * #raft-botiverse-deployment:#304): their slot goes back at WEB_AUTH_CAP_MS
 * or as soon as auth refuses them, and one client IP holds at most a few such
 * slots (SLOCK_RECONNECT_ADMISSION_WEB_PENDING_PER_IP, default 4; when the
 * visitor's address is known), so handshakes that never
 * authenticate cannot keep the recovering sessions out. Not bounded here: one
 * valid account opening sockets from many addresses (up to the 15 s cap each);
 * that is authenticated abuse, for rate limiting.
 * Sizing (PR description): total slots ≈ PG target connections ÷ 5–7
 * connections per recovering session (20–40); per task = floor(total ÷ tasks).
 */
import {
  reconnectAdmissionFallbackTimeoutsTotal,
  reconnectAdmissionLateAuthTotal,
  reconnectAdmissionOccupancySeconds,
  reconnectAdmissionRefusedTotal,
  reconnectAdmissionSlots,
  reconnectAdmissionSlotsInUse,
  reconnectAdmissionWaitSeconds,
} from "../metrics";

/** `web`: a Socket.IO session (every client kind). `computer`: a Computer's `ready` reconcile. */
export type ReconnectAdmissionKind = "web" | "computer";

/** Why a slot was given back (the occupancy histogram's `release` label). */
export type SlotReleaseReason =
  /** web: `sync:resume` finished, plus the tail. daemon: the reconcile finished. */
  | "recovered"
  /** web: an authenticated session sent no `sync:resume` within the cap (a first connect has no lastSeq). */
  | "cap"
  /** web: the handshake did not show a validly signed access token within the auth cap (never sent one, or a session never opened). */
  | "auth_cap"
  /** web: the Socket.IO auth middleware refused the socket. */
  | "auth_refused"
  /** web: the session's transport closed first. */
  | "disconnect"
  /** web: a `sync:resume` still running after the resume ceiling; computer: a reconcile past DAEMON_READY_SLOT_CEILING_MS (leak guards; expected 0). */
  | "ceiling"
  /** computer: the connection closed or was replaced while its ready waited; nothing reconciled. */
  | "stale";

export const RECONNECT_ADMISSION_REFUSAL_REASON = "server_busy";

/**
 * Why a reconnect was refused with `server_busy` (the refusal counter's
 * `cause` label and the trace event's `cause`): every slot was taken, or (web)
 * the client's IP already holds a slot for a handshake not yet authenticated.
 * `slots_full` is expected in normal operation; the alert is a refused share
 * above 5% within 10 minutes (docs/operations/server-release.md). `ip_pending` also happens when one browser, office or carrier NAT opens two
 * sockets at once.
 */
export type AdmissionRefusalCause = "slots_full" | "ip_pending";
const REFUSAL_CAUSES_BY_KIND: Record<ReconnectAdmissionKind, readonly AdmissionRefusalCause[]> = {
  web: ["slots_full", "ip_pending"],
  computer: ["slots_full"],
};

/** Retry-After (seconds) on a `server_busy` refusal. Clients use their own backoff; this is a hint. */
export const RECONNECT_ADMISSION_RETRY_AFTER_SECONDS = 5;

/**
 * Web: how long a slot stays taken after `sync:resume` finished, for the
 * session's HTTP rereads that follow it (unread, sync pull, sidebar order).
 */
export const DEFAULT_WEB_TAIL_MS = 2_000;
export const MAX_WEB_TAIL_MS = 3_000;
/**
 * Web: a handshake that has not shown a validly signed access token by now
 * gives its slot back (release `auth_cap`), so handshakes that never
 * authenticate keep an authenticated client out for at most this long
 * (Tenny, #raft-botiverse-deployment:#304).
 */
export const WEB_AUTH_CAP_MS = 3_000;
/**
 * Web: how many slots one client IP may hold for handshakes not yet
 * authenticated (SLOCK_RECONNECT_ADMISSION_WEB_PENDING_PER_IP). A few, not
 * one: tabs of one browser and people behind one NAT reconnect together.
 */
export const DEFAULT_WEB_PENDING_PER_IP = 4;
/** Web: an authenticated session that never sends `sync:resume` (a first connect) gives its slot back after this. */
export const WEB_NO_RESUME_CAP_MS = 15_000;
/** Web: a `sync:resume` that has not settled after this gives its slot back anyway (leak guard). */
export const WEB_RESUME_CEILING_MS = 60_000;
/**
 * Daemon fallback: a `ready` that arrives on an accepted connection while
 * every slot is taken (the connect-time check admitted it a moment before
 * others filled the slots) waits this long for one, then its connection is
 * closed with WebSocket 1013 (Try Again Later) `admission_wait_timeout` and
 * the daemon reconnects.
 */
export const DAEMON_READY_SLOT_WAIT_MS = 60_000;
export const DAEMON_READY_BUSY_CLOSE_CODE = 1013;
/**
 * Computer: a ready reconcile (and the passes it started) still holding its
 * slot after this gives it back anyway (release `ceiling`; leak guard for a
 * hung await, expected 0), so a stuck reconcile cannot close the task to
 * every Computer.
 */
export const DAEMON_READY_SLOT_CEILING_MS = 120_000;
export const DAEMON_READY_WAIT_TIMEOUT_REASON = "admission_wait_timeout";

export interface SlotLease {
  /** Give the slot back. Idempotent: only the first call counts. */
  release(reason: SlotReleaseReason): void;
  readonly released: boolean;
}

export interface ReconnectAdmissionSnapshot {
  slots: number;
  inUse: number;
  waiting: number;
  admitted: number;
  refused: number;
  fallbackTimeouts: number;
}

type Waiter = { resolve: (lease: SlotLease | null) => void; timer: ReturnType<typeof setTimeout>; startedAt: number };

/**
 * A counting gate for one kind. In-process: each ECS task has its own, so a
 * task's slots bound that task's recovery load.
 */
export class ReconnectAdmissionGate {
  private inUseCount = 0;
  private readonly waiters: Waiter[] = [];
  private counters = { admitted: 0, refused: 0, fallbackTimeouts: 0 };

  constructor(readonly kind: ReconnectAdmissionKind, readonly slots: number) {
    reconnectAdmissionSlots.set({ kind }, slots);
    reconnectAdmissionSlotsInUse.set({ kind }, 0);
    // Export each refusal series at 0 from the start: a labeled counter that first
    // appears mid-wave loses that wave's count to `increase()` (#proj-deploy:#64,
    // a fresh task's first wave read 84 refusals for 166).
    for (const cause of REFUSAL_CAUSES_BY_KIND[kind]) reconnectAdmissionRefusedTotal.inc({ kind, cause }, 0);
  }

  /** Whether the gate limits anything (slots > 0). */
  get enabled(): boolean {
    return this.slots > 0;
  }

  get inUse(): number {
    return this.inUseCount;
  }

  /** Whether a new reconnect would be refused now. Never true when disabled. */
  get full(): boolean {
    return this.enabled && this.inUseCount >= this.slots;
  }

  /**
   * Take a slot now, or null (counted as one refusal) when every slot is
   * taken. Disabled gate: always a lease that holds nothing.
   */
  tryAcquire(): SlotLease | null {
    if (!this.enabled) return UNGATED_LEASE;
    if (this.full) {
      this.recordRefusal("slots_full");
      return null;
    }
    return this.take();
  }

  /** Count and report one `server_busy` refusal (also used by the /daemon/connect check on `full`). */
  recordRefusal(cause: AdmissionRefusalCause): void {
    this.counters.refused += 1;
    reconnectAdmissionRefusedTotal.inc({ kind: this.kind, cause });
    reportAdmissionRefusal({ reason: RECONNECT_ADMISSION_REFUSAL_REASON, source: this.kind, cause, slotsInUse: this.inUseCount, slots: this.slots });
  }

  /**
   * Wait at most `timeoutMs` for a slot (first come, first served). Null on
   * timeout, counted as a fallback timeout. Disabled gate: an ungated lease at once.
   */
  acquire(timeoutMs: number): Promise<SlotLease | null> {
    if (!this.enabled) return Promise.resolve(UNGATED_LEASE);
    if (!this.full && this.waiters.length === 0) {
      reconnectAdmissionWaitSeconds.observe({ kind: this.kind }, 0);
      return Promise.resolve(this.take());
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        startedAt: Date.now(),
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          this.counters.fallbackTimeouts += 1;
          reconnectAdmissionFallbackTimeoutsTotal.inc({ kind: this.kind });
          reportAdmissionRefusal({ reason: DAEMON_READY_WAIT_TIMEOUT_REASON, source: this.kind, slotsInUse: this.inUseCount, slots: this.slots });
          reconnectAdmissionWaitSeconds.observe({ kind: this.kind }, (Date.now() - waiter.startedAt) / 1000);
          resolve(null);
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  snapshot(): ReconnectAdmissionSnapshot {
    return { slots: this.slots, inUse: this.inUseCount, waiting: this.waiters.length, ...this.counters };
  }

  private take(): SlotLease {
    this.inUseCount += 1;
    this.counters.admitted += 1;
    reconnectAdmissionSlotsInUse.set({ kind: this.kind }, this.inUseCount);
    const takenAt = Date.now();
    let released = false;
    return {
      get released() {
        return released;
      },
      release: (reason) => {
        if (released) return;
        released = true;
        reconnectAdmissionOccupancySeconds.observe({ kind: this.kind, release: reason }, (Date.now() - takenAt) / 1000);
        this.giveBack();
      },
    };
  }

  private giveBack(): void {
    const next = this.waiters.shift();
    if (next) {
      // The slot passes straight to the oldest waiter: inUse stays the same.
      clearTimeout(next.timer);
      this.inUseCount -= 1;
      reconnectAdmissionWaitSeconds.observe({ kind: this.kind }, (Date.now() - next.startedAt) / 1000);
      next.resolve(this.take());
      return;
    }
    this.inUseCount -= 1;
    reconnectAdmissionSlotsInUse.set({ kind: this.kind }, this.inUseCount);
  }
}

/** The lease, given back with release `ceiling` if still held after `ms`. Ungated: as is. */
export function withCeiling(lease: SlotLease, ms: number): SlotLease {
  if (lease === UNGATED_LEASE) return lease;
  const timer = setTimeout(() => lease.release("ceiling"), ms);
  timer.unref?.();
  return {
    get released() {
      return lease.released;
    },
    release: (reason) => {
      clearTimeout(timer);
      lease.release(reason);
    },
  };
}

/** What a disabled gate hands out: holds nothing. */
export const UNGATED_LEASE: SlotLease = { released: false, release: () => {} };

/**
 * A web session's slot, from its admitted handshake to the end of its
 * recovery. Two phases:
 *   1. Not yet authenticated (from the Engine.IO handshake until the Socket.IO
 *      auth middleware has verified the access token's signature): given back
 *      at the auth cap (WEB_AUTH_CAP_MS), or at once when the auth middleware
 *      refuses the socket. `onAuthPhaseEnd` runs when this phase ends, however
 *      it ends (the per-IP pending handshake is over).
 *   2. Authenticated: whichever comes first of
 *      - its `sync:resume` settled (answered, failed, or returned early) + tail,
 *      - the no-resume cap, while no `sync:resume` has started (a first
 *        connect sends none),
 *      - the auth middleware's later checks (live token, membership, SSO)
 *        refused it,
 *      - the ceiling, while a `sync:resume` is still running (leak guard).
 * In both phases a closed transport gives it back. Every path ends in
 * `release`, which is idempotent.
 *
 * "Authenticated" is the signature check (verifyToken: synchronous, no I/O,
 * which a client without a token we signed cannot pass), not the end of the
 * middleware: its DB checks hit PG under the same load this gate bounds, so
 * they keep the slot instead of letting another handshake in at the auth cap.
 */
export class WebRecoveryLease {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private authenticated = false;
  private resumeStarted = false;
  private authPhaseEnded = false;
  private releasedFor: SlotReleaseReason | null = null;

  constructor(
    private readonly lease: SlotLease,
    private readonly options: {
      tailMs: number;
      authCapMs?: number;
      capMs?: number;
      ceilingMs?: number;
      onAuthPhaseEnd?: () => void;
    },
  ) {
    this.arm(options.authCapMs ?? WEB_AUTH_CAP_MS, "auth_cap");
  }

  get released(): boolean {
    return this.lease.released;
  }

  /** The auth middleware verified the access token's signature: the auth cap no longer applies, the no-resume cap does. */
  onAuthenticated(): void {
    if (this.authenticated) return;
    if (this.lease.released) {
      // A CONNECT after the auth cap, or a second one after a refusal: this
      // session recovers without a slot (counted; expected near 0).
      this.authenticated = true;
      if (this.releasedFor === "auth_cap" || this.releasedFor === "auth_refused") {
        reconnectAdmissionLateAuthTotal.inc({ kind: "web", after: this.releasedFor });
      }
      return;
    }
    this.authenticated = true;
    this.endAuthPhase();
    this.arm(this.options.capMs ?? WEB_NO_RESUME_CAP_MS, "cap");
  }

  /** The auth middleware refused the socket (at any of its checks): the slot goes back now. */
  onAuthRefused(): void {
    this.release("auth_refused");
  }

  /** `sync:resume` began: the cap no longer applies, the ceiling does. Only the first resume counts. */
  onResumeStarted(): void {
    if (this.lease.released || this.resumeStarted) return;
    this.resumeStarted = true;
    this.arm(this.options.ceilingMs ?? WEB_RESUME_CEILING_MS, "ceiling");
  }

  /** `sync:resume` settled (every path): the slot goes back after the tail. */
  onResumeSettled(): void {
    if (this.lease.released) return;
    this.arm(this.options.tailMs, "recovered");
  }

  /** The session's transport closed. */
  onClosed(): void {
    this.release("disconnect");
  }

  private release(reason: SlotReleaseReason): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.lease.released && this.releasedFor === null) this.releasedFor = reason;
    this.lease.release(reason);
    this.endAuthPhase();
  }

  private endAuthPhase(): void {
    if (this.authPhaseEnded) return;
    this.authPhaseEnded = true;
    this.options.onAuthPhaseEnd?.();
  }

  private arm(ms: number, reason: SlotReleaseReason): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.release(reason), ms);
    this.timer.unref?.();
  }
}

export interface ReconnectAdmissionConfig {
  webSlots: number;
  daemonSlots: number;
  webTailMs: number;
  /** Tests only; production uses DAEMON_READY_SLOT_WAIT_MS. */
  daemonReadyWaitMs?: number;
  /** Tests only; production uses WEB_AUTH_CAP_MS. */
  webAuthCapMs?: number;
  /** Slots one client IP may hold for handshakes not yet authenticated (default DEFAULT_WEB_PENDING_PER_IP). */
  webPendingPerIp?: number;
}

/** Parse the env knobs. Anything unparsable or negative is 0 (off); the tail is clamped to MAX_WEB_TAIL_MS. */
export function readReconnectAdmissionConfig(env: Record<string, string | undefined>): ReconnectAdmissionConfig {
  const count = (raw: string | undefined): number => {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const rawTail = env.SLOCK_RECONNECT_ADMISSION_WEB_TAIL_MS;
  const tail = rawTail === undefined || rawTail === "" ? DEFAULT_WEB_TAIL_MS : Number(rawTail);
  return {
    webSlots: count(env.SLOCK_RECONNECT_ADMISSION_WEB_SLOTS),
    daemonSlots: count(env.SLOCK_RECONNECT_ADMISSION_DAEMON_SLOTS),
    webTailMs: Number.isFinite(tail) && tail >= 0 ? Math.min(Math.floor(tail), MAX_WEB_TAIL_MS) : DEFAULT_WEB_TAIL_MS,
    webPendingPerIp: count(env.SLOCK_RECONNECT_ADMISSION_WEB_PENDING_PER_IP) || DEFAULT_WEB_PENDING_PER_IP,
  };
}

export type AdmissionRefusal = {
  reason: typeof RECONNECT_ADMISSION_REFUSAL_REASON | typeof DAEMON_READY_WAIT_TIMEOUT_REASON;
  source: ReconnectAdmissionKind;
  /** `server_busy` only. */
  cause?: AdmissionRefusalCause;
  slotsInUse: number;
  slots: number;
};

let refusalSink: ((refusal: AdmissionRefusal) => void) | null = null;

/**
 * Where refusals are reported (server.ts wires the tracer): one
 * `slock.server.admission_refused` event each, as `slock.server.drain_refused`
 * for the drain's 503s, so they are counted apart from real 5xx (AndyLok,
 * #raft-botiverse-deployment:#304). The Socket.IO refusal happens below the
 * layer that creates request spans, so the event is its only trace record.
 */
export function setAdmissionRefusalSink(sink: ((refusal: AdmissionRefusal) => void) | null): void {
  refusalSink = sink;
}

/** Telemetry only: never throws. */
function reportAdmissionRefusal(refusal: AdmissionRefusal): void {
  try {
    refusalSink?.(refusal);
  } catch {
    // Telemetry must not change the refusal.
  }
}

/** This process's gates. Replaced once at startup (server.ts) and in tests. */
let webGate = new ReconnectAdmissionGate("web", 0);
let daemonGate = new ReconnectAdmissionGate("computer", 0);
let webTailMs = DEFAULT_WEB_TAIL_MS;
let daemonReadyWaitMs = DAEMON_READY_SLOT_WAIT_MS;
let webAuthCapMs = WEB_AUTH_CAP_MS;
/** Client IPs (clientIpForRateLimit) holding web slots for handshakes not yet authenticated, and how many each. */
let webPendingIps = new Map<string, number>();
let webPendingPerIp = DEFAULT_WEB_PENDING_PER_IP;

export function configureReconnectAdmission(config: ReconnectAdmissionConfig): void {
  webGate = new ReconnectAdmissionGate("web", config.webSlots);
  daemonGate = new ReconnectAdmissionGate("computer", config.daemonSlots);
  webTailMs = config.webTailMs;
  daemonReadyWaitMs = config.daemonReadyWaitMs ?? DAEMON_READY_SLOT_WAIT_MS;
  webAuthCapMs = config.webAuthCapMs ?? WEB_AUTH_CAP_MS;
  webPendingPerIp = config.webPendingPerIp ?? DEFAULT_WEB_PENDING_PER_IP;
  webPendingIps = new Map();
}

/**
 * Admit a new web handshake: its slot, or null (one `server_busy` refusal
 * counted) when every slot is taken (`slots_full`) or this client IP already
 * holds `webPendingPerIp` slots for handshakes not yet authenticated
 * (`ip_pending`).
 * `clientIp`: the visitor's address as the IP rate limiters key it, or null
 * when unknown (a shared edge address), which skips the per-IP limit. Gate
 * off: a lease that holds nothing and limits nothing.
 */
export function admitWebHandshake(clientIp: string | null): WebRecoveryLease | null {
  const gate = webGate;
  const pendingIps = webPendingIps;
  if (gate.enabled && !gate.full && clientIp !== null && (pendingIps.get(clientIp) ?? 0) >= webPendingPerIp) {
    gate.recordRefusal("ip_pending");
    return null;
  }
  const lease = gate.tryAcquire();
  if (!lease) return null;
  if (!gate.enabled || clientIp === null) return new WebRecoveryLease(lease, { tailMs: webTailMs, authCapMs: webAuthCapMs });
  pendingIps.set(clientIp, (pendingIps.get(clientIp) ?? 0) + 1);
  return new WebRecoveryLease(lease, {
    tailMs: webTailMs,
    authCapMs: webAuthCapMs,
    onAuthPhaseEnd: () => {
      const left = (pendingIps.get(clientIp) ?? 1) - 1;
      if (left > 0) pendingIps.set(clientIp, left);
      else pendingIps.delete(clientIp);
    },
  });
}

/** How many client IPs hold a web slot for a handshake not yet authenticated (tests, diagnostics). */
export function webPendingHandshakeIpCount(): number {
  return webPendingIps.size;
}

export function daemonReadySlotWaitMs(): number {
  return daemonReadyWaitMs;
}

export function webAdmissionGate(): ReconnectAdmissionGate {
  return webGate;
}

export function daemonAdmissionGate(): ReconnectAdmissionGate {
  return daemonGate;
}

export function webRecoveryTailMs(): number {
  return webTailMs;
}

export function __resetReconnectAdmissionForTests(): void {
  refusalSink = null;
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 0, webTailMs: DEFAULT_WEB_TAIL_MS });
}
