import type { ReactNode } from "react";

import {
  computeViewportIntersection,
  DEFAULT_MAX_HIDDEN_ENTRIES,
  DEFAULT_VISIBLE_AREA_THRESHOLD,
  EMPTY_FRAME_HOST_VISIBILITY,
} from "./frameHostTypes";
import type {
  FrameHostControllerOptions,
  FrameHostEntryRegistration,
  FrameHostEntrySnapshot,
  FrameHostId,
  FrameHostLayerTier,
  FrameHostRect,
  FrameHostViewportRect,
  FrameHostVisibility,
  FrameSlotMeasurement,
} from "./frameHostTypes";

export { computeViewportIntersection, DEFAULT_MAX_HIDDEN_ENTRIES, DEFAULT_VISIBLE_AREA_THRESHOLD } from "./frameHostTypes";
export type {
  FrameHostControllerOptions,
  FrameHostEntryRegistration,
  FrameHostEntrySnapshot,
  FrameHostId,
  FrameHostLayerTier,
  FrameHostRect,
  FrameHostViewportRect,
  FrameHostVisibility,
  FrameSlotMeasurement,
} from "./frameHostTypes";

interface InternalEntry {
  id: FrameHostId;
  render?: () => ReactNode;
  busy: boolean;
  dataAttributes?: Readonly<Record<string, string | undefined>>;
  onEvict?: (id: FrameHostId) => void;
  onVisibilityChange?: (state: FrameHostVisibility) => void;
  container: HTMLElement | null;
  iframeElement: HTMLIFrameElement | null;
  registeredAt: number;
  lastVisibleAt: number;
  lastRect: FrameHostRect | null;
  lastLayer: FrameHostLayerTier;
  visibility: FrameHostVisibility;
}

interface InternalSlot {
  slotId: string;
  activatedAt: number;
  registeredAt: number;
  measurement: FrameSlotMeasurement;
}

function sameRect(a: FrameHostRect | null, b: FrameHostRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
    && (a.clip?.left ?? 0) === (b.clip?.left ?? 0) && (a.clip?.right ?? 0) === (b.clip?.right ?? 0);
}

function sameVisibility(a: FrameHostVisibility, b: FrameHostVisibility): boolean {
  return (
    a.visible === b.visible &&
    a.slotVisible === b.slotVisible &&
    a.inViewport === b.inViewport &&
    a.visibleRatio === b.visibleRatio &&
    a.claimedSlotId === b.claimedSlotId &&
    a.claimedSlotLabel === b.claimedSlotLabel &&
    sameRect(a.rect, b.rect)
  );
}

function sameDataAttributes(
  a: Readonly<Record<string, string | undefined>> | undefined,
  b: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function blurIfFocusedInside(container: HTMLElement | null): void {
  if (!container) return;
  const doc = container.ownerDocument;
  const active = doc?.activeElement;
  if (!active || !container.contains(active)) return;
  if (typeof (active as HTMLElement).blur === "function") {
    (active as HTMLElement).blur();
  }
  // `iframe.blur()` alone does not reliably pull focus out of an iframe across
  // engines (WebKit/Gecko/jsdom); reclaim focus on the host document body.
  if (doc.activeElement && container.contains(doc.activeElement)) {
    doc.defaultView?.focus?.();
    if (doc.activeElement && container.contains(doc.activeElement) && doc.body) {
      const prevTabIndex = doc.body.getAttribute("tabindex");
      doc.body.setAttribute("tabindex", "-1");
      doc.body.focus({ preventScroll: true });
      if (prevTabIndex === null) doc.body.removeAttribute("tabindex");
      else doc.body.setAttribute("tabindex", prevTabIndex);
    }
  }
}

export class FrameHostController {
  private readonly entries = new Map<FrameHostId, InternalEntry>();
  private readonly slotsByFrame = new Map<FrameHostId, Map<string, InternalSlot>>();
  private readonly entryListListeners = new Set<() => void>();
  private readonly entryListeners = new Map<FrameHostId, Set<() => void>>();
  private readonly layoutListeners = new Map<FrameHostId, Set<() => void>>();
  private readonly containerListeners = new Map<FrameHostId, Set<() => void>>();
  private readonly visibilityListeners = new Map<FrameHostId, Set<(state: FrameHostVisibility) => void>>();
  private readonly slotClaimListeners = new Map<FrameHostId, Set<() => void>>();
  private readonly missingSlotVisibleListeners = new Map<FrameHostId, Set<() => void>>();
  private readonly layerListeners = new Set<() => void>();
  private readonly remeasureCallbacks = new Set<() => void>();

  private readonly visibleThreshold: number;
  private readonly maxHiddenEntries: number;
  private layerElement: HTMLElement | null = null;
  private documentVisible: boolean;
  private pointerSuspendCount = 0;
  private evictionScheduled = false;
  private seq = 0;
  private cachedIds: readonly FrameHostId[] = [];

  constructor(options: FrameHostControllerOptions = {}) {
    this.visibleThreshold = options.visibleThreshold ?? DEFAULT_VISIBLE_AREA_THRESHOLD;
    this.maxHiddenEntries = options.maxHiddenEntries ?? DEFAULT_MAX_HIDDEN_ENTRIES;
    this.documentVisible = typeof document === "undefined" ? true : document.visibilityState !== "hidden";
  }

  setLayerElement(element: HTMLElement | null): void {
    if (this.layerElement === element) return;
    this.layerElement = element;
    for (const listener of this.layerListeners) listener();
    this.remeasureAllSlots();
    this.recomputeAll();
  }

  getLayerElement(): HTMLElement | null {
    return this.layerElement;
  }

  subscribeLayerElement(listener: () => void): () => void {
    this.layerListeners.add(listener);
    return () => this.layerListeners.delete(listener);
  }

  registerRemeasure(callback: () => void): () => void {
    this.remeasureCallbacks.add(callback);
    return () => this.remeasureCallbacks.delete(callback);
  }

  remeasureAllSlots(): void {
    for (const cb of this.remeasureCallbacks) cb();
  }

  setDocumentVisible(visible: boolean): void {
    if (this.documentVisible === visible) return;
    this.documentVisible = visible;
    this.recomputeAll();
  }

  suspendPointers(): () => void {
    this.pointerSuspendCount += 1;
    if (this.pointerSuspendCount === 1) this.notifyAllLayouts();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pointerSuspendCount = Math.max(0, this.pointerSuspendCount - 1);
      if (this.pointerSuspendCount === 0) this.notifyAllLayouts();
    };
  }

  arePointersSuspended(): boolean {
    return this.pointerSuspendCount > 0;
  }

  registerEntry(registration: FrameHostEntryRegistration): () => void {
    const existing = this.entries.get(registration.id);
    if (existing) {
      const renderChanged = existing.render !== registration.render;
      const attrsChanged = !sameDataAttributes(existing.dataAttributes, registration.dataAttributes);
      const wasBusy = existing.busy;
      existing.render = registration.render;
      existing.busy = registration.busy ?? false;
      existing.dataAttributes = registration.dataAttributes;
      existing.onEvict = registration.onEvict;
      existing.onVisibilityChange = registration.onVisibilityChange;
      if (renderChanged || attrsChanged) this.notifyEntry(registration.id);
      if (wasBusy && !existing.busy && !existing.visibility.slotVisible) {
        this.scheduleEviction();
      }
      return () => this.unregisterEntry(registration.id);
    }

    const now = ++this.seq;
    this.entries.set(registration.id, {
      id: registration.id,
      render: registration.render,
      busy: registration.busy ?? false,
      dataAttributes: registration.dataAttributes,
      onEvict: registration.onEvict,
      onVisibilityChange: registration.onVisibilityChange,
      container: null,
      iframeElement: null,
      registeredAt: now,
      lastVisibleAt: now,
      lastRect: null,
      lastLayer: "base",
      visibility: EMPTY_FRAME_HOST_VISIBILITY,
    });
    this.cachedIds = Array.from(this.entries.keys());
    this.recomputeEntry(registration.id, false);
    for (const listener of this.entryListListeners) listener();
    this.scheduleEviction();
    return () => this.unregisterEntry(registration.id);
  }

  hasEntry(id: FrameHostId): boolean {
    return this.entries.has(id);
  }

  unregisterEntry(id: FrameHostId): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    blurIfFocusedInside(existing.container);
    this.entries.delete(id);
    this.cachedIds = Array.from(this.entries.keys());
    for (const listener of this.entryListListeners) listener();
    this.notifyContainer(id);
    this.notifyVisibility(id, EMPTY_FRAME_HOST_VISIBILITY);
  }

  getEntryIds(): readonly FrameHostId[] {
    return this.cachedIds;
  }

  setEntryContainer(id: FrameHostId, container: HTMLElement | null): void {
    const entry = this.entries.get(id);
    if (!entry || entry.container === container) return;
    entry.container = container;
    this.notifyContainer(id);
    this.notifyLayout(id);
  }

  setEntryIframe(id: FrameHostId, iframe: HTMLIFrameElement | null): void {
    const entry = this.entries.get(id);
    if (entry) entry.iframeElement = iframe;
  }

  getFrameContainer(id: FrameHostId): HTMLElement | null {
    return this.entries.get(id)?.container ?? null;
  }

  /**
   * Returns the underlying content `HTMLIFrameElement` for `id`, preferring an
   * explicitly registered iframe ref and otherwise querying the persistent host
   * container for `iframe:not([data-porthole-door])`. Returns `null` when only
   * Porthole's hidden door iframe exists so `contentWindow` checks never bind
   * to the wrong frame.
   */
  getFrameElement(id: FrameHostId): HTMLIFrameElement | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.iframeElement?.isConnected) return entry.iframeElement;
    return entry.container?.querySelector<HTMLIFrameElement>("iframe:not([data-porthole-door])") ?? null;
  }

  focusFrame(id: FrameHostId): boolean {
    const entry = this.entries.get(id);
    if (!entry || !entry.visibility.visible) return false;
    const target = this.getFrameElement(id) ?? entry.container;
    if (!target || typeof target.focus !== "function") return false;
    target.focus({ preventScroll: true });
    return true;
  }

  getEntrySnapshot(id: FrameHostId): FrameHostEntrySnapshot | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const claimed = this.getClaimedSlotRecord(id);
    return {
      id: entry.id,
      render: entry.render,
      busy: entry.busy,
      dataAttributes: entry.dataAttributes,
      layer: claimed?.measurement.layer ?? entry.lastLayer,
      interactive: claimed?.measurement.interactive ?? false,
      pointersSuspended: this.pointerSuspendCount > 0,
      visibility: entry.visibility,
      overlay: claimed?.measurement.overlay,
    };
  }

  registerSlot(frameId: FrameHostId, slotId: string, measurement: FrameSlotMeasurement): void {
    let slots = this.slotsByFrame.get(frameId);
    if (!slots) {
      slots = new Map();
      this.slotsByFrame.set(frameId, slots);
    }
    const prevClaimed = this.getClaimedSlotRecord(frameId);
    const existing = slots.get(slotId);
    if (existing) {
      const becameVisible = !existing.measurement.visible && measurement.visible;
      existing.measurement = measurement;
      if (becameVisible) existing.activatedAt = ++this.seq;
    } else {
      const now = ++this.seq;
      slots.set(slotId, { slotId, registeredAt: now, activatedAt: measurement.visible ? now : 0, measurement });
    }
    const nextClaimed = this.getClaimedSlotRecord(frameId);
    this.recomputeEntry(frameId, true);
    if ((prevClaimed?.slotId ?? null) !== (nextClaimed?.slotId ?? null)) this.notifySlotClaims(frameId);
    if (prevClaimed?.measurement.overlay !== nextClaimed?.measurement.overlay) this.notifyEntry(frameId);
  }

  unregisterSlot(frameId: FrameHostId, slotId: string): void {
    const slots = this.slotsByFrame.get(frameId);
    if (!slots?.has(slotId)) return;
    const prevClaimed = this.getClaimedSlotRecord(frameId);
    slots.delete(slotId);
    if (slots.size === 0) this.slotsByFrame.delete(frameId);
    const nextClaimed = this.getClaimedSlotRecord(frameId);
    this.recomputeEntry(frameId, true);
    if ((prevClaimed?.slotId ?? null) !== (nextClaimed?.slotId ?? null)) this.notifySlotClaims(frameId);
    if (prevClaimed?.measurement.overlay !== nextClaimed?.measurement.overlay) this.notifyEntry(frameId);
  }

  claimSlot(frameId: FrameHostId, slotId: string): void {
    const slot = this.slotsByFrame.get(frameId)?.get(slotId);
    if (!slot) return;
    const prevClaimed = this.getClaimedSlotRecord(frameId);
    slot.activatedAt = ++this.seq;
    const nextClaimed = this.getClaimedSlotRecord(frameId);
    this.recomputeEntry(frameId, true);
    if ((prevClaimed?.slotId ?? null) !== (nextClaimed?.slotId ?? null)) this.notifySlotClaims(frameId);
    if (prevClaimed?.measurement.overlay !== nextClaimed?.measurement.overlay) this.notifyEntry(frameId);
  }

  getSlotClaimState(frameId: FrameHostId, slotId: string): { claimedElsewhere: boolean; claimedByLabel?: string } {
    const claimed = this.getClaimedSlotRecord(frameId);
    if (!claimed || claimed.slotId === slotId) return { claimedElsewhere: false };
    return { claimedElsewhere: true, claimedByLabel: claimed.measurement.label };
  }

  isVisible(id: FrameHostId): boolean {
    return this.entries.get(id)?.visibility.visible ?? false;
  }

  getVisibility(id: FrameHostId): FrameHostVisibility {
    return this.entries.get(id)?.visibility ?? EMPTY_FRAME_HOST_VISIBILITY;
  }

  subscribeEntryList(listener: () => void): () => void {
    this.entryListListeners.add(listener);
    return () => this.entryListListeners.delete(listener);
  }

  subscribeEntry(id: FrameHostId, listener: () => void): () => void {
    return this.addMapListener(this.entryListeners, id, listener);
  }

  subscribeEntryLayout(id: FrameHostId, listener: () => void): () => void {
    return this.addMapListener(this.layoutListeners, id, listener);
  }

  subscribeContainer(id: FrameHostId, listener: () => void): () => void {
    return this.addMapListener(this.containerListeners, id, listener);
  }

  /**
   * Subscribes to any change in `FrameHostVisibility` (including `rect` and
   * `visibleRatio` updates on resize/scroll). Filter on `state.visible` when
   * only boolean visibility transitions are needed.
   */
  subscribeVisibility(id: FrameHostId, listener: (state: FrameHostVisibility) => void): () => void {
    return this.addMapListener(this.visibilityListeners, id, listener);
  }

  subscribeSlotClaims(frameId: FrameHostId, listener: () => void): () => void {
    return this.addMapListener(this.slotClaimListeners, frameId, listener);
  }

  subscribeMissingSlotVisible(frameId: FrameHostId, listener: () => void): () => void {
    return this.addMapListener(this.missingSlotVisibleListeners, frameId, listener);
  }

  private addMapListener<Fn>(map: Map<FrameHostId, Set<Fn>>, id: FrameHostId, listener: Fn): () => void {
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    set.add(listener);
    return () => {
      const current = map.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) map.delete(id);
    };
  }

  private getClaimedSlotRecord(frameId: FrameHostId): InternalSlot | null {
    const slots = this.slotsByFrame.get(frameId);
    if (!slots || slots.size === 0) return null;
    let best: InternalSlot | null = null;
    for (const slot of slots.values()) {
      if (!slot.measurement.visible) continue;
      if (
        !best ||
        slot.activatedAt > best.activatedAt ||
        (slot.activatedAt === best.activatedAt && slot.registeredAt > best.registeredAt)
      ) {
        best = slot;
      }
    }
    return best;
  }

  private readLayerViewportRect(): FrameHostViewportRect | null {
    const el = this.layerElement;
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  }

  private readViewportSize(): { width: number; height: number } {
    const win = this.layerElement?.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    return { width: win?.innerWidth ?? 0, height: win?.innerHeight ?? 0 };
  }

  private recomputeAll(): void {
    for (const id of Array.from(this.entries.keys())) this.recomputeEntry(id, true);
  }

  private recomputeEntry(id: FrameHostId, allowEvict: boolean): void {
    const entry = this.entries.get(id);
    const claimed = this.getClaimedSlotRecord(id);
    if (!entry) {
      if (claimed) {
        const { measurement } = claimed;
        const { inViewport } = computeViewportIntersection(
          measurement.viewportRect,
          this.readLayerViewportRect(),
          this.readViewportSize(),
          this.visibleThreshold,
        );
        if (measurement.visible && measurement.rect.width > 0 && measurement.rect.height > 0 && inViewport) {
          this.notifyMissingSlotVisible(id);
        }
      }
      return;
    }

    const prev = entry.visibility;
    let next: FrameHostVisibility;
    if (!claimed) {
      next = { ...EMPTY_FRAME_HOST_VISIBILITY, rect: entry.lastRect };
    } else {
      const { measurement } = claimed;
      const { inViewport, visibleRatio } = computeViewportIntersection(
        measurement.viewportRect,
        this.readLayerViewportRect(),
        this.readViewportSize(),
        this.visibleThreshold,
      );
      const hasNonZeroRect = measurement.rect.width > 0 && measurement.rect.height > 0;
      if (hasNonZeroRect) entry.lastRect = measurement.rect;
      entry.lastLayer = measurement.layer;
      const slotVisible = measurement.visible && hasNonZeroRect && inViewport;
      next = {
        visible: slotVisible && this.documentVisible,
        slotVisible,
        inViewport,
        visibleRatio,
        claimedSlotId: claimed.slotId,
        claimedSlotLabel: measurement.label,
        rect: hasNonZeroRect ? measurement.rect : entry.lastRect,
      };
    }

    const visibilityChanged = !sameVisibility(prev, next);
    entry.visibility = next;
    // Track LRU freshness strictly by in-app `slotVisible` (not `documentVisible`),
    // so switching browser tabs never marks on-screen frames as hidden/evictable.
    if (next.slotVisible) {
      entry.lastVisibleAt = ++this.seq;
    } else if (prev.slotVisible && !next.slotVisible) {
      entry.lastVisibleAt = ++this.seq;
      blurIfFocusedInside(entry.container);
    }

    this.notifyLayout(id);
    if (visibilityChanged) {
      this.notifyVisibility(id, next);
      try {
        entry.onVisibilityChange?.(next);
      } catch {
        // Listener errors must never break host state updates.
      }
    }
    if (allowEvict && prev.slotVisible && !next.slotVisible) {
      this.scheduleEviction();
    }
  }

  /** Flushes any pending hidden-entry LRU eviction immediately. */
  flushEvictions(): void {
    this.evictionScheduled = false;
    this.evictOverflowHidden();
  }

  private scheduleEviction(): void {
    if (this.evictionScheduled) return;
    this.evictionScheduled = true;
    queueMicrotask(() => {
      if (!this.evictionScheduled) return;
      this.evictionScheduled = false;
      this.evictOverflowHidden();
    });
  }

  private evictOverflowHidden(): void {
    if (this.maxHiddenEntries < 0) return;
    const hidden: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.visibility.slotVisible && !entry.busy) hidden.push(entry);
    }
    const overflow = hidden.length - this.maxHiddenEntries;
    if (overflow <= 0) return;
    hidden.sort((a, b) => a.lastVisibleAt - b.lastVisibleAt || a.registeredAt - b.registeredAt);
    for (const entry of hidden.slice(0, overflow)) {
      if (!this.entries.has(entry.id)) continue;
      try {
        entry.onEvict?.(entry.id);
      } catch {
        // Eviction callback errors must not leak or block remaining evictions.
      }
      this.unregisterEntry(entry.id);
    }
  }

  private notifyEntry(id: FrameHostId): void {
    const listeners = this.entryListeners.get(id);
    if (listeners) for (const listener of listeners) listener();
  }

  private notifyLayout(id: FrameHostId): void {
    const listeners = this.layoutListeners.get(id);
    if (listeners) for (const listener of listeners) listener();
  }

  private notifyAllLayouts(): void {
    for (const listeners of this.layoutListeners.values()) {
      for (const listener of listeners) listener();
    }
  }

  private notifyContainer(id: FrameHostId): void {
    const listeners = this.containerListeners.get(id);
    if (listeners) for (const listener of listeners) listener();
  }

  private notifyVisibility(id: FrameHostId, state: FrameHostVisibility): void {
    const listeners = this.visibilityListeners.get(id);
    if (listeners) for (const listener of listeners) listener(state);
  }

  private notifySlotClaims(frameId: FrameHostId): void {
    const listeners = this.slotClaimListeners.get(frameId);
    if (listeners) for (const listener of listeners) listener();
  }

  private notifyMissingSlotVisible(frameId: FrameHostId): void {
    const listeners = this.missingSlotVisibleListeners.get(frameId);
    if (listeners) for (const listener of Array.from(listeners)) listener();
  }
}

const activeControllers: FrameHostController[] = [];

export function pushActiveFrameHostController(controller: FrameHostController): () => void {
  activeControllers.push(controller);
  return () => {
    const index = activeControllers.lastIndexOf(controller);
    if (index >= 0) activeControllers.splice(index, 1);
  };
}

export function getActiveFrameHostController(): FrameHostController | null {
  return activeControllers.at(-1) ?? null;
}

export function isHostedFrameVisible(id: FrameHostId): boolean {
  return getActiveFrameHostController()?.isVisible(id) ?? false;
}

export function getHostedFrameVisibility(id: FrameHostId): FrameHostVisibility {
  return getActiveFrameHostController()?.getVisibility(id) ?? EMPTY_FRAME_HOST_VISIBILITY;
}

export function subscribeHostedFrameVisibility(
  id: FrameHostId,
  listener: (state: FrameHostVisibility) => void,
): () => void {
  const controller = getActiveFrameHostController();
  return controller ? controller.subscribeVisibility(id, listener) : () => {};
}

export function getHostedFrameElement(id: FrameHostId): HTMLIFrameElement | null {
  return getActiveFrameHostController()?.getFrameElement(id) ?? null;
}

export function getHostedFrameContainer(id: FrameHostId): HTMLElement | null {
  return getActiveFrameHostController()?.getFrameContainer(id) ?? null;
}

export function claimHostedFrame(id: FrameHostId, slotId: string): void {
  getActiveFrameHostController()?.claimSlot(id, slotId);
}

export function focusHostedFrame(id: FrameHostId): boolean {
  return getActiveFrameHostController()?.focusFrame(id) ?? false;
}

export function suspendFramePointers(): () => void {
  const controller = getActiveFrameHostController();
  return controller ? controller.suspendPointers() : () => {};
}

export function remeasureHostedFrames(): void {
  getActiveFrameHostController()?.remeasureAllSlots();
}
