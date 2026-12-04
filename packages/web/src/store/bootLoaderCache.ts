/**
 * Coalesces concurrent async loaders by key: a second call while a first is
 * still in flight awaits the same promise instead of issuing a duplicate
 * request. Keyed per logical resource (and cleared on completion), so a later
 * genuine refresh still fetches.
 */
const inFlightLoaders = new Map<string, Promise<void>>();

export function coalesce(key: string, run: () => Promise<void>): Promise<void> {
  const existing = inFlightLoaders.get(key);
  if (existing) return existing;
  const promise = run().finally(() => {
    if (inFlightLoaders.get(key) === promise) inFlightLoaders.delete(key);
  });
  inFlightLoaders.set(key, promise);
  return promise;
}

/**
 * When each boot list last loaded successfully, by its coalesce key. The
 * connect / first-join reloads skip a list loaded moments ago by the boot
 * path (same request, same answer); reconnects and events always read again.
 */
const freshLoads = new Map<string, number>();

/** The keys both sides use (the loaders mark, socketBridge checks). */
export const bootListKey = {
  servers: "servers:list",
  sidebarOrder: (serverId: string, epoch: number) => `sidebar-order:${serverId}:${epoch}`,
  channels: (serverId: string, epoch: number) => `channels:${serverId}:${epoch}`,
  inbox: (serverId: string, epoch: number) => `inbox:${serverId}:${epoch}`,
  machines: (serverId: string, epoch: number) => `machines:${serverId}:${epoch}`,
  agents: (serverId: string, epoch: number) => `agents:${serverId}:${epoch}`,
};

export function noteFreshLoad(key: string): void {
  freshLoads.set(key, Date.now());
}

export function loadedWithin(key: string, ms: number): boolean {
  const at = freshLoads.get(key);
  return at !== undefined && Date.now() - at <= ms;
}

/**
 * Let the coalesced load under `key` land, if one is in flight. A reload that
 * must reflect something learnt now (sync/changes) waits for it and then
 * issues its own request, instead of joining one sent earlier.
 */
export async function settleInFlightLoader(key: string): Promise<void> {
  await inFlightLoaders.get(key)?.catch(() => undefined);
}

/**
 * Drop every in-flight coalescing window and boot freshness timestamp.
 *
 * `inFlightLoaders` and `freshLoads` live at module scope rather than in store
 * state, so they survive `useServerStore.setState(reset)` between tests. Tests
 * that stub `api` call this in their setup so each case starts clean.
 *
 * Test-only seam: production has no caller.
 */
export function resetInFlightLoadersForTest(): void {
  inFlightLoaders.clear();
  freshLoads.clear();
}
