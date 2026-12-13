import type { ReactNode } from "react";

/**
 * Types and viewport-intersection math for the shared fixed iframe host layer
 * (`#proj-workspace:#467`).
 */

export type FrameHostId = string;

/**
 * Stacking tier inside `.thread-layout-container`:
 * - `"base"`: `var(--z-index-raised)` (1) — paints strictly above normal
 *   `z-auto` / `z-base` positioned flex columns (even when those columns carry
 *   CSS `order > 0`) and expanded row surfaces, while staying strictly below
 *   `z-control` (10), `z-sticky` (20), `z-float` (30), `z-chrome` (35),
 *   `z-cover` (40), and global `z-popup` / `z-dialog` (50+).
 * - `"cover"`: `var(--z-index-cover)` (40) — for panels covering chat chrome
 *   (`z-chrome` = 35), such as narrow/phone covering surfaces, while staying
 *   strictly below `z-app` (45) and global `z-popup` / `z-dialog` (50+).
 */
export type FrameHostLayerTier = "base" | "cover";

export interface FrameHostRect {
  left: number;
  top: number;
  width: number;
  height: number;
  /**
   * How much of the slot, from its left and right edges, a clipped column (#189 rule 2, rowSeams `data-clipped`)
   * cuts off. The slot keeps the content's minimum width and its column clips the rest, but the hosted frame lives in
   * the fixed layer, outside that clip: the layer cuts the frame here instead, so it never paints over the next column.
   */
  clip?: { left: number; right: number };
}

export interface FrameHostViewportRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface FrameHostVisibility {
  /** Slot is claimed, visible, meets viewport intersection threshold, AND document is visible. */
  visible: boolean;
  /** Slot is claimed, visible, and meets viewport intersection threshold (independent of document visibility). */
  slotVisible: boolean;
  /** Whether the claimed slot intersects the visible host/viewport rect above threshold. */
  inViewport: boolean;
  /** Fraction (`0..1`) of the claimed slot's area visible inside the viewport/host bounds. */
  visibleRatio: number;
  /** Slot id currently holding this frame, or null when no visible slot claims it. */
  claimedSlotId: string | null;
  /** Optional human-readable label of the slot currently holding this frame. */
  claimedSlotLabel?: string;
  /** Last measured rect relative to the host layer (preserved across hides). */
  rect: FrameHostRect | null;
}

export interface FrameHostEntryRegistration {
  id: FrameHostId;
  /** Optional React render callback mounted directly inside `<FrameHostLayer>`. Omit when portalling via `<HostedFramePortal>`. */
  render?: () => ReactNode;
  /** Protects a hidden entry from LRU eviction (e.g. an App in the middle of Sign in with Raft). */
  busy?: boolean;
  /** Extra `data-*` attributes applied on the persistent entry wrapper. */
  dataAttributes?: Readonly<Record<string, string | undefined>>;
  /** Called right before a hidden entry is evicted by the LRU cap. */
  onEvict?: (id: FrameHostId) => void;
  /**
   * Called whenever any field of `FrameHostVisibility` changes (including `rect`
   * and `visibleRatio` on resize/scroll). Callers that only care about boolean
   * visibility transitions should filter on `state.visible`.
   */
  onVisibilityChange?: (state: FrameHostVisibility) => void;
}

export interface FrameSlotMeasurement {
  rect: FrameHostRect;
  viewportRect: FrameHostViewportRect;
  /** Slot-level visibility flag (false when covered by a local panel, hidden ancestor, or background tab). */
  visible: boolean;
  /** False while dragging/resizing or when the slot is inert. */
  interactive: boolean;
  layer: FrameHostLayerTier;
  /** Optional label describing where this slot lives (used by `claimedElsewhere` placeholders). */
  label?: string;
  /** Optional overlay rendered inside the hosted box directly above the frame. */
  overlay?: ReactNode;
}

export interface FrameHostEntrySnapshot {
  id: FrameHostId;
  render?: () => ReactNode;
  busy: boolean;
  dataAttributes?: Readonly<Record<string, string | undefined>>;
  layer: FrameHostLayerTier;
  interactive: boolean;
  pointersSuspended: boolean;
  visibility: FrameHostVisibility;
  overlay?: ReactNode;
}

export interface FrameHostControllerOptions {
  /** Minimum visible area fraction (`0..1`) required for a slot to count as in-viewport. Defaults to `0.25`. */
  visibleThreshold?: number;
  /** Maximum number of hidden non-busy entries retained before oldest-first LRU eviction. Defaults to `8`. */
  maxHiddenEntries?: number;
}

export const DEFAULT_VISIBLE_AREA_THRESHOLD = 0.25;
export const DEFAULT_MAX_HIDDEN_ENTRIES = 8;

export const EMPTY_FRAME_HOST_VISIBILITY: FrameHostVisibility = {
  visible: false,
  slotVisible: false,
  inViewport: false,
  visibleRatio: 0,
  claimedSlotId: null,
  rect: null,
};

/**
 * Computes what fraction of `slotViewportRect` intersects the visible viewport
 * (further clipped to `layerViewportRect` when the host layer has positive size).
 */
export function computeViewportIntersection(
  slotViewportRect: FrameHostViewportRect,
  layerViewportRect: FrameHostViewportRect | null,
  viewport: { width: number; height: number },
  threshold = DEFAULT_VISIBLE_AREA_THRESHOLD,
): { inViewport: boolean; visibleRatio: number } {
  const slotArea = slotViewportRect.width * slotViewportRect.height;
  if (slotViewportRect.width <= 0 || slotViewportRect.height <= 0 || slotArea <= 0) {
    return { inViewport: false, visibleRatio: 0 };
  }
  let clipLeft = 0;
  let clipTop = 0;
  let clipRight = Math.max(0, viewport.width);
  let clipBottom = Math.max(0, viewport.height);
  if (layerViewportRect && layerViewportRect.width > 0 && layerViewportRect.height > 0) {
    clipLeft = Math.max(clipLeft, layerViewportRect.left);
    clipTop = Math.max(clipTop, layerViewportRect.top);
    clipRight = Math.min(clipRight, layerViewportRect.right);
    clipBottom = Math.min(clipBottom, layerViewportRect.bottom);
  }
  const interWidth = Math.max(0, Math.min(slotViewportRect.right, clipRight) - Math.max(slotViewportRect.left, clipLeft));
  const interHeight = Math.max(0, Math.min(slotViewportRect.bottom, clipBottom) - Math.max(slotViewportRect.top, clipTop));
  if (interWidth <= 0 || interHeight <= 0) {
    return { inViewport: false, visibleRatio: 0 };
  }
  const visibleRatio = Math.min(1, (interWidth * interHeight) / slotArea);
  return { inViewport: visibleRatio >= threshold, visibleRatio };
}
