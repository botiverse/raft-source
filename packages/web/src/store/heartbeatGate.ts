/**
 * The visible scopes' gap sync (socketBridge): a heartbeat seq above the
 * scope's tail (or above `lastSeq` when per-scope seqs are unavailable), a
 * reconnect's rooms:joined and a sync:resume that needs a re-read all read
 * the visible scopes again through this.
 *
 * Not while the page is hidden: each scope's GET /messages/sync is owed
 * instead (messageStore syncGap -> hiddenOwedReads.ts), once per scope from
 * the lowest seq asked, and read once when the page shows. A hidden beat
 * owes from what the scope holds, decided at the beat: lastSeq is the max
 * seq of any channel, so a later message elsewhere does not prove the scope's
 * gap was filled.
 *
 * Per-visible-scope heartbeat seqs (#proj-frontend:#138): when `heartbeat`
 * carries `scopeSeqs[channelId]`, that scope only syncs when its own seq is
 * above its local tail (or it owes a gap fill / rooms join is degraded). When
 * `scopeSeqs` or a scope's key is absent (older server, cold replica, Redis
 * error), that scope falls back to the server-wide `seq > lastSeq` rule so no
 * message is ever missed.
 */

import type { MessageSyncTrigger } from "@botiverse/raft-shared";
import { getDesktopBridge } from "../utils/desktopBridge";
import { traceLiveSession } from "./hiddenOwedReads";
import { getGapFillSinceSeq } from "./liveGapFill";
import { selectChannelWindowMeta, useMessageStore } from "./messageStore";
import { threadConversationsOnScreen } from "./visibleConversations";

type ScopeTarget = { channelId: string; sinceSeq: number };

/** Read the visible scopes one at a time; a call during a read reruns once after it. */
export function createVisibleScopeSync(
  getTargets: (onlyChannelIds?: ReadonlySet<string>) => ScopeTarget[],
  syncScope: (channelId: string, sinceSeq: number, trigger?: MessageSyncTrigger) => Promise<void>,
) {
  let inFlight = false;
  let rerun = false;
  let pendingTrigger: MessageSyncTrigger | undefined;
  let pendingScopeFilter: Set<string> | null | undefined;
  const sync = async (
    trigger?: MessageSyncTrigger,
    onlyChannelIds?: ReadonlySet<string>,
  ): Promise<void> => {
    if (inFlight) {
      rerun = true;
      pendingTrigger = trigger ?? pendingTrigger;
      if (pendingScopeFilter !== null) {
        if (!onlyChannelIds) {
          pendingScopeFilter = null;
        } else {
          pendingScopeFilter ??= new Set();
          for (const id of onlyChannelIds) pendingScopeFilter.add(id);
        }
      }
      return;
    }
    const targets = getTargets(onlyChannelIds);
    if (targets.length === 0) return;
    inFlight = true;
    try {
      for (const { channelId, sinceSeq } of targets) await syncScope(channelId, sinceSeq, trigger);
    } finally {
      inFlight = false;
    }
    if (rerun) {
      const nextTrigger = pendingTrigger;
      const nextFilter = pendingScopeFilter ?? undefined;
      rerun = false;
      pendingTrigger = undefined;
      pendingScopeFilter = undefined;
      await sync(nextTrigger, nextFilter);
    }
  };
  return sync;
}

/**
 * Periodic server-wide fallback interval for per-scope heartbeat checks (#proj-frontend:#138).
 *
 * Because server per-channel max-seq Redis writes are best-effort (fire-and-forget)
 * and share the Redis failure domain with live broadcasts, each visible scope falls
 * back to the server-wide `serverSeq > lastSeq` rule at most once every 5 minutes
 * so a quiet conversation self-heals within 5 minutes even if both the broadcast and
 * the per-channel seq write were lost (or a future write path forgot `channelId`).
 */
export const HEARTBEAT_SCOPE_FALLBACK_INTERVAL_MS = 5 * 60_000;

export interface HeartbeatScopeFallbackOptions {
  /** Per-channel timestamp of the last sync or fallback check (mutated in place). */
  lastFallbackAt: Map<string, number>;
  nowMs?: number;
  intervalMs?: number;
}

/**
 * Determine which visible scopes need a `/messages/sync` read on a heartbeat.
 *
 * Each scope is checked independently:
 * 1. `roomsJoinDegraded` or `owesGapFill(channelId)` -> always sync.
 * 2. `scopeSeqs[channelId]` present & valid -> sync if `scopeSeq > localTail`,
 *    or once every `HEARTBEAT_SCOPE_FALLBACK_INTERVAL_MS` (5 min) if `serverSeq > lastSeq`.
 * 3. Missing `scopeSeqs` or missing key -> fail safe to server-wide `serverSeq > lastSeq`.
 */
export function heartbeatScopesNeedingSync(
  serverSeq: number,
  lastSeq: number,
  visibleScopes: readonly string[],
  scopeSeqs: Record<string, number> | undefined,
  owesGapFill: (channelId: string) => boolean,
  tailSeqOf: (channelId: string) => number = (channelId) =>
    Math.max(...(useMessageStore.getState().channelMessages[channelId] ?? []).map((m) => m.seq || 0), 0),
  fallback?: HeartbeatScopeFallbackOptions,
): Set<string> {
  const needed = new Set<string>();
  const lastFallbackAt = fallback?.lastFallbackAt;
  const nowMs = fallback?.nowMs ?? Date.now();
  const intervalMs = fallback?.intervalMs ?? HEARTBEAT_SCOPE_FALLBACK_INTERVAL_MS;
  if (lastFallbackAt) {
    const visibleSet = new Set(visibleScopes);
    for (const id of lastFallbackAt.keys()) {
      if (!visibleSet.has(id)) lastFallbackAt.delete(id);
    }
  }
  for (const channelId of visibleScopes) {
    if (roomsJoinDegraded || owesGapFill(channelId)) {
      needed.add(channelId);
      lastFallbackAt?.set(channelId, nowMs);
      continue;
    }
    const scopeSeq = scopeSeqs && Object.hasOwn(scopeSeqs, channelId) ? scopeSeqs[channelId] : undefined;
    if (typeof scopeSeq === "number" && Number.isFinite(scopeSeq) && scopeSeq >= 0) {
      if (scopeSeq > tailSeqOf(channelId)) {
        needed.add(channelId);
        lastFallbackAt?.set(channelId, nowMs);
        continue;
      }
      if (lastFallbackAt) {
        const lastAt = lastFallbackAt.get(channelId);
        if (lastAt === undefined) {
          lastFallbackAt.set(channelId, nowMs);
        } else if (nowMs - lastAt >= intervalMs && serverSeq > lastSeq) {
          needed.add(channelId);
          lastFallbackAt.set(channelId, nowMs);
        }
      }
      continue;
    }
    if (serverSeq > lastSeq) {
      needed.add(channelId);
      lastFallbackAt?.set(channelId, nowMs);
    } else if (lastFallbackAt && !lastFallbackAt.has(channelId)) {
      lastFallbackAt.set(channelId, nowMs);
    }
  }
  return needed;
}

/**
 * A visible scope still showing live rows whose hole is unconfirmed
 * (messageStore channelOwesGapFill): the heartbeat re-reads it whatever its
 * seq says. lastSeq already counts those rows, so `seq > lastSeq` alone would
 * never ask again after a fill that failed or answered before they landed.
 */
export function heartbeatNeedsScopeSync(
  serverSeq: number,
  lastSeq: number,
  visibleScopeIds: string[],
  owesGapFill: (channelId: string) => boolean,
): boolean {
  if (serverSeq > lastSeq || roomsJoinDegraded) return true;
  return visibleScopeIds.some(owesGapFill);
}

let roomsJoinDegraded = false;

/**
 * The server could not join this socket's channel rooms (`rooms:join_failed`)
 * and retries on its own until `rooms:joined`: until then no channel
 * message:new arrives, so every heartbeat re-reads the visible scopes.
 */
export function noteRoomsJoinDegraded(degraded: boolean): void {
  if (degraded === roomsJoinDegraded) return;
  roomsJoinDegraded = degraded;
  traceLiveSession(degraded ? "hold" : "recover", "rooms_join", degraded ? "degraded" : "joined");
}

/** Recovery re-reads of the visible scopes (focus, visibility, online) at most once per this. */
export const RECOVERY_SCOPE_SYNC_MIN_INTERVAL_MS = 5_000;

/**
 * The visible scopes re-read on a page coming back (focus, visibilitychange
 * to visible, online, a desktop resume / unlock): leading-edge, at most once
 * per `minIntervalMs`, so a burst of these events reads once. `noteRead` counts a
 * read the recovery already did another way (the reads a hidden page owed).
 */
export function createRecoveryScopeSync(
  sync: (trigger?: MessageSyncTrigger) => Promise<void>,
  minIntervalMs = RECOVERY_SCOPE_SYNC_MIN_INTERVAL_MS,
  now: () => number = Date.now,
) {
  let lastReadAt = -Infinity;
  return {
    request(trigger: MessageSyncTrigger = "recovery"): void {
      const at = now();
      if (at - lastReadAt < minIntervalMs) return;
      lastReadAt = at;
      void sync(trigger);
    },
    noteRead(): void {
      lastReadAt = now();
    },
  };
}

/** The conversations on screen: the open thread panel's (and a task modal's) first, then the channel. */
export function visibleScopeIds(currentChannelId: string | null): string[] {
  const ids = [...threadConversationsOnScreen()];
  if (currentChannelId && !ids.includes(currentChannelId)) ids.push(currentChannelId);
  return ids;
}

/**
 * Re-read the visible scopes (GET /messages/sync each, messageStore syncGap)
 * from what each holds, or lower where a live row shown across a seq jump
 * still has its hole unconfirmed (liveGapFill.ts).
 */
export function createConversationScopeSync(getCurrentChannelId: () => string | null) {
  return createVisibleScopeSync((onlyChannelIds) => {
    const state = useMessageStore.getState();
    const { channelMessages } = state;
    const targets: ScopeTarget[] = [];
    for (const channelId of visibleScopeIds(getCurrentChannelId())) {
      if (onlyChannelIds && !onlyChannelIds.has(channelId)) continue;
      // A jumped-to history window (newer pages not loaded): reading from its
      // tail would page it up to the latest message.
      const hasNewer = state.currentChannelId === channelId ? state.hasNewer : selectChannelWindowMeta(state, channelId).hasNewer;
      if (hasNewer) continue;
      const tail = Math.max(...(channelMessages[channelId] ?? []).map((message) => message.seq || 0), 0);
      const owed = getGapFillSinceSeq(channelId);
      const sinceSeq = owed === null ? tail : Math.min(owed, tail);
      if (sinceSeq > 0) targets.push({ channelId, sinceSeq });
    }
    return targets;
  }, (channelId, sinceSeq, trigger) => useMessageStore.getState().syncGap(channelId, { sinceSeq, trigger }));
}

/** A wake usually brings resume and unlock together: one recovery for both. */
export const SYSTEM_RESUME_COALESCE_MS = 1_000;

/**
 * Raft Desktop resume / unlock-screen (raftDesktop.onSystemResume): run
 * `recover` once per burst (after `coalesceMs`), and if the machine is still
 * offline then, once it is back online instead of dropping it. A closed
 * window only hides, so no focus or visibilitychange may follow a wake.
 * Returns the uninstall; a no-op outside Raft Desktop.
 */
export function installSystemResumeRecovery(
  recover: () => void,
  isOnline: () => boolean = () => navigator.onLine,
  coalesceMs = SYSTEM_RESUME_COALESCE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waitingForOnline = false;
  const onOnline = () => {
    waitingForOnline = false;
    recover();
  };
  const run = () => {
    timer = null;
    if (isOnline()) {
      recover();
    } else if (!waitingForOnline) {
      waitingForOnline = true;
      window.addEventListener("online", onOnline, { once: true });
    }
  };
  const unsubscribe = getDesktopBridge()?.onSystemResume?.(() => {
    if (timer === null) timer = setTimeout(run, coalesceMs);
  });
  return () => {
    unsubscribe?.();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (waitingForOnline) window.removeEventListener("online", onOnline);
    waitingForOnline = false;
  };
}
