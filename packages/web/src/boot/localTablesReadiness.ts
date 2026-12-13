let localTablesSettled = false;
let localTablesGeneration = 0;
const localTablesWaiters = new Set<() => void>();

/** Track when localTables finishes hydrating so cold shells show cached sidebars on frame 0. */
export function noteLocalTablesHydrationPromise(promise: Promise<unknown>): void {
  const generation = ++localTablesGeneration;
  localTablesSettled = false;
  void promise.finally(() => {
    if (generation !== localTablesGeneration) return;
    localTablesSettled = true;
    const waiters = [...localTablesWaiters];
    localTablesWaiters.clear();
    for (const notify of waiters) notify();
  });
}

/** Invoke `onSettled` immediately if localTables already hydrated, else on settle. */
export function whenLocalTablesHydrated(onSettled: () => void): () => void {
  if (localTablesSettled) {
    onSettled();
    return () => {};
  }
  localTablesWaiters.add(onSettled);
  return () => {
    localTablesWaiters.delete(onSettled);
  };
}

/** Reset local-tables hydration readiness state between tests. */
export function __resetLocalTablesHydrationForTest(): void {
  localTablesGeneration += 1;
  localTablesSettled = false;
  localTablesWaiters.clear();
}
