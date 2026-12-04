import { hasSidebarPinnedRef, removeSidebarPinnedRef, sidebarPinnedRefKey, upsertSidebarPinnedRef } from "../utils/sidebarPinnedRefs";
import type { SidebarPinnedRef } from "../utils/sidebarPinnedRefs";

export type SidebarSectionItemKind = "channel" | "agent";

export interface SidebarCustomSection {
  id: string;
  name: string;
  emoji: string | null;
  sortMode: "manual" | "recent" | "az";
}

export interface SidebarSectionPlacement {
  kind: SidebarSectionItemKind;
  id: string;
  sectionId: string;
  position: number;
}

export const SIDEBAR_SYSTEM_SECTION_IDS = [
  "system:pinned",
  "system:joint",
  "system:channels",
  "system:dms",
] as const;

export function normalizeSidebarCustomSections(value: unknown): SidebarCustomSection[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is SidebarCustomSection => {
    if (!item || typeof item !== "object") return false;
    const section = item as Record<string, unknown>;
    return typeof section.id === "string"
      && typeof section.name === "string"
      && (section.emoji === null || typeof section.emoji === "string")
      && (section.sortMode === "manual" || section.sortMode === "recent" || section.sortMode === "az");
  });
}

export function normalizeSidebarSectionPlacements(value: unknown): SidebarSectionPlacement[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is SidebarSectionPlacement => {
    if (!item || typeof item !== "object") return false;
    const placement = item as Record<string, unknown>;
    return (placement.kind === "channel" || placement.kind === "agent")
      && typeof placement.id === "string"
      && typeof placement.sectionId === "string"
      && typeof placement.position === "number";
  });
}

export function normalizeSidebarSectionOrder(value: unknown, sections: SidebarCustomSection[]): string[] {
  const customIds = new Set(sections.map((section) => section.id));
  const allowedIds = new Set<string>([...SIDEBAR_SYSTEM_SECTION_IDS, ...customIds]);
  const input = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of [...input, ...SIDEBAR_SYSTEM_SECTION_IDS, ...sections.map((section) => section.id)]) {
    if (!allowedIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
  }
  return orderedIds;
}

export function reorderSidebarSectionOrder(order: string[], activeId: string, overId: string): string[] {
  const oldIndex = order.indexOf(activeId);
  const newIndex = order.indexOf(overId);
  if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) return order;
  const next = [...order];
  const [active] = next.splice(oldIndex, 1);
  next.splice(newIndex, 0, active);
  return next;
}

export function sidebarSectionItemKey(kind: SidebarSectionItemKind, id: string): string {
  return `${kind}:${id}`;
}

export function moveSidebarItemToCustomSection(
  placements: SidebarSectionPlacement[],
  item: Pick<SidebarSectionPlacement, "kind" | "id">,
  sectionId: string,
): SidebarSectionPlacement[] {
  return moveSidebarItemToCustomSectionAtPosition(
    placements,
    item,
    sectionId,
    Number.POSITIVE_INFINITY,
  );
}

export function moveSidebarItemToCustomSectionAtPosition(
  placements: SidebarSectionPlacement[],
  item: Pick<SidebarSectionPlacement, "kind" | "id">,
  sectionId: string,
  requestedPosition: number,
): SidebarSectionPlacement[] {
  const itemKey = sidebarSectionItemKey(item.kind, item.id);
  const withoutItem = placements.filter((placement) => sidebarSectionItemKey(placement.kind, placement.id) !== itemKey);
  const destination = withoutItem
    .filter((placement) => placement.sectionId === sectionId)
    .sort((a, b) => a.position - b.position);
  const position = Math.max(0, Math.min(Math.trunc(requestedPosition), destination.length));
  destination.splice(position, 0, { ...item, sectionId, position });
  const reindexedDestination = destination.map((placement, index) => ({ ...placement, position: index }));
  return [
    ...withoutItem.filter((placement) => placement.sectionId !== sectionId),
    ...reindexedDestination,
  ];
}

export function removeSidebarItemPlacement(
  placements: SidebarSectionPlacement[],
  item: Pick<SidebarSectionPlacement, "kind" | "id">,
): SidebarSectionPlacement[] {
  const itemKey = sidebarSectionItemKey(item.kind, item.id);
  if (!placements.some((placement) => sidebarSectionItemKey(placement.kind, placement.id) === itemKey)) {
    return placements;
  }
  return placements.filter((placement) => sidebarSectionItemKey(placement.kind, placement.id) !== itemKey);
}

// ---------------------------------------------------------------------------
// Placement moves shared by the sidebar (row menu, drag and drop, section
// dialogs) and channel settings › Move to section. Pinned is the system
// section `system:pinned` (a pinned ref); a custom section is a placement.
// Each returns the sidebar-order fields to write.
// ---------------------------------------------------------------------------

export interface SidebarPlacementState {
  pinned: SidebarPinnedRef[];
  sectionPlacements: SidebarSectionPlacement[];
}

export interface SidebarSectionsState extends SidebarPlacementState {
  customSections: SidebarCustomSection[];
  sectionOrder: string[];
}

type SidebarItem = Pick<SidebarSectionPlacement, "kind" | "id">;

/** Pin the item and take it out of any custom section. */
export function sidebarMoveToPinnedUpdate(state: SidebarPlacementState, item: SidebarItem, ref: SidebarPinnedRef): SidebarPlacementState {
  return {
    sectionPlacements: removeSidebarItemPlacement(state.sectionPlacements, item),
    pinned: hasSidebarPinnedRef(state.pinned, ref) ? state.pinned : upsertSidebarPinnedRef(state.pinned, ref),
  };
}

/** Place the item last in a custom section and unpin it (`ref`, when it can be pinned). */
export function sidebarMoveToCustomSectionUpdate(
  state: SidebarPlacementState,
  item: SidebarItem,
  sectionId: string,
  ref: SidebarPinnedRef | null,
): SidebarPlacementState {
  return {
    sectionPlacements: moveSidebarItemToCustomSection(state.sectionPlacements, item, sectionId),
    pinned: ref ? removeSidebarPinnedRef(state.pinned, ref) : state.pinned,
  };
}

/**
 * Back to the item's home section: drop its placement and its pin, writing
 * only what changes. Empty when it is already home.
 */
export function sidebarMoveToHomeUpdate(
  state: SidebarPlacementState,
  item: SidebarItem,
  ref: SidebarPinnedRef | null,
): Partial<SidebarPlacementState> {
  const sectionPlacements = removeSidebarItemPlacement(state.sectionPlacements, item);
  return {
    ...(sectionPlacements === state.sectionPlacements ? {} : { sectionPlacements }),
    ...(ref && hasSidebarPinnedRef(state.pinned, ref) ? { pinned: removeSidebarPinnedRef(state.pinned, ref) } : {}),
  };
}

/**
 * Add a custom section, before `insertBefore` (a sectionOrder key) or last,
 * optionally with `moveItem` placed in it and unpinned.
 */
export function sidebarCreateSectionUpdate(
  state: SidebarSectionsState,
  section: SidebarCustomSection,
  { insertBefore, moveItem, moveItemRef = null }: { insertBefore?: string; moveItem?: SidebarItem; moveItemRef?: SidebarPinnedRef | null } = {},
): SidebarSectionsState {
  const { sectionOrder } = state;
  const insertAt = insertBefore ? sectionOrder.indexOf(insertBefore) : -1;
  const nextSectionOrder = insertAt >= 0
    ? [...sectionOrder.slice(0, insertAt), section.id, ...sectionOrder.slice(insertAt)]
    : [...sectionOrder, section.id];
  return {
    customSections: [...state.customSections, section],
    sectionOrder: nextSectionOrder,
    sectionPlacements: moveItem
      ? moveSidebarItemToCustomSection(state.sectionPlacements, moveItem, section.id)
      : state.sectionPlacements,
    pinned: moveItemRef ? removeSidebarPinnedRef(state.pinned, moveItemRef) : state.pinned,
  };
}

/**
 * The section an item is shown in, as a sectionOrder key. Pinned wins over a
 * placement, as the sidebar renders it (a pinned item is skipped in its
 * custom section); a placement in a deleted section counts as home.
 */
export function sidebarItemSectionKey({
  pinned,
  placementSectionId,
  customSections,
  homeKey,
}: {
  pinned: boolean;
  placementSectionId: string | null;
  customSections: SidebarCustomSection[];
  homeKey: string;
}): string {
  if (pinned) return "system:pinned";
  if (placementSectionId && customSections.some((section) => section.id === placementSectionId)) return placementSectionId;
  return homeKey;
}

// ---------------------------------------------------------------------------
// Moving several items at once (the sidebar's multi-select mode): one write
// for the whole selection, and what it takes to put each item back.
// ---------------------------------------------------------------------------

export type SidebarBulkMoveTarget =
  /** Each item's own home section (Channels, External or Direct messages). */
  | { kind: "home" }
  | { kind: "pinned" }
  | { kind: "custom"; sectionId: string };

export interface SidebarBulkMoveEntry {
  /** The row's key, for the caller to tell entries apart. */
  key: string;
  /** What a custom section places; null for a row no custom section takes (an Agent Lounge). */
  item: SidebarItem | null;
  /** The row's pin; null when it can't be pinned. */
  ref: SidebarPinnedRef | null;
  /** A DM's legacy `channel:<dm id>` pin, dropped by any move as the single-row move drops it. */
  staleRef?: SidebarPinnedRef | null;
}

/** Where one moved item was: its custom-section placement and its place in Pinned. */
export interface SidebarBulkMoveUndoEntry {
  item: SidebarItem | null;
  ref: SidebarPinnedRef | null;
  placement: { sectionId: string; position: number } | null;
  pinnedIndex: number | null;
}

export interface SidebarBulkMoveResult {
  /** The sidebar-order fields to write; empty when nothing changes. */
  update: Partial<SidebarPlacementState>;
  /** The keys of the entries the move changed, in their order. */
  moved: string[];
  /** The keys of the entries the target can't take. */
  skipped: string[];
  /** One per moved entry: for `sidebarBulkMoveUndoUpdate`. */
  undo: SidebarBulkMoveUndoEntry[];
}

/**
 * Move `entries` (in the order given, the sidebar's) to `target`: into a
 * custom section they are placed last and unpinned, into Pinned they are
 * pinned last and leave their custom section, home drops both. An entry
 * already there is left alone (neither moved nor skipped); one the target
 * can't take is skipped.
 */
export function sidebarBulkMoveUpdate(
  state: SidebarPlacementState,
  entries: readonly SidebarBulkMoveEntry[],
  target: SidebarBulkMoveTarget,
): SidebarBulkMoveResult {
  let placements = state.sectionPlacements;
  let pinned = state.pinned;
  const moved: string[] = [];
  const skipped: string[] = [];
  const undo: SidebarBulkMoveUndoEntry[] = [];
  for (const entry of entries) {
    const { item, ref } = entry;
    const itemKey = item ? sidebarSectionItemKey(item.kind, item.id) : null;
    // Read from the state the move started from: an earlier entry's move re-indexes its section.
    const placement = itemKey === null
      ? null
      : state.sectionPlacements.find((candidate) => sidebarSectionItemKey(candidate.kind, candidate.id) === itemKey) ?? null;
    const pinnedIndex = ref ? state.pinned.findIndex((candidate) => sidebarPinnedRefKey(candidate) === sidebarPinnedRefKey(ref)) : -1;
    const isPinned = pinnedIndex >= 0;
    if (target.kind === "custom" ? !item : target.kind === "pinned" ? !ref : false) {
      skipped.push(entry.key);
      continue;
    }
    let changed = false;
    if (target.kind === "custom") {
      if (item && (isPinned || placement?.sectionId !== target.sectionId)) {
        placements = moveSidebarItemToCustomSection(placements, item, target.sectionId);
        if (ref && isPinned) pinned = removeSidebarPinnedRef(pinned, ref);
        changed = true;
      }
    } else if (target.kind === "pinned") {
      if (ref && !isPinned) {
        pinned = upsertSidebarPinnedRef(pinned, ref);
        if (item) placements = removeSidebarItemPlacement(placements, item);
        changed = true;
      }
    } else if (isPinned || placement) {
      if (item) placements = removeSidebarItemPlacement(placements, item);
      if (ref && isPinned) pinned = removeSidebarPinnedRef(pinned, ref);
      changed = true;
    }
    if (!changed) continue;
    if (entry.staleRef && hasSidebarPinnedRef(pinned, entry.staleRef)) pinned = removeSidebarPinnedRef(pinned, entry.staleRef);
    moved.push(entry.key);
    undo.push({
      item,
      ref,
      // Its rank among its section's items, not the stored position: positions keep gaps (an item moved out
      // leaves one), and Undo puts it back by index.
      placement: placement
        ? {
          sectionId: placement.sectionId,
          position: state.sectionPlacements.filter((candidate) => candidate.sectionId === placement.sectionId && candidate.position < placement.position).length,
        }
        : null,
      pinnedIndex: isPinned ? pinnedIndex : null,
    });
  }
  return {
    update: {
      ...(placements === state.sectionPlacements ? {} : { sectionPlacements: placements }),
      ...(pinned === state.pinned ? {} : { pinned }),
    },
    moved,
    skipped,
    undo,
  };
}

/**
 * Put every moved item back where `undo` says it was, on the sidebar order as
 * it is now (`state`): only those items change, so anything else moved since
 * stays where it is. An item goes back to its place in its custom section and
 * in Pinned, the lowest places first so the others land after them; one that
 * was home loses its placement and its pin.
 */
export function sidebarBulkMoveUndoUpdate(state: SidebarPlacementState, undo: readonly SidebarBulkMoveUndoEntry[]): SidebarPlacementState {
  let placements = state.sectionPlacements;
  let pinned = state.pinned;
  for (const entry of undo) {
    if (entry.item && !entry.placement) placements = removeSidebarItemPlacement(placements, entry.item);
    if (entry.ref && entry.pinnedIndex === null && hasSidebarPinnedRef(pinned, entry.ref)) pinned = removeSidebarPinnedRef(pinned, entry.ref);
  }
  const placed = undo
    .filter((entry): entry is SidebarBulkMoveUndoEntry & { item: SidebarItem; placement: { sectionId: string; position: number } } => !!entry.item && !!entry.placement)
    .sort((a, b) => a.placement.position - b.placement.position);
  for (const entry of placed) {
    placements = moveSidebarItemToCustomSectionAtPosition(placements, entry.item, entry.placement.sectionId, entry.placement.position);
  }
  const repinned = undo
    .filter((entry): entry is SidebarBulkMoveUndoEntry & { ref: SidebarPinnedRef; pinnedIndex: number } => !!entry.ref && entry.pinnedIndex !== null)
    .sort((a, b) => a.pinnedIndex - b.pinnedIndex);
  for (const entry of repinned) {
    const without = removeSidebarPinnedRef(pinned, entry.ref);
    const index = Math.min(entry.pinnedIndex, without.length);
    pinned = [...without.slice(0, index), entry.ref, ...without.slice(index)];
  }
  return { sectionPlacements: placements, pinned };
}
