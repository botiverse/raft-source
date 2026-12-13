import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useIntl } from "react-intl";
import { DndContext, useDndContext, useDraggable } from "@dnd-kit/core";
import type { Announcements, DragMoveEvent, DragStartEvent } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { DRAG_LIFT_Z_INDEX, DragLift, DragRefusalHint, keepGrabInside, PaneDropOverlay, paneDropArea, useDragSensors } from "@botiverse/raft-ui/wip";
import { FileText, Globe, ListTodo, Paperclip } from "lucide-react";

import { suspendFramePointers } from "../../components/layout/frameHost";
import type { MessageId } from "../../i18n/messages";
import { asTabId } from "../tabId";
import type { PaneObjectKind } from "../openObject";
import { focusTab, keepFocusThrough } from "./keepFocus";
import { messageObjectSourceAt } from "./messageObjectSource";
import { draggedObjectTabKey } from "./routeOpen";
import { dropTargetAt, useShellDrag } from "./shellDropTarget";
import type { DraggedObject, DropTarget } from "./shellDropTarget";
import { dropWorkspaceObject, moveWorkspaceTab, tabOfKey, useWorkspaceTabsStore } from "./tabsStore";
import type { DropRefusal } from "./tabsStore";

/**
 * Dragging a tab (raft-design tabs-and-panes.md, Dragging; raft-ui PaneDropOverlay and TabBar `insertAt`), with
 * raft-ui's one sensor set: a mouse picks a tab up after 6px, a finger after a 500ms hold then a move (a hold lifted
 * without moving is the tab's menu, Tab's own; a move first is a scroll); Escape puts it back and reaches nothing
 * else. The keyboard's path is the tab's menu (Move to another pane), so the keyboard sensor is off.
 *
 * Where it lands is read from the pointer, in client px, each move (`dropTargetAt`):
 * - onto a pane's tab bar: a line between its tabs, where it lands (in its own bar, a reorder);
 * - onto a pane: within 25% of an edge (the tab bar included), that half shaded, a split there; else the whole pane,
 *   moved there ("Move to this pane"; an object from a message not open yet: "Open in this pane");
 * - onto the conversation or the thread column: its right half, a new pane right of the conversation;
 * - a place that won't take it (a fifth column; anything but the maximized pane while one is) isn't shaded: the
 *   refusal hint by the pointer says why;
 * - a place that would leave it where it is (its own pane's middle; its own pane's edges, or the conversation from
 *   the first column, as its pane's only tab) shows nothing, and a release there puts it back.
 * A drop moves the tab with the store's `moveWorkspaceTab`, the one handler the tab's menu uses too.
 *
 * An object in a message (#proj-workspace:#486: a link, a link preview card's link, an Artifact card, an Artifact's
 * link or chip, a task chip, a task row under the message; #487: a file's card, an image; messageObjectSource.ts) is dragged the same way, in this same DndContext, with the
 * same sensor, shade, refusal hint and lifted copy (DragLift: Raft Desktop keeps its pages still under
 * `[data-slot=drag-lift]`). A press on one, with a mouse, plain (no modifier key), not on text already
 * selected, where a plain click would open it as a tab here (routeOpen's rules), arms a hidden stand-in draggable
 * laid over it (MessageObjectPickUp); it picks up after the same 6px, and a shorter move leaves the press to the
 * message (the click still opens as today). The drop lands at the same places with `dropWorkspaceObject`: one tab
 * per object, so an object already open goes to its tab. Not by touch or pen: a hold in a message is its menu, and
 * an armed press holds the browser's `contextmenu` back until it ends (dnd-kit's sensor). It holds `dragstart` back
 * too: a plain press on a link no longer drags it out of the window natively; one with a modifier key still does.
 */

const REFUSAL: Record<DropRefusal, MessageId> = {
  columns: "workspace.tabs.drop.refusedColumns",
  maximized: "workspace.tabs.drop.refusedMaximized",
  // Not reached by a drag: a split of its own pane as its only tab is a place that changes nothing (dropTargetAt
  // gives no target there); kept so the map covers every refusal `dropRefusal` gives the menu and the store.
  alone: "workspace.tabs.drop.refusedAlone",
};

/** The stand-in draggable an object in a message is picked up through (MessageObjectPickUp). */
const OBJECT_DRAG_ID = "workspace-object-drag";

/**
 * The name of the object picked up last: the drag's end and cancel are announced after the drag's state is cleared
 * (dnd-kit tells its monitors after onDragEnd), so the name is kept here from its start.
 */
let objectName = "";

/** What a screen reader hears it called in the drag's announcements: a tab's published title, an object's name. */
function draggedName(id: string): string {
  if (id === OBJECT_DRAG_ID) return objectName;
  const label = useWorkspaceTabsStore.getState().published[asTabId(id)]?.label;
  return label?.title ?? "";
}

/** The shell's drag: wraps the whole shell (every tab is a draggable; an object from a message too), and draws where it will land. */
export function ShellDrag({ children }: { children: ReactNode }) {
  const { formatMessage } = useIntl();
  const sensors = useDragSensors({ keyboard: false });
  const start = useRef<{ x: number; y: number } | null>(null);
  // The object a press in a message armed (MessageObjectPickUp), taken up when the stand-in is picked up.
  const armed = useRef<DraggedObject | null>(null);
  // The stand-in itself: on a drop it is laid over where the object lands, so the copy glides there, not back.
  const standIn = useRef<HTMLDivElement | null>(null);
  const setStandIn = useCallback((element: HTMLDivElement | null) => {
    standIn.current = element;
  }, []);
  const dragging = useShellDrag((s) => s.tabId !== null || s.object !== null);
  // Frames laid over the panes don't take the pointer while a tab is dragged over them.
  useEffect(() => (dragging ? suspendFramePointers() : undefined), [dragging]);

  const onDragStart = useCallback(({ active, activatorEvent }: DragStartEvent) => {
    start.current = getEventCoordinates(activatorEvent);
    if (active.id !== OBJECT_DRAG_ID) {
      useShellDrag.setState({ tabId: asTabId(String(active.id)), object: null, target: null });
      return;
    }
    const object = armed.current;
    armed.current = null;
    if (!object) return;
    objectName = object.source.title;
    swallowClickEndingPress(document);
    // One tab per object: where it is already open in the anchor on screen, the drop goes to that tab.
    const state = useWorkspaceTabsStore.getState();
    useShellDrag.setState({ tabId: state.anchor ? tabOfKey(state, state.anchor, object.key) : null, object, target: null });
  }, []);
  const onDragMove = useCallback(({ delta }: DragMoveEvent) => {
    const { tabId, object } = useShellDrag.getState();
    if ((!tabId && !object) || !start.current) return;
    const subject = object ? { existing: tabId } : tabId!;
    useShellDrag.setState({ target: dropTargetAt(useWorkspaceTabsStore.getState(), subject, start.current.x + delta.x, start.current.y + delta.y) });
  }, []);
  const onDragEnd = useCallback(() => {
    const { tabId, object, target } = useShellDrag.getState();
    useShellDrag.setState({ tabId: null, object: null, target: null });
    if (!target || target.refusal) return;
    const drop = target.drop;
    if (object) {
      const landing = landingBox(target);
      if (standIn.current && landing) layOver(standIn.current, landing);
      const land = () => {
        dropWorkspaceObject(object.source.ref, object.key, drop);
      };
      if (object.source.around) object.source.around(land);
      else land();
      return;
    }
    if (!tabId) return;
    keepFocusThrough(() => {
      moveWorkspaceTab(tabId, drop);
    }, { tabId });
  }, []);
  const onDragCancel = useCallback(() => {
    const { tabId, object } = useShellDrag.getState();
    armed.current = null;
    useShellDrag.setState({ tabId: null, object: null, target: null });
    if (!object) focusTab(tabId);
  }, []);

  const accessibility = useMemo(() => {
    const announcements: Announcements = {
      onDragStart: ({ active }) => formatMessage({ id: "workspace.tabs.drag.picked" }, { name: draggedName(String(active.id)) }),
      onDragOver: () => undefined,
      onDragMove: () => undefined,
      onDragEnd: ({ active }) => formatMessage({ id: "workspace.tabs.drag.dropped" }, { name: draggedName(String(active.id)) }),
      onDragCancel: ({ active }) => formatMessage({ id: "workspace.tabs.drag.cancelled" }, { name: draggedName(String(active.id)) }),
    };
    return { announcements, screenReaderInstructions: { draggable: formatMessage({ id: "workspace.tabs.drag.instructions" }) } };
  }, [formatMessage]);

  return (
    <DndContext sensors={sensors} autoScroll={false} accessibility={accessibility} onDragStart={onDragStart} onDragMove={onDragMove} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
      {children}
      <MessageObjectPickUp armed={armed} onStandIn={setStandIn} />
      <ShellDropHint />
      <ShellDragLift />
    </DndContext>
  );
}

/**
 * Once an object is picked up, the click that ends its press opens nothing: not the message's handler (dnd-kit stops
 * its propagation only while the drag lasts, not after an Escape) and not the link's own address (a release back on
 * the link, or after an Escape, would follow its `href`: a new browser tab, or the Artifact's page in this one).
 */
function swallowClickEndingPress(doc: Document): void {
  // Gone with the first click (the one that ends the press: a browser sends it right after the release), or, where no
  // click came (released over a page laid over the panes, the pressed element gone), with the next press or, once the
  // press has ended, the next key: never a later, unrelated click, a keyboard's (Enter, Space) included. An Escape
  // while still held keeps it: the click of that press's release is swallowed too.
  function release() {
    doc.removeEventListener("click", swallow, true);
    doc.removeEventListener("pointerdown", release, true);
    doc.removeEventListener("pointerup", ended, true);
    doc.removeEventListener("pointercancel", ended, true);
    doc.removeEventListener("keydown", release, true);
  }
  function ended() {
    doc.addEventListener("keydown", release, true);
  }
  function swallow(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    release();
  }
  doc.addEventListener("click", swallow, true);
  doc.addEventListener("pointerdown", release, true);
  doc.addEventListener("pointerup", ended, true);
  doc.addEventListener("pointercancel", ended, true);
}

/** Where a dropped object lands, in client px: the shaded area, or at a tab bar its line (the bar's end past its tabs). */
function landingBox(target: DropTarget): { left: number; top: number; width: number; height: number } | null {
  if (target.kind === "zone") return paneDropArea(target.rect, target.zone);
  const bar = document.querySelector(`[data-workspace-pane="${target.paneId}"] [data-slot=tab-bar]`);
  if (!bar) return null;
  // The line's group: the bar's own tabs, or (in a narrow window) the merged column's after its divider.
  const merged = target.mergedIndex !== null;
  const index = target.mergedIndex === null ? target.barIndex : target.mergedIndex;
  const slots = [...bar.querySelectorAll<HTMLElement>("[data-slot=tab]:not([data-squeezed])")].filter((slot) => slot.style.display !== "none" && slot.hasAttribute("data-merged") === merged);
  const box = bar.getBoundingClientRect();
  const at = slots[index]?.getBoundingClientRect().left ?? slots.at(-1)?.getBoundingClientRect().right ?? box.left;
  return { left: at, top: box.top, width: 1, height: box.height };
}

/** Lays the stand-in over `box` (client px): where the lifted copy starts, and where it glides on a drop. */
function layOver(stand: HTMLElement, box: { left: number; top: number; width: number; height: number }): void {
  Object.assign(stand.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
}

/** What a press arms, or null where it is the message's or the browser's (see ShellDrag). */
function objectPressedAt(event: PointerEvent): (DraggedObject & { element: HTMLElement }) | null {
  if (event.pointerType !== "mouse" || !event.isPrimary || event.button !== 0 || event.defaultPrevented) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const found = messageObjectSourceAt(event.target);
  if (!found) return null;
  // A press on text already selected is the browser's (dragging the selection, or a new one).
  const selection = found.element.ownerDocument.getSelection();
  if (selection && !selection.isCollapsed && selection.containsNode(found.element, true)) return null;
  const key = draggedObjectTabKey(found.source.ref);
  return key ? { element: found.element, source: found.source, key } : null;
}

/**
 * The stand-in an object in a message is dragged through: a draggable of this DndContext, out of sight and
 * pointer-free. A press on an object in a message (objectPressedAt; heard on the document before the message's own
 * handlers, which still run) lays it over the object, so the lifted copy starts there, and hands the press to its
 * sensor as a press on it: the sensor then decides as for a tab (6px, Escape; a shorter move and the click are the
 * message's).
 */
function MessageObjectPickUp({ armed, onStandIn }: { armed: RefObject<DraggedObject | null>; onStandIn: (element: HTMLDivElement | null) => void }) {
  const { setNodeRef, listeners } = useDraggable({ id: OBJECT_DRAG_ID });
  const node = useRef<HTMLDivElement | null>(null);
  const press = useRef(listeners?.onPointerDown);
  useLayoutEffect(() => {
    press.current = listeners?.onPointerDown;
  });
  const ref = useCallback((element: HTMLDivElement | null) => {
    node.current = element;
    setNodeRef(element);
    onStandIn(element);
  }, [onStandIn, setNodeRef]);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const stand = node.current;
      const handle = press.current;
      if (!stand || !handle) return;
      const pressed = objectPressedAt(event);
      if (!pressed) return;
      layOver(stand, pressed.element.getBoundingClientRect());
      armed.current = { source: pressed.source, key: pressed.key };
      // dnd-kit's listeners take React's event; its pointer sensors read only the native one (`nativeEvent`).
      handle({ nativeEvent: event } as ReactPointerEvent);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [armed]);
  // In the body, as the lifted copy: laid out in client px, it must not be inside a box that holds `fixed` children
  // (the conversation's row is a size container, which does), or the copy would start away from the hand.
  return createPortal(<div ref={ref} aria-hidden className="pointer-events-none fixed opacity-0" data-testid="workspace-object-drag-stand-in" />, document.body);
}

/**
 * The shade where it will land (PaneDropOverlay), or the refusal hint; a tab bar draws its own line (ShellPane). A
 * pane's middle moves a tab there, and an object already open (its tab, onDragStart); an object from a message not
 * open yet opens there.
 */
function ShellDropHint() {
  const { formatMessage } = useIntl();
  const target = useShellDrag((s) => s.target);
  const opens = useShellDrag((s) => s.object !== null && s.tabId === null);
  const messages = useMemo(() => ({
    top: formatMessage({ id: "workspace.tabs.drop.top" }),
    bottom: formatMessage({ id: "workspace.tabs.drop.bottom" }),
    left: formatMessage({ id: "workspace.tabs.drop.left" }),
    right: formatMessage({ id: "workspace.tabs.drop.right" }),
    center: opens ? formatMessage({ id: "workspace.tabs.drop.centerOpen" }) : formatMessage({ id: "workspace.tabs.drop.center" }),
  }), [formatMessage, opens]);
  if (!target) return null;
  if (target.refusal) return <DragRefusalHint data-testid="workspace-drop-refused">{formatMessage({ id: REFUSAL[target.refusal] })}</DragRefusalHint>;
  if (target.kind !== "zone") return null;
  return (
    <PaneDropOverlay
      rect={target.rect}
      zone={target.zone}
      label={target.conversation ? formatMessage({ id: "workspace.tabs.drop.conversation" }) : undefined}
      messages={messages}
      data-testid="workspace-drop-overlay"
    />
  );
}

const OBJECT_ICONS: Partial<Record<PaneObjectKind, ReactNode>> = {
  page: <Globe aria-hidden />,
  artifact: <FileText aria-hidden />,
  task: <ListTodo aria-hidden />,
  file: <Paperclip aria-hidden />,
};

/** An object's copy (at most 240px) stays under the hand however wide the object it came from (a card). */
const OBJECT_LIFT_MODIFIERS = [keepGrabInside(240)];

/**
 * The copy is drawn one above `z-drag`: the shade (PaneDropOverlay) and the refusal hint are `z-drag` in the body
 * too, and portaled there only once the hand is over a place, so after the copy's own portal: at the same z-index the
 * shade, an opaque fill, would be painted over the copy, which then vanished over every pane (and the conversation's
 * shaded half), a tab's and an object's alike. The refusal hint keeps clear of the copy (DragRefusalHint).
 */
const SHELL_LIFT_Z_INDEX = DRAG_LIFT_Z_INDEX + 1;

/** What the hand holds: the tab's icon and title (an object's kind and name), at most 240px. */
function ShellDragLift() {
  const { active } = useDndContext();
  const tabId = active && active.id !== OBJECT_DRAG_ID ? asTabId(String(active.id)) : null;
  const tabLabel = useWorkspaceTabsStore((s) => (tabId ? s.published[tabId]?.label : undefined));
  const object = useShellDrag((s) => (active?.id === OBJECT_DRAG_ID ? s.object : null));
  const label = object ? { icon: OBJECT_ICONS[object.source.ref.kind], title: object.source.title } : tabLabel;
  return (
    <DragLift container={document.body} zIndex={SHELL_LIFT_Z_INDEX} autoScroll={false} modifiers={object ? OBJECT_LIFT_MODIFIERS : undefined} className="inline-flex size-auto h-8 max-w-60 items-center gap-1.5 px-2.5">
      {label ? (
        <>
          <span className="flex shrink-0 [&_svg]:size-4">{label.icon}</span>
          <span className="truncate text-subhead text-foreground">{label.title}</span>
        </>
      ) : null}
    </DragLift>
  );
}
