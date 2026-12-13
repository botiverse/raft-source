/**
 * The badge snapshot a person's own clients receive (badge single source of
 * truth contract §6, #proj-notification:#9): realtime `notification:badge`
 * with the body of `GET /api/me/badge`,
 *
 *   { computedAt, total, byServer: [{ serverId, count, readSeq }] }
 *
 * to the person's own room (`user:<userId>`) only. A connection joins it
 * whatever server is selected, so the event covers all of the person's
 * servers. It is a full snapshot: a server missing from it (left, removed, or
 * moved to push mode `none`) is dropped by a client whose last full snapshot
 * is not newer (contract §3).
 *
 * There is one badge definition (badge.ts loadNotificationBadges):
 * - emitBadgeSnapshot: a badge the caller already computed (the dispatcher's,
 *   for a new activity) goes out as it is, no second read.
 * - requestBadgeSnapshot: a change of the person's own (read, Done, mute,
 *   follow or unfollow, push mode, membership, object activity). Coalesced per person
 *   for BADGE_SNAPSHOT_COALESCE_MS, then computed once and sent. At most
 *   BADGE_SNAPSHOT_CONCURRENCY of these reads run at once per process: one
 *   change can ask for every member of a server (a deleted server, object
 *   Activity), and the rest wait their turn; late is fine, the event is a hint.
 *
 * Counts only: no server, channel or sender names. Agents have no badge.
 * Never throws: the event is a hint; the client's foreground reconcile
 * (`GET /api/me/badge`) catches up.
 */
import type { Server as SocketServer } from "socket.io";
import { NOTIFICATION_BADGE_EVENT, clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import { createConcurrencyLimiter } from "../../lib/mapWithConcurrency";
import { addTraceEvent } from "../../tracing/semanticTrace";
import type { NotificationBadge } from "./badge";
import { badgeSnapshotBody } from "./badgeSnapshot";

/**
 * One snapshot per person per window. It also gives RisingWave a moment to
 * take in the write that asked for it (CDC p99 is well under a second).
 */
export const BADGE_SNAPSHOT_COALESCE_MS = 1_000;
/**
 * Snapshot reads (one RisingWave read each) in flight at once per process,
 * as the dispatcher's own badge reads (badge.ts BADGE_CONCURRENCY). A server
 * of thousands asks for thousands; they queue here instead of all reading
 * one second later at the same moment (Tenny, #proj-notification:#9).
 */
export const BADGE_SNAPSHOT_CONCURRENCY = 8;

/** Why a snapshot was sent (`notification.badge.versioned` cause). */
export type BadgeSnapshotCause =
  | "activity"
  | "read"
  | "done"
  | "mute"
  | "follow"
  | "push_mode"
  | "membership"
  | "object_activity";

type BadgeEmitter = Pick<SocketServer, "to">;

let emitter: BadgeEmitter | null = null;

/** Set by server.ts once Socket.io is up (and by the test app); null stops sending. */
export function setBadgeEventsIO(io: BadgeEmitter | null): void {
  emitter = io;
}

export interface BadgeEventsRuntime {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The one badge definition (badge.ts), loaded lazily: badge.ts reads channelService. */
  load(userId: string): Promise<NotificationBadge | undefined>;
}

let cachedLoadNotificationBadges: typeof import("./badge").loadNotificationBadges | null = null;

const defaultRuntime: BadgeEventsRuntime = {
  setTimer: (fn, ms) => setClockTimeout(fn, ms),
  clearTimer: (handle) => clearClockTimeout(handle as ReturnType<typeof setClockTimeout>),
  load: async (userId) => {
    if (!cachedLoadNotificationBadges) {
      ({ loadNotificationBadges: cachedLoadNotificationBadges } = await import("./badge"));
    }
    return (await cachedLoadNotificationBadges([userId])).get(userId);
  },
};

let runtime: BadgeEventsRuntime = defaultRuntime;

export function __setBadgeEventsRuntimeForTests(overrides: Partial<BadgeEventsRuntime> | null): void {
  runtime = overrides ? { ...defaultRuntime, ...overrides } : defaultRuntime;
}

/**
 * A person's window: open (timer running), then queued for a read slot. It
 * stays in pendingByUser until its read starts, so a change while it waits
 * folds into it instead of asking for a second read.
 */
type Pending = { timer: unknown; queued: boolean; cancelled: boolean; causes: Set<BadgeSnapshotCause>; io: BadgeEmitter | null };
const pendingByUser = new Map<string, Pending>();
const inFlight = new Set<Promise<void>>();
let limitSnapshotRead = createConcurrencyLimiter(BADGE_SNAPSHOT_CONCURRENCY);

/** Send a badge already computed (no second read). An unreadable badge sends nothing. */
export function emitBadgeSnapshot(userId: string, badge: NotificationBadge | undefined, cause: BadgeSnapshotCause, io?: BadgeEmitter | null): void {
  const target = io ?? emitter;
  if (!target || badge === undefined) return;
  try {
    target.to(`user:${userId}`).emit(NOTIFICATION_BADGE_EVENT, badgeSnapshotBody(badge));
    // Count-only (contract §8). The person is the request's own trace user;
    // no user id or hash is written here (no user_id_hash trace kind yet).
    addTraceEvent("notification.badge.versioned", {
      computed_at: badge.computedAt,
      total: badge.total,
      server_count: badge.byServer.size,
      cause,
    });
  } catch (err) {
    console.warn("[NotificationBadge] snapshot emit failed:", err instanceof Error ? err.message : String(err));
  }
}

/** A change of this person's badge: one coalesced snapshot after BADGE_SNAPSHOT_COALESCE_MS. */
export function requestBadgeSnapshot(userId: string | null | undefined, cause: BadgeSnapshotCause, io?: BadgeEmitter | null): void {
  if (!userId) return;
  if (!(io ?? emitter)) return;
  const existing = pendingByUser.get(userId);
  if (existing) {
    existing.causes.add(cause);
    existing.io ??= io ?? null;
    return;
  }
  const pending: Pending = { timer: null, queued: false, cancelled: false, causes: new Set([cause]), io: io ?? null };
  pendingByUser.set(userId, pending);
  pending.timer = runtime.setTimer(() => enqueue(userId, pending), BADGE_SNAPSHOT_COALESCE_MS);
}

/** Every person of these whose badge changed (e.g. object activity for many recipients). */
export function requestBadgeSnapshots(userIds: Iterable<string>, cause: BadgeSnapshotCause, io?: BadgeEmitter | null): void {
  for (const userId of new Set(userIds)) requestBadgeSnapshot(userId, cause, io);
}

/** The window closed: wait for a read slot, then read and send. */
function enqueue(userId: string, pending: Pending): void {
  pending.queued = true;
  track(limitSnapshotRead(async () => {
    if (pendingByUser.get(userId) === pending) pendingByUser.delete(userId);
    if (pending.cancelled) return;
    await flush(userId, pending);
  }));
}

async function flush(userId: string, pending: Pending): Promise<void> {
  try {
    const badge = await runtime.load(userId);
    // The first cause names the snapshot; a coalesced window may hold several.
    emitBadgeSnapshot(userId, badge, [...pending.causes][0]!, pending.io);
  } catch (err) {
    console.warn("[NotificationBadge] snapshot unavailable:", err instanceof Error ? err.message : String(err));
  }
}

function track(work: Promise<void>): void {
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
}

/** Test-only: run every pending snapshot now and wait for it. */
export async function flushPendingBadgeSnapshotsForTests(): Promise<void> {
  for (const [userId, pending] of [...pendingByUser]) {
    if (pending.queued) continue;
    runtime.clearTimer(pending.timer);
    enqueue(userId, pending);
  }
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/** Drop every pending snapshot unsent (an app shutting down). */
export function cancelPendingBadgeSnapshots(): void {
  for (const pending of pendingByUser.values()) {
    runtime.clearTimer(pending.timer);
    pending.cancelled = true;
  }
  pendingByUser.clear();
}

export function __resetBadgeEventsForTests(): void {
  cancelPendingBadgeSnapshots();
  limitSnapshotRead = createConcurrencyLimiter(BADGE_SNAPSHOT_CONCURRENCY);
  runtime = defaultRuntime;
  emitter = null;
}
