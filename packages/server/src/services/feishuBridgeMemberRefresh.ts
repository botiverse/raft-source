/**
 * Outbound @ candidates (design "飞书 bridge MVP" 6.2; F5b; F3-F4 requirements
 * "From F4b"): when a channel's member list is read (the composer's @
 * candidates), its Feishu pair's member sync is asked to run. It shares the
 * sync's 30-minute window and its 14 GET/h budget, so a busy channel costs
 * no more Feishu requests than the maintenance pass does. Fire and forget,
 * outside any transaction: the read never waits for it and never fails
 * because of it. A candidate refresh only raises the chance a member is
 * fresh; whether an @ becomes real is decided when the message is sent.
 */
export type FeishuMemberRefresher = (channelId: string) => Promise<void>;

/** Each channel is looked at no more often than this per process, found paired or not (Tenny #73). */
export const FEISHU_MEMBER_REFRESH_INTERVAL_MS = 5 * 60_000;
/** Background refreshes in flight at most; more are dropped (the next read after the interval asks again). */
const MAX_IN_FLIGHT = 4;
const MAX_REMEMBERED = 10_000;

let refresher: FeishuMemberRefresher | null = null;
const lastAsked = new Map<string, number>();
let inFlight = 0;

/** The inbound runtime installs its refresher while it runs; the release removes only this one. */
export function installFeishuMemberRefresher(next: FeishuMemberRefresher): () => void {
  refresher = next;
  return () => {
    if (refresher === next) refresher = null;
  };
}

/**
 * Ask for `channelId`'s Feishu members to be refreshed (no pair, no runtime: nothing happens). Never throws. A
 * process-local throttle runs before any database read: once per channel per interval, and a bounded number in
 * flight, so a hot member list costs at most one pair lookup per channel every five minutes.
 */
export function requestFeishuMemberRefresh(channelId: string, nowMs: number = Date.now()): void {
  const current = refresher;
  if (!current) return;
  const last = lastAsked.get(channelId);
  if (last !== undefined && nowMs - last < FEISHU_MEMBER_REFRESH_INTERVAL_MS) return;
  if (inFlight >= MAX_IN_FLIGHT) return;
  if (lastAsked.size >= MAX_REMEMBERED) {
    for (const [key, at] of lastAsked) if (nowMs - at >= FEISHU_MEMBER_REFRESH_INTERVAL_MS) lastAsked.delete(key);
    if (lastAsked.size >= MAX_REMEMBERED) lastAsked.clear();
  }
  lastAsked.set(channelId, nowMs);
  inFlight += 1;
  void current(channelId).catch(() => undefined).finally(() => { inFlight -= 1; });
}

/** Tests: forget the throttle. */
export function __resetFeishuMemberRefreshForTests(): void {
  lastAsked.clear();
  inFlight = 0;
}
