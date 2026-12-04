import { CheckboxIndicator } from "@botiverse/raft-ui";
import type { SidebarRowSelectionChecked } from "./sidebarRowSelection";

/**
 * The box before the row's glyph while the sidebar is selecting (the glyph
 * stays, so # / lock / avatar still say what the row is); the row carries the
 * checkbox role (sidebarRowSelection.ts). On the current conversation's yellow
 * sticker it is drawn in sticker ink, as the row's glyph and name are.
 */
export function SidebarRowCheckbox({ checked }: { checked: SidebarRowSelectionChecked | undefined }) {
  if (checked === null || checked === undefined) return null;
  return (
    <CheckboxIndicator
      checked={checked}
      data-slot="sidebar-row-checkbox"
      className={checked
        ? "group-data-active/sidebar-item:border-sticker-ink group-data-active/sidebar-item:bg-sticker-ink group-data-active/sidebar-item:text-selected"
        : "group-data-active/sidebar-item:border-sticker-ink"}
    />
  );
}
