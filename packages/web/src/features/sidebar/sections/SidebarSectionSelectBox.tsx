import { Checkbox } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { sidebarSectionSelection } from "../selection/sidebarSelection";

/**
 * A section head's own box in multi-select mode: ticked when all of the
 * section's rows are, a minus when some are. From nothing ticked it ticks them
 * all, from some or all it clears them (selection/sidebarSelection.ts). A
 * section is a bounded list, so "all" means something here; the sidebar as a
 * whole has no select-all. Goes in the head's SidebarSectionControls.
 */
export function SidebarSectionSelectBox({ rows, selectedKeys, label, onToggle }: {
  /** The section's rows (stable while they don't change). */
  rows: readonly string[];
  selectedKeys: ReadonlySet<string>;
  /** Its accessible name: "Select all conversations in {section}". */
  label: string;
  onToggle: (rows: readonly string[]) => void;
}) {
  const state = sidebarSectionSelection(selectedKeys, rows);
  const toggle = useCallback(() => onToggle(rows), [onToggle, rows]);
  if (rows.length === 0) return null;
  return (
    <Checkbox
      checked={state === "all"}
      indeterminate={state === "some"}
      onCheckedChange={toggle}
      aria-label={label}
      data-testid="sidebar-section-select-box"
    />
  );
}
