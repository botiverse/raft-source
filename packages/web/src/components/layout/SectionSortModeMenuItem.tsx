import { useCallback } from "react";
import { useIntl } from "react-intl";
import { ContextMenuItemLabel, ContextMenuRadioItem } from "@botiverse/raft-ui";
import type { SidebarSortMode } from "./sidebarSort";
import { SIDEBAR_SORT_LABEL_ID } from "../../features/sidebar/sections/sidebarSortSections";

/** One sort order in a section's context menu: a radio item of the menu's `ContextMenuRadioGroup` (its value is the current order). */
export function SectionSortModeMenuItem({ mode, onSelect }: {
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
}) {
  const { formatMessage } = useIntl();
  const select = useCallback(() => onSelect(mode), [mode, onSelect]);
  return (
    // DS Menu: the current value is a check and bold, never a fill.
    <ContextMenuRadioItem value={mode} onClick={select}>
      <ContextMenuItemLabel>{formatMessage({ id: SIDEBAR_SORT_LABEL_ID[mode] })}</ContextMenuItemLabel>
    </ContextMenuRadioItem>
  );
}
