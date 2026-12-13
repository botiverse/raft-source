import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { FocusEvent, ReactNode } from "react";

import { resizeObserverOf } from "../../utils/ownerDocument";
import { claimedSlotElement, entryTabbables, FRAME_FOCUS_GUARD_ATTR, focusBeyond, slotGuard } from "./frameHostFocus";
import type { FrameFocusGuardKind } from "./frameHostFocus";
import { FrameHostController, pushActiveFrameHostController } from "./frameHostStore";
import type { FrameHostId, FrameHostLayerTier } from "./frameHostTypes";
import { FrameHostContext, useFrameHost, useHostedFrame } from "./useFrameHost";

const EMPTY_IDS: readonly FrameHostId[] = [];
const NOT_CLAIMED_ELSEWHERE = "\0not-claimed-elsewhere";

/**
 * Checks whether `el` is visually visible (catching ancestors hidden via CSS
 * `visibility: hidden`, such as sibling columns hidden under
 * `.thread-layout-container[data-artifact-expanded="true"]`, which still keep
 * a non-zero bounding rect).
 */
function isElementVisuallyVisible(el: HTMLElement): boolean {
  const candidate = el as HTMLElement & {
    checkVisibility?: (options?: { visibilityProperty?: boolean }) => boolean;
  };
  if (typeof candidate.checkVisibility === "function") {
    return candidate.checkVisibility({ visibilityProperty: true });
  }
  const win = el.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === "function") {
    return win.getComputedStyle(el).visibility !== "hidden";
  }
  return true;
}

/** Out of sight and out of layout: a focus guard is only ever a stop that hands the focus on (frameHostFocus.ts). */
const FOCUS_GUARD_STYLE = {
  position: "fixed",
  top: 0,
  left: 0,
  width: 1,
  height: 0,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

/**
 * A zero-size tab stop that hands the focus on as soon as it gets it (keyboard Tab order across the layer:
 * frameHostFocus.ts). Hidden from assistive technology: it is never where the focus stays.
 */
function FrameFocusGuard({ kind, onFocus }: { kind: FrameFocusGuardKind; onFocus: (event: FocusEvent<HTMLSpanElement>) => void }) {
  const attributes = { [FRAME_FOCUS_GUARD_ATTR]: kind };
  // A focus guard is a tab stop by design and never keeps the focus (Floating UI's portal guards are the same):
  // the stop is the point, and assistive technology has nothing to read on it.
  // oxlint-disable-next-line react-doctor/no-noninteractive-tabindex, react-doctor/no-aria-hidden-on-focusable
  return <span tabIndex={0} aria-hidden="true" style={FOCUS_GUARD_STYLE} onFocus={onFocus} {...attributes} />;
}

/**
 * Provides one shared `FrameHostController` for a workspace layout (typically
 * mounted once inside `MainLayout`, tearing down cleanly on server switch or
 * sign-out). Standalone pages without this provider fall back to inline rendering.
 */
export function FrameHostProvider({
  children,
  maxHiddenEntries,
  visibleThreshold,
}: {
  children: ReactNode;
  maxHiddenEntries?: number;
  visibleThreshold?: number;
}) {
  const [controller] = useState(
    () => new FrameHostController({ maxHiddenEntries, visibleThreshold }),
  );

  useEffect(() => pushActiveFrameHostController(controller), [controller]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      controller.setDocumentVisible(document.visibilityState !== "hidden");
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
    };
  }, [controller]);

  return (
    <FrameHostContext.Provider value={controller}>
      {children}
    </FrameHostContext.Provider>
  );
}

/** Opts a portal/dialog subtree out of the workspace fixed host layer so frames render inline inside the dialog. */
export function DisableFrameHost({ children }: { children: ReactNode }) {
  return (
    <FrameHostContext.Provider value={null}>
      {children}
    </FrameHostContext.Provider>
  );
}

/**
 * The fixed overlay layer mounted once inside `.thread-layout-container`.
 *
 * Intentionally carries NO `z-index` of its own so each hosted entry joins the
 * workspace row's stacking context at its slot's tier (`z-raised` = 1 for base
 * slots so positioned flex columns with CSS `order > 0` cannot paint over the
 * frame, or `z-cover` = 40 for covering surfaces) without trapping global
 * overlays or local float chrome.
 */
export function FrameHostLayer() {
  const controller = useFrameHost();
  const [layerNode, setLayerNode] = useState<HTMLDivElement | null>(null);
  const layerRef = useCallback(
    (node: HTMLDivElement | null) => {
      setLayerNode(node);
      controller?.setLayerElement(node);
    },
    [controller],
  );
  const entryIds = useSyncExternalStore(
    useCallback(
      (onStoreChange) => (controller ? controller.subscribeEntryList(onStoreChange) : () => {}),
      [controller],
    ),
    () => controller?.getEntryIds() ?? EMPTY_IDS,
    () => EMPTY_IDS,
  );

  // Sibling column resizes, thread open/close, and expand transitions inside
  // the workspace row can shift a slot's `left`/`top` or toggle ancestor
  // `visibility: hidden`. Coalesce row child mutations into one rAF remeasure.
  useEffect(() => {
    if (!controller || !layerNode) return;
    const row = layerNode.parentElement;
    if (!row || typeof MutationObserver === "undefined") return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        controller.remeasureAllSlots();
      });
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target === layerNode || (record.target instanceof Node && layerNode.contains(record.target))) {
          continue;
        }
        schedule();
        return;
      }
    });
    observer.observe(row, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden", "data-artifact-expanded", "data-mode"],
    });
    return () => {
      observer.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [controller, layerNode]);

  if (!controller) return null;
  return (
    <div
      ref={layerRef}
      data-frame-host-layer=""
      className="pointer-events-none absolute inset-0"
    >
      {entryIds.map((id) => (
        <HostedFrameShell key={id} controller={controller} id={id} />
      ))}
    </div>
  );
}

const HostedFrameShell = memo(function HostedFrameShell({
  controller,
  id,
}: {
  controller: FrameHostController;
  id: FrameHostId;
}) {
  const [, setVersion] = useState(0);
  const shellRef = useRef<HTMLDivElement | null>(null);

  useEffect(
    () => controller.subscribeEntry(id, () => setVersion((n) => n + 1)),
    [controller, id],
  );

  const applyLayout = useCallback(() => {
    const el = shellRef.current;
    if (!el) return;
    const snapshot = controller.getEntrySnapshot(id);
    if (!snapshot) return;
    const { visibility, layer, interactive, pointersSuspended } = snapshot;
    const rect = visibility.rect;
    if (rect) {
      el.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
      el.style.width = `${rect.width}px`;
      el.style.height = `${rect.height}px`;
      el.style.clipPath = rect.clip ? `inset(0px ${rect.clip.right}px 0px ${rect.clip.left}px)` : "";
    } else {
      el.style.transform = "translate3d(0px, 0px, 0)";
      el.style.width = "0px";
      el.style.height = "0px";
      el.style.clipPath = "";
    }
    // Base slots use `z-raised` (1), not `z-base` (0): workspace flex columns
    // carry `position: relative; z-index: auto` with CSS `order > 0`, which
    // CSS Flexbox paints after `z-index: 0` siblings in the same stacking level.
    // `z-raised` (1) stays strictly above all `z-auto` columns while staying
    // strictly below `z-control` (10), `z-sticky` (20), `z-float` (30),
    // `z-chrome` (35), `z-cover` (40), and global `z-popup` / `z-dialog` (50+).
    el.style.zIndex = layer === "cover" ? "var(--z-index-cover)" : "var(--z-index-raised)";
    if (visibility.slotVisible) {
      el.style.visibility = "visible";
      el.style.pointerEvents = pointersSuspended || !interactive ? "none" : "auto";
      el.removeAttribute("aria-hidden");
      el.inert = false;
      el.dataset.frameHostVisible = "true";
    } else {
      // Keep the box mounted with its last non-zero dimensions (never `display: none`)
      // so Safari/Firefox preserve iframe scroll, canvas, and Porthole state.
      el.style.visibility = "hidden";
      el.style.pointerEvents = "none";
      el.setAttribute("aria-hidden", "true");
      el.inert = true;
      el.dataset.frameHostVisible = "false";
    }
  }, [controller, id]);

  useLayoutEffect(() => {
    applyLayout();
    return controller.subscribeEntryLayout(id, applyLayout);
  }, [applyLayout, controller, id]);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      shellRef.current = node;
      controller.setEntryContainer(id, node);
      if (node) applyLayout();
    },
    [applyLayout, controller, id],
  );

  // Keyboard Tab order (frameHostFocus.ts): leaving the entry goes to what precedes or follows its slot; reaching
  // a guard from outside the entry (sequential focus at the layer's own place) passes the layer by. A focus coming
  // out of the iframe's own document has no related target here: that is leaving too.
  const onStartGuard = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    const shell = shellRef.current;
    if (!shell) return;
    const from = event.relatedTarget;
    if (from instanceof Node && !shell.contains(from)) {
      focusBeyond(shell, "next");
      return;
    }
    focusBeyond(slotGuard(claimedSlotElement(shell.ownerDocument, id), "slot-enter") ?? shell, "previous");
  }, [id]);
  const onEndGuard = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    const shell = shellRef.current;
    if (!shell) return;
    const from = event.relatedTarget;
    if (from instanceof Node && !shell.contains(from)) {
      focusBeyond(shell, "previous");
      return;
    }
    focusBeyond(slotGuard(claimedSlotElement(shell.ownerDocument, id), "slot-exit") ?? shell, "next");
  }, [id]);

  const snapshot = controller.getEntrySnapshot(id);
  if (!snapshot) return null;

  return (
    <div
      ref={setRef}
      data-frame-host-entry={id}
      {...snapshot.dataAttributes}
      className="absolute top-0 left-0 flex flex-col overflow-hidden will-change-transform"
    >
      <FrameFocusGuard kind="entry-start" onFocus={onStartGuard} />
      {snapshot.render ? snapshot.render() : null}
      {snapshot.overlay ? (
        <div className="pointer-events-none absolute inset-0 z-float [&>*]:pointer-events-auto">
          {snapshot.overlay}
        </div>
      ) : null}
      <FrameFocusGuard kind="entry-end" onFocus={onEndGuard} />
    </div>
  );
});

/**
 * Registers a portal-mode hosted entry (`id`) and portals `children` into the
 * persistent container inside `<FrameHostLayer>` while preserving the caller's
 * React context tree. Renders `children` inline when outside `<FrameHostProvider>`.
 */
export function HostedFramePortal({
  id,
  busy = false,
  onEvict,
  children,
}: {
  id: FrameHostId;
  busy?: boolean;
  onEvict?: (id: FrameHostId) => void;
  children: ReactNode;
}) {
  const controller = useFrameHost();
  const entry = useMemo(
    () => (controller ? { id, busy, onEvict } : null),
    [busy, controller, id, onEvict],
  );
  const container = useHostedFrame(entry);
  if (!controller) return <>{children}</>;
  return container ? createPortal(children, container) : null;
}

/**
 * What a clipped column (#189 rule 2: rowSeams `data-clipped`, index.css) cuts off the slot: the slot keeps the
 * content's minimum width against the column's start edge and the column clips the rest. Null when nothing is cut.
 * Measured against the column's own box, which is where its panel's clip falls (index.css `[data-clipped] :has(>
 * [data-slot="panel-header"])` fills the column). markClipped writes the column's style, so the row's
 * MutationObserver (FrameHostLayer) remeasures when a column starts or stops clipping without the slot moving.
 */
function clippedColumnCut(slot: HTMLElement, slotRect: DOMRect): { left: number; right: number } | null {
  const column = slot.closest("[data-clipped]");
  if (!column) return null;
  const columnRect = column.getBoundingClientRect();
  const left = Math.max(0, columnRect.left - slotRect.left);
  const right = Math.max(0, slotRect.right - columnRect.right);
  return left > 0 || right > 0 ? { left, right } : null;
}

export interface FrameSlotProps {
  /** Stable hosted frame id. */
  id: FrameHostId;
  /** False when the slot is hidden, occluded by a covering panel, or in a background tab. */
  visible?: boolean;
  /** False when the frame should not receive pointer events (e.g. during a drag or inert state). */
  interactive?: boolean;
  /** Stacking tier inside the workspace row. Defaults to `"base"`. */
  layer?: FrameHostLayerTier;
  /** Optional human-readable location label exposed to other slots via `claimedElsewhere`. */
  label?: string;
  /** Optional overlay rendered inside the hosted box above the iframe. */
  overlay?: ReactNode;
  /** Rendered inside this slot when another slot currently holds `id`. */
  renderClaimedElsewhere?: (info: { claim: () => void; claimedByLabel?: string }) => ReactNode;
  className?: string;
  "data-testid"?: string;
}

/**
 * Lightweight geometric anchor placed inside any panel/tab body. Reports its
 * rect relative to `<FrameHostLayer>` synchronously on layout/resize and
 * coalesced on scroll, without ever moving or remounting the hosted iframe.
 */
export function FrameSlot({
  id,
  visible = true,
  interactive = true,
  layer = "base",
  label,
  overlay,
  renderClaimedElsewhere,
  className,
  "data-testid": testId,
}: FrameSlotProps) {
  const controller = useFrameHost();
  const slotId = useId();
  const slotRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef({ visible, interactive, layer, label, overlay });

  const claimState = useSyncExternalStore(
    useCallback(
      (onStoreChange) => (controller ? controller.subscribeSlotClaims(id, onStoreChange) : () => {}),
      [controller, id],
    ),
    () => {
      if (!controller) return NOT_CLAIMED_ELSEWHERE;
      const state = controller.getSlotClaimState(id, slotId);
      return state.claimedElsewhere ? `${state.claimedByLabel ?? ""}` : NOT_CLAIMED_ELSEWHERE;
    },
    () => NOT_CLAIMED_ELSEWHERE,
  );
  const claimedElsewhere = claimState !== NOT_CLAIMED_ELSEWHERE;
  const claimedByLabel = claimedElsewhere && claimState.length > 0 ? claimState : undefined;

  const claim = useCallback(() => {
    controller?.claimSlot(id, slotId);
  }, [controller, id, slotId]);

  const measureAndReport = useCallback(() => {
    if (!controller) return;
    const el = slotRef.current;
    if (!el) return;
    const slotRect = el.getBoundingClientRect();
    const layerEl = controller.getLayerElement();
    const layerRect = layerEl?.getBoundingClientRect();
    const { visible: v, interactive: i, layer: l, label: lbl, overlay: ov } = propsRef.current;
    const cssVisible = isElementVisuallyVisible(el);
    const clip = clippedColumnCut(el, slotRect);
    controller.registerSlot(id, slotId, {
      rect: {
        left: layerRect ? slotRect.left - layerRect.left : slotRect.left,
        top: layerRect ? slotRect.top - layerRect.top : slotRect.top,
        width: slotRect.width,
        height: slotRect.height,
        ...(clip ? { clip } : {}),
      },
      viewportRect: {
        left: slotRect.left,
        top: slotRect.top,
        right: slotRect.right,
        bottom: slotRect.bottom,
        width: slotRect.width,
        height: slotRect.height,
      },
      visible: v && cssVisible,
      interactive: i,
      layer: l,
      label: lbl,
      overlay: ov,
    });
  }, [controller, id, slotId]);

  useLayoutEffect(() => {
    propsRef.current = { visible, interactive, layer, label, overlay };
    measureAndReport();
  }, [measureAndReport, visible, interactive, layer, label, overlay]);

  useLayoutEffect(() => {
    if (!controller) return;
    const el = slotRef.current;
    if (!el) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measureAndReport();
      });
    };

    measureAndReport();

    const RO = resizeObserverOf(el);
    const resizeObserver = RO ? new RO(measureAndReport) : null;
    resizeObserver?.observe(el);
    let observedLayer = controller.getLayerElement();
    if (observedLayer) resizeObserver?.observe(observedLayer);
    const unsubLayer = controller.subscribeLayerElement(() => {
      const nextLayer = controller.getLayerElement();
      if (observedLayer && observedLayer !== nextLayer) {
        resizeObserver?.unobserve(observedLayer);
      }
      observedLayer = nextLayer;
      if (observedLayer) resizeObserver?.observe(observedLayer);
      measureAndReport();
    });
    const unsubRemeasure = controller.registerRemeasure(measureAndReport);

    const win = el.ownerDocument?.defaultView ?? window;
    win.addEventListener("resize", measureAndReport);
    win.addEventListener("scroll", schedule, true);

    return () => {
      unsubLayer();
      unsubRemeasure();
      resizeObserver?.disconnect();
      win.removeEventListener("resize", measureAndReport);
      win.removeEventListener("scroll", schedule, true);
      if (rafId) cancelAnimationFrame(rafId);
      controller.unregisterSlot(id, slotId);
    };
  }, [controller, id, measureAndReport, slotId]);

  // Keyboard Tab order (frameHostFocus.ts): the hosted entry is reached here, at the slot's place in the document.
  // Tab onto the enter guard goes to the entry's first tabbable, Shift+Tab onto the exit guard to its last; an entry
  // with none (hidden, inert, nothing focusable) is passed by in the same direction.
  const onEnterGuard = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    const container = controller?.getFrameContainer(id) ?? null;
    const first = container ? entryTabbables(container)[0] : undefined;
    if (first) {
      first.focus({ preventScroll: true });
      return;
    }
    focusBeyond(slotGuard(slotRef.current, "slot-exit") ?? event.currentTarget, "next");
  }, [controller, id]);
  const onExitGuard = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    const container = controller?.getFrameContainer(id) ?? null;
    const last = container ? entryTabbables(container).at(-1) : undefined;
    if (last) {
      last.focus({ preventScroll: true });
      return;
    }
    focusBeyond(slotGuard(slotRef.current, "slot-enter") ?? event.currentTarget, "previous");
  }, [controller, id]);
  const guarded = controller !== null && !claimedElsewhere;

  return (
    <div
      ref={slotRef}
      data-frame-slot={id}
      data-frame-slot-claimed-elsewhere={claimedElsewhere ? "true" : undefined}
      data-testid={testId}
      className={className}
    >
      {guarded ? <FrameFocusGuard kind="slot-enter" onFocus={onEnterGuard} /> : null}
      {claimedElsewhere && renderClaimedElsewhere ? renderClaimedElsewhere({ claim, claimedByLabel }) : null}
      {guarded ? <FrameFocusGuard kind="slot-exit" onFocus={onExitGuard} /> : null}
    </div>
  );
}
