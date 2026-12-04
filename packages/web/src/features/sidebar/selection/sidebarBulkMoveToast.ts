import type { IntlShape } from "react-intl";
import { showToast } from "../../../components/toastBridge";
import { useServerStore } from "../../../store/serverStore";
import { sidebarBulkMoveUndoUpdate } from "../../../store/sidebarSections";
import type { SidebarBulkMoveResult, SidebarBulkMoveUndoEntry } from "../../../store/sidebarSections";
import { showUndoToast } from "../../settings/administration/showUndoToast";

/**
 * Undo of a bulk move: every moved item goes back where it was, on the sidebar
 * order as it is now, in one write (anything else changed since stays). A
 * section the move created goes too, unless something was put in it meanwhile.
 */
export function undoSidebarBulkMove(undo: readonly SidebarBulkMoveUndoEntry[], createdSectionId: string | null = null): void {
  const { sidebarOrder, updateSidebarOrder } = useServerStore.getState();
  const restored = sidebarBulkMoveUndoUpdate(
    { pinned: sidebarOrder.pinned ?? [], sectionPlacements: sidebarOrder.sectionPlacements ?? [] },
    undo,
  );
  const dropSection = createdSectionId !== null
    && !restored.sectionPlacements.some((placement) => placement.sectionId === createdSectionId);
  void updateSidebarOrder({
    ...restored,
    ...(dropSection
      ? {
        customSections: (sidebarOrder.customSections ?? []).filter((section) => section.id !== createdSectionId),
        sectionOrder: (sidebarOrder.sectionOrder ?? []).filter((id) => id !== createdSectionId),
      }
      : {}),
  });
}

/**
 * What a bulk move did, in a toast: how many rows moved where, how many the
 * target couldn't take, and Undo while something moved (the app's undo toast:
 * once, and only on the server it was made on). Nothing to say when every row
 * was there already.
 */
export function showSidebarBulkMoveToast({
  result,
  sectionLabel,
  serverId,
  formatMessage,
  createdSectionId = null,
}: {
  result: SidebarBulkMoveResult;
  /** The section the rows went to; null: each to its own home section. */
  sectionLabel: string | null;
  serverId: string;
  formatMessage: IntlShape["formatMessage"];
  createdSectionId?: string | null;
}): void {
  const count = result.moved.length;
  const skipped = result.skipped.length;
  if (count === 0 && skipped === 0) return;
  const title = sectionLabel === null
    ? formatMessage({ id: "layout.sidebar.selection.movedHome" }, { count, skipped })
    : formatMessage({ id: "layout.sidebar.selection.moved" }, { count, skipped, section: sectionLabel });
  if (count === 0) {
    showToast({ title, type: "error" });
    return;
  }
  showUndoToast({ title, serverId, formatMessage, undo: () => undoSidebarBulkMove(result.undo, createdSectionId) });
}
