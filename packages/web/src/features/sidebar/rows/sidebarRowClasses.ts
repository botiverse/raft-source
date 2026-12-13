// Pure — at module scope so the memoized row leaves below can compute their own
// className from primitive `selected`/`menuOpen` props (no className prop, which
// would change identity every parent render and defeat memoization).
// The row chrome itself (36h, 15/20 500, hover/press overlay, focus ring, the
// yellow "you are here" sticker on `active`, and — with `wrap` — the pinned
// row that grows instead of truncating) is raft-ui SidebarItem's; these
// classes only add the menu-open look while the row's context menu is open
// (the phone tap-target sizing is SidebarItem's own). The row is a list cell:
// a menu open is `fill-cell-hover` on its inset shape, never a fill on the
// whole row (raft-design patterns/lists.md). The menu here is the app's own,
// so the row has no `data-popup-open` for raft-ui to read.
// Stryker disable all: row class-token variants are visual-equivalent under the DOM oracle; wrap/unread behavior is pinned by focused Sidebar DOM tests.
// `checked`: ticked in multi-select mode. A ticked row takes the cell's selected
// fill (`fill-cell-selected`), never the yellow sticker: yellow is "you are
// here", and the current conversation keeps it while ticked.
export function sidebarItemClass(selected: boolean, menuOpen = false, checked = false) {
  return `w-full ${!selected && checked ? "before:bg-fill-cell-selected" : !selected && menuOpen ? "before:bg-fill-cell-hover" : ""}`;
}
// Stryker restore all

// The right-hand column: one badge, or the draft mark + the agent meta. Capped
// at 58% of the row (DS `rf-srow__meta--live`) so a long activity sentence
// never pushes the name out.
//
// An agent's status there (SIDEBAR_AGENT_STATUS_META_CLASS: "Verify account",
// "Sign-in needed") gives way before the agent's name (Kirby, #triage:#710):
// the column shrinks first, down to 40px, and the
// status ends in an ellipsis (the sentence is its tooltip); the name takes
// its own width (SIDEBAR_ROW_CONTENT_CLASS) and the description only what is
// left. The avatar's status dot is outside both and always stays. Flex
// shrinks in proportion to shrink x width, so even 999 to 1 took a fraction
// of a pixel from the name, enough for its ellipsis: the column's weight is
// a million, which leaves the name less than the layout's 1/64px unit.
export const SIDEBAR_ROW_TRAILING_CLASS = "flex min-w-0 max-w-[58%] flex-initial items-center gap-1.5 has-[[data-sidebar-agent-status]]:min-w-10 has-[[data-sidebar-agent-status]]:shrink-[1000000]";
// Beside the meta (no count or dot), the row's marks (the browser in use, the
// @, the draft pencil) are a column of their own that never shrinks, so the
// status's floor is the status's alone and the marks never overflow the row
// (#710 review). 8px from the meta by the row's gap, less 2px: the 6px they
// had inside the trailing column. Empty, it takes no room.
export const SIDEBAR_ROW_MARKS_CLASS = "flex shrink-0 items-center gap-1.5 -me-0.5 empty:hidden";
// The row's text beside such a status: its base width is the name's (the
// description counts for nothing, then fills what is left).
export const SIDEBAR_ROW_CONTENT_CLASS = "group-has-[[data-sidebar-agent-status]]/sidebar-item:basis-auto";
export const SIDEBAR_ROW_DESCRIPTION_CLASS = "group-has-[[data-sidebar-agent-status]]/sidebar-item:w-0";
// The status itself: shrinks (raft-ui's meta does not) and ends in an ellipsis.
export const SIDEBAR_AGENT_STATUS_META_CLASS = "min-w-0 shrink truncate";

// A section's rows are a list of cells (raft-ui SidebarList's column): 2px
// apart, 8px at its ends (4px above with a mouse on a desktop), so 8px under
// the section's heading. SidebarDndContainer draws it, and the pending
// frame's sidebar (PendingSidebarSkeleton) too, so the loaded rows land where
// its placeholders were.
export const SIDEBAR_SECTION_ROWS_CLASS = "flex flex-col gap-0.5 py-2 md:pointer-fine:pt-1";
// An empty section keeps a row's room for a drop.
export const SIDEBAR_SECTION_EMPTY_ROWS_CLASS = "min-h-7";
