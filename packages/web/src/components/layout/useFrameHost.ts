import { createContext, useCallback, useContext, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import type { FrameHostController } from "./frameHostStore";
import type { FrameHostEntryRegistration, FrameHostId, FrameHostVisibility } from "./frameHostTypes";

export const FrameHostContext = createContext<FrameHostController | null>(null);

export function useFrameHost(): FrameHostController | null {
  return useContext(FrameHostContext);
}

/**
 * Registers a hosted frame entry for the lifetime of the calling component and
 * returns the persistent DOM container inside `<FrameHostLayer>` (or `null` when
 * outside a `<FrameHostProvider>` or before the container commits).
 *
 * If an entry is evicted by the hidden-entry LRU cap while the calling component
 * stays mounted, it is NOT immediately re-registered (which would cause a
 * cascade eviction); instead it automatically re-registers once a slot for `id`
 * becomes visible again.
 */
export function useHostedFrame(entry: FrameHostEntryRegistration | null): HTMLElement | null {
  const controller = useFrameHost();
  const id = entry?.id ?? null;
  const entryRef = useRef(entry);
  const evictedRef = useRef(false);

  const registerWithEvictTracking = useCallback(
    (target: FrameHostEntryRegistration) => {
      if (!controller) return () => {};
      evictedRef.current = false;
      const userOnEvict = target.onEvict;
      return controller.registerEntry({
        ...target,
        onEvict: (evictedId) => {
          evictedRef.current = true;
          userOnEvict?.(evictedId);
        },
      });
    },
    [controller],
  );

  useLayoutEffect(() => {
    entryRef.current = entry;
    if (!controller || !entry) return;
    if (evictedRef.current && !controller.hasEntry(entry.id)) return;
    registerWithEvictTracking(entry);
  }, [controller, entry, registerWithEvictTracking]);

  useLayoutEffect(() => {
    if (!controller || !id || !entryRef.current) return;
    const unregister = registerWithEvictTracking(entryRef.current);
    const unsubMissing = controller.subscribeMissingSlotVisible(id, () => {
      if (!entryRef.current || controller.hasEntry(id)) return;
      registerWithEvictTracking(entryRef.current);
    });
    return () => {
      unsubMissing();
      unregister();
    };
  }, [controller, id, registerWithEvictTracking]);

  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => (controller && id ? controller.subscribeContainer(id, onStoreChange) : () => {}),
      [controller, id],
    ),
    () => (controller && id ? controller.getFrameContainer(id) : null),
    () => null,
  );
}

/** Reactive boolean visibility hook for a hosted frame id. */
export function useHostedFrameVisible(id: FrameHostId): boolean {
  const controller = useFrameHost();
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => (controller ? controller.subscribeVisibility(id, onStoreChange) : () => {}),
      [controller, id],
    ),
    () => controller?.isVisible(id) ?? false,
    () => false,
  );
}

/** Reactive full visibility snapshot for a hosted frame id. */
export function useHostedFrameVisibility(id: FrameHostId): FrameHostVisibility | null {
  const controller = useFrameHost();
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => (controller ? controller.subscribeVisibility(id, onStoreChange) : () => {}),
      [controller, id],
    ),
    () => (controller ? controller.getVisibility(id) : null),
    () => null,
  );
}
