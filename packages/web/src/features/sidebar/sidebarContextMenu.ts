import type { PopupAnchorTarget } from "../../components/ui/popupAnchor";
import type { SidebarSortSection } from "./sections/sidebarSortSections";
import type { LONG_PRESS_OWNER_PROPS } from "../../lib/longPressOwner";

export interface CtxMenu {
  anchor: PopupAnchorTarget;
  /** `lounge`: an Agent Lounge row; `id` is the Lounge's channel id. */
  type: "channel" | "agent" | "human" | "dm" | "lounge";
  id: string;
  /** The row the menu was opened on, as its drag id (`data-sidebar-drag-item`): what multi-select starts from. */
  rowKey?: string | null;
}

/** The button of the row `rowKey` (its checkbox while the sidebar is selecting) in the sidebar's list. */
export function sidebarRowButton(root: ParentNode | null | undefined, rowKey: string | null): HTMLElement | null {
  if (!root || rowKey === null) return null;
  for (const row of root.querySelectorAll<HTMLElement>("[data-sidebar-drag-item]")) {
    if (row.dataset.sidebarDragItem === rowKey) return row.querySelector<HTMLElement>('[data-slot="sidebar-item"]');
  }
  return null;
}

/** The drag id of the sidebar row `target` is in or is; null outside a row. */
export function sidebarRowKeyOf(target: Element | null | undefined): string | null {
  return target?.closest<HTMLElement>("[data-sidebar-drag-item]")?.dataset.sidebarDragItem ?? null;
}

export interface SectionCtxMenu {
  anchor: PopupAnchorTarget;
  section: SidebarSortSection | `custom:${string}`;
}

export interface SidebarSurfaceCtxMenu {
  anchor: PopupAnchorTarget;
}

// Stryker disable all: shared propagation shielding predates the Activity mute action and has separate interaction coverage.
export function stopSidebarContextMenuPropagation(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}
// Stryker restore all

export type SidebarCtxKind = CtxMenu["type"];

// Touch long-press handlers spread onto a sidebar row button.
export type SidebarLongPress = typeof LONG_PRESS_OWNER_PROPS & {
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchCancel: () => void;
};
