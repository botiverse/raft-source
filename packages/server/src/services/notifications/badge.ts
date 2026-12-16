/**
 * The one badge number (design §6, contract §1.4):
 *
 *   badge = Σ over the user's servers whose level is not `none` of the
 *           server's Activity unread (Activity rows + object rows)
 *
 * the same numbers the in-app Activity shows (getActivityUnreadTotalsBatch,
 * objectActivityUnreadBatch). It reads RisingWave, so callers load it before
 * opening a Postgres transaction (the dispatcher does it before the channel
 * writer fence). An unreadable badge is `undefined`: the push goes out
 * without one and the device keeps its current badge.
 *
 * Versioning (badge single-source-of-truth contract §2–§3): every badge
 * carries `computedAt`, the Server process clock (epoch ms) read BEFORE the
 * membership and RisingWave reads, so a computation that read older data can
 * never carry the later stamp; and per server `readSeq`, the person's read
 * revision read in the same RisingWave statement as the Activity total
 * (getActivityUnreadTotalsBatch). Object Activity is read from Postgres and
 * does not lag, so it adds nothing to `readSeq`.
 *
 * The triggering message (badge contract §1.4, "Alert badge"): RisingWave
 * lags Postgres, so when a phone alert's badge is read the alert's own
 * message is usually not in the total yet (production: an alert's badge was
 * low in 71% of iOS / 93% of Android alerts, by exactly 1 in 90% of those).
 * The dispatcher passes that message as the user's `trigger`; the same
 * RisingWave statement that reads the totals says whether its snapshot
 * already counts it (triggerOutcome), and if not, the badge adds it. When
 * that cannot be told (the person has no Activity row there in the snapshot)
 * it reads again a few times within the alert's head start, and failing that
 * the badge is unreadable (`badge_omitted_reason=rw_behind`): the phone keeps
 * its own number rather than getting one that is low.
 */
import { and, inArray, ne } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../../db/index";
import { serverMembers } from "../../db/schema";
import { getRedis, isRedisAvailable } from "../../redis";
import { getActivityUnreadTotalsBatch, type ActivityTriggerSnapshot } from "../channelService";
import { objectActivityUnreadBatch } from "../objectActivity";
import { errorClassOf } from "../../tracing/semanticTrace";
import { traceServerIdHash } from "../../tracing/traceIdentity";

export const NOTIFICATION_BADGE_MAX = 9_999;
const BADGE_CONCURRENCY = 8;
const LAST_BADGE_KEY_PREFIX = "notif-badge:";
const LAST_BADGE_TTL_SECONDS = 3 * 24 * 60 * 60;

/** One user's badge: the total and each notifying server's term (servers at `none` are absent). */
export interface NotificationBadge {
  /** Server process clock (UTC epoch ms) read before the reads this badge was computed from. */
  computedAt: number;
  total: number;
  byServer: ReadonlyMap<string, number>;
  /** Each notifying server's read revision (0: no read mutation yet); same keys as byServer. */
  readSeqByServer: ReadonlyMap<string, number>;
}

/** The term of one server (`serverBadge`): 0 when it is at `none` or unknown. */
export function serverBadgeOf(badge: NotificationBadge | undefined, serverId: string): number | undefined {
  return badge === undefined ? undefined : badge.byServer.get(serverId) ?? 0;
}

/** The read revision of one server (`readSeq`): 0 when it is at `none` or has none. */
export function serverReadSeqOf(badge: NotificationBadge | undefined, serverId: string): number | undefined {
  return badge === undefined ? undefined : badge.readSeqByServer.get(serverId) ?? 0;
}

/**
 * The versioned fields a phone push carries beside `badge` (contract §6):
 * `computedAt` and the triggering server's `serverBadge` and `readSeq`.
 * Empty when the badge is unreadable (the push goes without a badge).
 */
export function pushBadgeFields(badge: NotificationBadge | undefined, serverId: string): PushBadgeFields {
  if (badge === undefined) return {};
  return {
    computedAt: badge.computedAt,
    serverBadge: serverBadgeOf(badge, serverId),
    readSeq: serverReadSeqOf(badge, serverId),
  };
}

export interface PushBadgeFields {
  computedAt?: number;
  serverBadge?: number;
  readSeq?: number;
}

// The full snapshot body lives in badgeSnapshot.ts (no imports), so the
// realtime event can build it without loading the badge's read graph.
export { badgeSnapshotBody, type NotificationBadgeSnapshot } from "./badgeSnapshot";

/**
 * One server's term as a loader reads it: the count, and the read revision
 * read with it; on the trigger's server, what that same read saw of the
 * trigger (absent: the source does not lag, the count already has it).
 */
export type BadgeTerm = {
  count: number;
  readSeq: number;
  trigger?: ActivityTriggerSnapshot;
  /** Telemetry only: the Activity-rows part of `count` (RisingWave). */
  activity?: number;
  /** Telemetry only: the object-rows part of `count` (Postgres; 0 when that read failed). */
  object?: number;
  /** Telemetry only: the object read failed (its error class); `object` is then 0. */
  objectErrorClass?: string;
};

/**
 * The message a phone alert is for, for one receiver: its server, its
 * conversation as Activity keys it (`targetId`) and seq, and what it adds to
 * that receiver's Activity unread once counted (`unread`, 1; the dispatcher
 * passes no trigger when it adds nothing).
 */
export interface BadgeTrigger {
  serverId: string;
  targetId: string;
  seq: number;
  unread: number;
}

/**
 * What a read saw of the trigger:
 * - `counted`: the total already has it (or the source does not lag);
 * - `read`: not in yet, but the person had read past it: it will add nothing;
 * - `added`: not in yet and unread: the badge adds `unread`;
 * - `excluded`: not in yet, but the person's Activity row there is one the
 *   totals never count (mention-only, or taken back out: below a parent they
 *   cannot see, cut off by an online conversion): it will add nothing;
 * - `unknown`: not in yet and the person has no Activity row there in that
 *   snapshot (Done, not subscribed, a row RisingWave has not built yet): what
 *   it will add cannot be told from this read.
 */
export type BadgeTriggerOutcome = "counted" | "read" | "added" | "excluded" | "unknown";

/**
 * Decided from ONE snapshot (the statement that read the total), so a message
 * is never both in the total and added: `targetLatestSeq >= seq` means the
 * total of that very snapshot counts it (every view of one RisingWave
 * statement is read at the same epoch).
 *
 * The one way this errs is low, never high: the check is the conversation's
 * NEWEST seq, so if a later message of the same conversation reached the
 * snapshot before the trigger did (two sends committing out of seq order),
 * the trigger reads as counted while it is not, and the badge is 1 low, as it
 * was before this correction. It can never add a message the total has.
 */
export function triggerOutcome(snapshot: ActivityTriggerSnapshot | undefined, trigger: Pick<BadgeTrigger, "seq">): BadgeTriggerOutcome {
  if (snapshot === undefined) return "counted";
  if (snapshot.targetLatestSeq !== null && snapshot.targetLatestSeq >= trigger.seq) return "counted";
  if (snapshot.rowLastReadSeq !== null) return snapshot.rowLastReadSeq >= trigger.seq ? "read" : "added";
  return snapshot.rowExcluded ? "excluded" : "unknown";
}

/**
 * Per-server Activity unread (rows + object rows) for these servers of one
 * user, with each server's read revision, and with a trigger, what the read
 * saw of it (BadgeTerm.trigger on its server). A bare number is a count with
 * readSeq 0 (test loaders).
 */
export type BadgeLoader = (
  userId: string,
  serverIds: readonly string[],
  trigger?: BadgeTrigger,
  observeBadgeProgress?: (seq: number) => void,
) => Promise<ReadonlyMap<string, number | BadgeTerm>>;

const defaultBadgeLoader: BadgeLoader = async (userId, serverIds, trigger, observeBadgeProgress) => {
  const terms = new Map<string, BadgeTerm>();
  if (serverIds.length === 0) return terms;
  const inputs = serverIds.map((serverId) => ({ serverId }));
  // A failed object read still counts 0 (unchanged); its error class is kept
  // for telemetry only, so a badge low by that term can be told apart.
  let objectErrorClass: string | undefined;
  const [totals, objects] = await Promise.all([
    getActivityUnreadTotalsBatch(inputs, userId, {
      withReadSeq: true,
      ...(observeBadgeProgress ? { observeBadgeProgress } : {}),
      ...(trigger ? { trigger: { serverId: trigger.serverId, targetId: trigger.targetId, seq: trigger.seq } } : {}),
    }),
    objectActivityUnreadBatch(inputs, userId).catch((err: unknown) => {
      objectErrorClass = errorClassOf(err);
      return new Map<string, number>();
    }),
  ]);
  for (const serverId of serverIds) {
    const rawActivity = totals.get(serverId)?.totalUnreadCount ?? 0;
    const rawObject = objects.get(serverId) ?? 0;
    const activity = Number.isFinite(rawActivity) && rawActivity > 0 ? rawActivity : 0;
    const object = Number.isFinite(rawObject) && rawObject > 0 ? rawObject : 0;
    const seen = totals.get(serverId)?.trigger;
    terms.set(serverId, {
      count: activity + object,
      readSeq: totals.get(serverId)?.readSeq ?? 0,
      ...(seen ? { trigger: seen } : {}),
      activity,
      object,
      ...(objectErrorClass !== undefined ? { objectErrorClass } : {}),
    });
  }
  return terms;
};

let badgeLoader: BadgeLoader = defaultBadgeLoader;

export function __setNotificationBadgeLoaderForTests(loader: BadgeLoader | null): void {
  badgeLoader = loader ?? defaultBadgeLoader;
}

function clampBadge(value: number): number {
  return Math.min(NOTIFICATION_BADGE_MAX, Math.max(0, Number.isFinite(value) ? Math.floor(value) : 0));
}

function cleanReadSeq(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Test-only: the clock computedAt is read from (null restores Date.now). */
let badgeClock: () => number = () => Date.now();
export function __setNotificationBadgeClockForTests(clock: (() => number) | null): void {
  badgeClock = clock ?? (() => Date.now());
}

/**
 * Reads again when the trigger's outcome is `unknown`: at most this many more
 * reads, this far apart, so the last one still lands inside the dispatcher's
 * 250 ms alert head start (BADGE_HEAD_START_MS) on a typical ~40 ms read.
 */
export const BADGE_TRIGGER_RECHECKS = 2;
export const BADGE_TRIGGER_RECHECK_MS = 60;
const defaultRecheckSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
let recheckSleep: (ms: number) => Promise<void> = defaultRecheckSleep;
/** Test-only: the wait between rechecks (null restores the timer). */
export function __setNotificationBadgeRecheckSleepForTests(sleep: ((ms: number) => Promise<void>) | null): void {
  recheckSleep = sleep ?? defaultRecheckSleep;
}

/**
 * Why an alert went without a badge (contract §8 `badge_omitted_reason`):
 * `rw_behind` on purpose (the trigger stayed unknown), `load_error` when the
 * read failed, `load_timeout` when it was not ready within the dispatcher's
 * head start (set by the dispatcher, never here).
 */
export type BadgeOmittedReason = "rw_behind" | "load_error" | "load_timeout";

/** How a user's badge read went beyond its number: the trigger and any rechecks (telemetry). */
export interface BadgeLoadDetail {
  trigger?: BadgeTriggerOutcome;
  /** Time spent reading again for an `unknown` trigger (contract §8 `recompute_wait_ms`). */
  recomputeWaitMs?: number;
  /** Set when the badge is undefined on purpose (the trigger stayed unknown). */
  omittedReason?: BadgeOmittedReason;
  /** Telemetry only: what the (last) read was made of; absent when the read failed. */
  breakdown?: BadgeBreakdown;
}

/** How the object-rows term of a read came out (telemetry). */
export type BadgeObjectTermStatus = "ok_nonzero" | "ok_zero" | "failed";

/**
 * Telemetry only, never read by the count: the parts of one badge read, so
 * an alert's badge (dispatcher) and the `/me/badge` reconcile can be compared
 * term by term. Ids and ints only.
 */
export interface BadgeBreakdown {
  servers: ReadonlyArray<{ serverId: string; term: number; readSeq: number; activity?: number; object?: number }>;
  /** Sum of the object terms; absent when the loader does not report them. */
  objectTotal?: number;
  objectStatus?: BadgeObjectTermStatus;
  objectErrorClass?: string;
  /** The trigger's conversation as the read saw it (alert path only). */
  trigger?: { seq: number; targetLatestSeq: number | null; rowLastReadSeq: number | null; readSeq: number };
}

function badgeBreakdownOf(
  serverIds: readonly string[],
  terms: ReadonlyMap<string, number | BadgeTerm>,
  byServer: ReadonlyMap<string, number> | undefined,
  trigger: BadgeTrigger | undefined,
): BadgeBreakdown {
  let objectTotal: number | undefined;
  let objectErrorClass: string | undefined;
  const servers = serverIds.map((serverId) => {
    const raw = terms.get(serverId) ?? 0;
    const term = byServer?.get(serverId) ?? clampBadge(typeof raw === "number" ? raw : raw.count);
    if (typeof raw === "number") return { serverId, term, readSeq: 0 };
    if (raw.object !== undefined) objectTotal = (objectTotal ?? 0) + raw.object;
    objectErrorClass ??= raw.objectErrorClass;
    return {
      serverId,
      term,
      readSeq: cleanReadSeq(raw.readSeq),
      ...(raw.activity !== undefined ? { activity: raw.activity } : {}),
      ...(raw.object !== undefined ? { object: raw.object } : {}),
    };
  });
  const objectStatus: BadgeObjectTermStatus | undefined = objectErrorClass !== undefined
    ? "failed"
    : objectTotal === undefined ? undefined : objectTotal > 0 ? "ok_nonzero" : "ok_zero";
  const triggerRaw = trigger ? terms.get(trigger.serverId) : undefined;
  const seen = triggerRaw !== undefined && typeof triggerRaw !== "number" ? triggerRaw.trigger : undefined;
  return {
    servers,
    ...(objectTotal !== undefined ? { objectTotal } : {}),
    ...(objectStatus !== undefined ? { objectStatus } : {}),
    ...(objectErrorClass !== undefined ? { objectErrorClass } : {}),
    ...(trigger
      ? {
        trigger: {
          seq: trigger.seq,
          targetLatestSeq: seen?.targetLatestSeq ?? null,
          rowLastReadSeq: seen?.rowLastReadSeq ?? null,
          readSeq: triggerRaw !== undefined && typeof triggerRaw !== "number" ? cleanReadSeq(triggerRaw.readSeq) : 0,
        },
      }
      : {}),
  };
}

/** At most this many servers in `badge_by_server` (span attribute, bounded). */
const BADGE_BY_SERVER_TRACE_MAX = 32;

/**
 * Trace attributes of a badge read's breakdown, the same names on the alert
 * path (`badge_path=alert`) and the `/me/badge` reconcile (`badge_path=reconcile`):
 * - `badge_by_server`: per server `<server_id_hash>=<term>(<activity>+<object>)@<readSeq>`,
 *   comma-joined in membership order (hash falls back to the position when no key is set);
 * - `badge_object_total`, `badge_object_status` (ok_nonzero | ok_zero | failed),
 *   `badge_object_error_class` (error name only);
 * - with a trigger: `badge_trigger_seq`, `badge_trigger_latest_seq` (the
 *   conversation's newest seq in that snapshot), `badge_trigger_row_read_seq`
 *   (the person's read seq there) and `badge_trigger_read_seq` (the server's readSeq).
 * Span/log attributes only; never metric labels.
 */
export function badgeBreakdownAttrs(path: "alert" | "reconcile", breakdown: BadgeBreakdown | undefined): Record<string, string | number | boolean> {
  if (!breakdown) return { badge_path: path };
  const shown = breakdown.servers.slice(0, BADGE_BY_SERVER_TRACE_MAX);
  const byServer = shown.map((server, index) => {
    const key = traceServerIdHash(server.serverId) ?? `#${index}`;
    const parts = server.activity !== undefined || server.object !== undefined ? `(${server.activity ?? 0}+${server.object ?? 0})` : "";
    return `${key}=${server.term}${parts}@${server.readSeq}`;
  }).join(",");
  const trigger = breakdown.trigger;
  return {
    badge_path: path,
    badge_server_count: breakdown.servers.length,
    badge_by_server: byServer,
    ...(breakdown.servers.length > shown.length ? { badge_by_server_truncated: true } : {}),
    ...(breakdown.objectTotal !== undefined ? { badge_object_total: breakdown.objectTotal } : {}),
    ...(breakdown.objectStatus !== undefined ? { badge_object_status: breakdown.objectStatus } : {}),
    ...(breakdown.objectErrorClass !== undefined ? { badge_object_error_class: breakdown.objectErrorClass } : {}),
    ...(trigger
      ? {
        badge_trigger_seq: trigger.seq,
        ...(trigger.targetLatestSeq !== null ? { badge_trigger_latest_seq: trigger.targetLatestSeq } : {}),
        ...(trigger.rowLastReadSeq !== null ? { badge_trigger_row_read_seq: trigger.rowLastReadSeq } : {}),
        badge_trigger_read_seq: trigger.readSeq,
      }
      : {}),
  };
}

export interface LoadNotificationBadgesOptions {
  /** Opt in only on the single-user reconcile path. */
  observeBadgeProgress?: (seq: number) => void;
  /** Per user, the message their phone alert is for (dispatcher); others get the plain badge. */
  triggers?: ReadonlyMap<string, BadgeTrigger>;
}

/** Badge of each user (undefined = unreadable). One membership query for all of them. */
export async function loadNotificationBadges(
  userIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
  /** Called as each user's badge is ready (the dispatcher attaches badges as they come). */
  onEach?: (userId: string, badge: NotificationBadge | undefined, detail: BadgeLoadDetail) => void,
  options: LoadNotificationBadgesOptions = {},
): Promise<Map<string, NotificationBadge | undefined>> {
  const result = new Map<string, NotificationBadge | undefined>();
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return result;
  // Read before the membership and RisingWave reads (contract §3): the stamp
  // is never later than the data it versions, so a badge computed from older
  // rows can never carry the newer stamp. Shared by the batch: an earlier
  // stamp is only more conservative.
  const computedAt = badgeClock();
  const memberships = await executor
    .select({ userId: serverMembers.userId, serverId: serverMembers.serverId })
    .from(serverMembers)
    .where(and(inArray(serverMembers.userId, unique), ne(serverMembers.serverPushMode, "none")));
  const serversByUser = new Map<string, string[]>();
  for (const row of memberships) {
    const list = serversByUser.get(row.userId);
    if (list) list.push(row.serverId);
    else serversByUser.set(row.userId, [row.serverId]);
  }
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      const userId = unique[next++]!;
      const serverIds = serversByUser.get(userId) ?? [];
      // A trigger on a server at `none` (or one the person left) adds nothing:
      // that server is not in the badge at all.
      const requested = options.triggers?.get(userId);
      const trigger = requested && requested.unread > 0 && serverIds.includes(requested.serverId) ? requested : undefined;
      const detail: BadgeLoadDetail = {};
      try {
        let terms = await badgeLoader(userId, serverIds, trigger, options.observeBadgeProgress);
        let outcome = trigger ? triggerOutcomeOf(terms, trigger) : undefined;
        if (outcome === "unknown") {
          // Read again (one whole statement each time, so the outcome and the
          // total stay one snapshot) while RisingWave catches up.
          const started = Date.now();
          for (let attempt = 0; attempt < BADGE_TRIGGER_RECHECKS && outcome === "unknown"; attempt++) {
            await recheckSleep(BADGE_TRIGGER_RECHECK_MS);
            terms = await badgeLoader(userId, serverIds, trigger);
            outcome = triggerOutcomeOf(terms, trigger!);
          }
          detail.recomputeWaitMs = Math.max(0, Date.now() - started);
        }
        if (outcome !== undefined) detail.trigger = outcome;
        if (outcome === "unknown") {
          // Still not in, and what it will add cannot be told: no number
          // rather than a low one (the phone keeps its own badge).
          detail.omittedReason = "rw_behind";
          detail.breakdown = badgeBreakdownOf(serverIds, terms, undefined, trigger);
          result.set(userId, undefined);
        } else {
          const byServer = new Map<string, number>();
          const readSeqByServer = new Map<string, number>();
          let total = 0;
          for (const serverId of serverIds) {
            const raw = terms.get(serverId) ?? 0;
            // The trigger's message, not in this snapshot's total yet, is
            // added to its server's term. computedAt (read before every read)
            // still versions this number (contract §3): the message was
            // committed to Postgres before the dispatcher claimed its outbox
            // row, so before computedAt was read; the added 1 is data older
            // than the stamp, not newer. readSeq is unchanged: the person's
            // read revision is what the snapshot read, and `read` (read past
            // it) adds nothing.
            const added = outcome === "added" && serverId === trigger!.serverId ? trigger!.unread : 0;
            const term = clampBadge((typeof raw === "number" ? raw : raw.count) + added);
            byServer.set(serverId, term);
            readSeqByServer.set(serverId, typeof raw === "number" ? 0 : cleanReadSeq(raw.readSeq));
            total += term;
          }
          detail.breakdown = badgeBreakdownOf(serverIds, terms, byServer, trigger);
          result.set(userId, { computedAt, total: clampBadge(total), byServer, readSeqByServer });
        }
      } catch (err) {
        console.warn(`[NotificationBadge] badge unavailable, sending without badge: ${err instanceof Error ? err.message : String(err)}`);
        result.set(userId, undefined);
        detail.omittedReason = "load_error";
      }
      onEach?.(userId, result.get(userId), detail);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BADGE_CONCURRENCY, unique.length) }, worker));
  return result;
}

function triggerOutcomeOf(terms: ReadonlyMap<string, number | BadgeTerm>, trigger: BadgeTrigger): BadgeTriggerOutcome {
  const raw = terms.get(trigger.serverId);
  return triggerOutcome(raw === undefined || typeof raw === "number" ? undefined : raw.trigger, trigger);
}

/** The badge an alert carries: never 0 (the alert itself is unread activity). */
export function alertBadge(badge: number | undefined): number | undefined {
  return badge === undefined ? undefined : Math.max(1, badge);
}

// The last badge a user's phones were sent, so a `sync` goes out only when it changed.
const localLastBadge = new Map<string, number>();
const STALE_REF_KEY_PREFIX = "notif-badge-ref:";
const localStaleRef = new Map<string, string>();

export async function loadLastSentBadges(userIds: readonly string[]): Promise<Map<string, number>> {
  const unique = [...new Set(userIds)];
  const result = new Map<string, number>();
  if (unique.length === 0) return result;
  if (!isRedisAvailable()) {
    for (const userId of unique) {
      const value = localLastBadge.get(userId);
      if (value !== undefined) result.set(userId, value);
    }
    return result;
  }
  try {
    const values = await getRedis().mget(unique.map((userId) => `${LAST_BADGE_KEY_PREFIX}${userId}`));
    values.forEach((value, index) => {
      const parsed = value === null ? NaN : Number(value);
      if (Number.isFinite(parsed)) result.set(unique[index]!, parsed);
    });
  } catch {
    // Unknown: every sync goes out.
  }
  return result;
}

export async function rememberSentBadge(userId: string, badge: number | undefined): Promise<void> {
  if (badge === undefined) return;
  if (!isRedisAvailable()) {
    localLastBadge.set(userId, badge);
    localStaleRef.delete(userId);
    return;
  }
  try {
    // The push reset the phone's badge: the telemetry stale reference restarts from it.
    await getRedis().multi()
      .set(`${LAST_BADGE_KEY_PREFIX}${userId}`, String(badge), "EX", LAST_BADGE_TTL_SECONDS)
      .del(`${STALE_REF_KEY_PREFIX}${userId}`)
      .exec();
  } catch {
    // Best effort: the next sync is simply sent again.
  }
}

// Telemetry only (contract §7.2), never read by the send path: the badge the
// stale check compares a read against, tied to the last sent badge it was
// derived from. A stale episode is counted once (the reference drops to the
// counted value), and a retract push that carried a badge moves it to that
// badge, without touching `notif-badge:` (which decides whether syncs go out).
// Every push that records a badge (rememberSentBadge) clears it, so a new push
// with the same number restarts from the last sent badge.

/** The stale check's reference badge: the last sent badge unless a later read or retract lowered it. */
export async function loadBadgeStaleRef(userId: string, lastSent: number): Promise<number> {
  let raw: string | null | undefined;
  if (!isRedisAvailable()) raw = localStaleRef.get(userId);
  else {
    try {
      raw = await getRedis().get(`${STALE_REF_KEY_PREFIX}${userId}`);
    } catch {
      raw = null;
    }
  }
  const [forSent, ref] = (raw ?? "").split(":").map(Number);
  return forSent === lastSent && Number.isFinite(ref) && ref! < lastSent ? ref! : lastSent;
}

export async function rememberBadgeStaleRef(userId: string, lastSent: number, ref: number): Promise<void> {
  const value = `${lastSent}:${ref}`;
  if (!isRedisAvailable()) {
    localStaleRef.set(userId, value);
    return;
  }
  try {
    await getRedis().set(`${STALE_REF_KEY_PREFIX}${userId}`, value, "EX", LAST_BADGE_TTL_SECONDS);
  } catch {
    // Best effort: the episode may be counted again.
  }
}

export function __resetNotificationBadgesForTests(): void {
  localLastBadge.clear();
  localStaleRef.clear();
  badgeLoader = defaultBadgeLoader;
  badgeClock = () => Date.now();
  recheckSleep = defaultRecheckSleep;
}

export type PhonePushKind = "alert" | "sync" | "retract";

/**
 * Badge telemetry on a phone push's transport trace events (contract §7):
 * the number sent, whether it was unreadable, whether alertBadge raised a
 * computed 0 to 1, and the last value the user's phones were sent. Ints and
 * flags only; an unknown number is absent, not 0. With the computed badge:
 * `badge_version` (its computedAt) and `badge_total` (its total before the
 * alert floor), badge contract §8. With the load's detail: `recompute_wait_ms`
 * when the trigger needed rechecks, and `badge_omitted_reason` when the alert
 * went without a badge (`rw_behind`, `load_error`, `load_timeout`). On an
 * alert with the load's breakdown, badgeBreakdownAttrs (`badge_path=alert`).
 */
export function badgeTraceAttrs(
  kind: PhonePushKind,
  computed: number | undefined,
  sent: number | undefined,
  prevSent: number | undefined,
  version?: Pick<NotificationBadge, "computedAt" | "total">,
  detail?: Pick<BadgeLoadDetail, "recomputeWaitMs" | "omittedReason" | "breakdown">,
): Record<string, string | number | boolean> {
  return {
    push_kind: kind,
    ...(sent !== undefined ? { badge: sent } : {}),
    badge_unavailable: sent === undefined,
    badge_floor_applied: computed !== undefined && sent !== undefined && sent > computed,
    ...(prevSent !== undefined ? { badge_prev_sent: prevSent } : {}),
    ...(version ? { badge_version: version.computedAt, badge_total: version.total } : {}),
    ...(detail?.recomputeWaitMs !== undefined ? { recompute_wait_ms: Math.round(detail.recomputeWaitMs) } : {}),
    ...(detail?.omittedReason !== undefined && sent === undefined ? { badge_omitted_reason: detail.omittedReason } : {}),
    ...(kind === "alert" && detail?.breakdown ? badgeBreakdownAttrs("alert", detail.breakdown) : {}),
  };
}
