import { createPortal } from "react-dom";
import { useOverlayPortalNode } from "@botiverse/raft-ui";
import { dismissLayerProps } from "./dismissLayer";

/**
 * Invisible click-outside catcher for context menus and drawer overlays.
 *
 * Replaces the recurring pattern:
 *   <div className="fixed inset-0 z-popup" onClick={close} onContextMenu={...} />
 *
 * Used in: MessageItem (message, sender and emoji menus, including the iOS
 * phantom-click shield variant), ThreadsInbox, the Sidebar row, section and
 * surface menus, and SearchChannelContextMenu.
 *
 * Gestures that begin on the backdrop must stay on the backdrop: `touch-none`
 * prevents a swipe intended to dismiss a floating menu from panning the page
 * behind it. This does NOT mutate body styles or own ESC handling — those
 * lifecycle concerns still belong to the parent.
 *
 * It sits on the popup layer (`z-popup`) with the menu it belongs to; what is
 * over what is the DOM order, so render it before the menu (or after it, for a
 * shield that must cover the menu too).
 *
 * Where it goes: where a raft-ui menu opened at the same place goes
 * (raft-ui's useOverlayPortalNode, popover.md "A layer of your own"). Inside a
 * raft-ui overlay (a Dialog: the task dialog's conversation) that is the
 * overlay's portal node, where Base UI puts the nested menu too; a backdrop in
 * the body would come after it in DOM order on the same z-popup (== z-dialog)
 * layer and cover the menu, so no item could be hovered or clicked. Outside
 * any overlay it is the nearest PortalContainerProvider's container (an object
 * window's body; null until it exists, so nothing renders), else the body.
 * Only overlays rendered through raft-ui are seen, not a `@base-ui/react`
 * portal used directly.
 */
export default function DismissBackdrop({
  onDismiss,
  trapContextMenu = false,
  stopPropagation = false,
}: {
  onDismiss: () => void;
  /** If true, also intercepts right-click (prevents native context menu). */
  trapContextMenu?: boolean;
  /** If true, stops propagation instead of calling onDismiss (iOS phantom-click shield). */
  stopPropagation?: boolean;
}) {
  const node = useOverlayPortalNode();
  return node && createPortal(
    <div
      // The dismiss-layer marker: a full-window dismiss layer (task #121).
      data-slot="dismiss-backdrop"
      {...dismissLayerProps}
      className="fixed inset-0 z-popup touch-none"
      onClick={
        stopPropagation
          ? (e) => { e.stopPropagation(); e.preventDefault(); }
          : onDismiss
      }
      onContextMenu={
        trapContextMenu
          ? (e) => { e.preventDefault(); onDismiss(); }
          : undefined
      }
    />,
    node,
  );
}
