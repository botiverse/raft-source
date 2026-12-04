/**
 * A row's part in multi-select mode (selection/sidebarSelection.ts): `true` /
 * `false` while the sidebar is selecting (ticked or not), `null` otherwise. A
 * primitive, so the memo'd rows re-render only when their own box changes.
 */
export type SidebarRowSelectionChecked = boolean | null;

/**
 * The SidebarItem's extra props while selecting: the row itself is the
 * checkbox (raft-design checkbox.md: `CheckboxIndicator` in a row that owns
 * the semantics), named by its content, the conversation. `data-selected`
 * keeps the cell's hover fill off a ticked row.
 */
export function sidebarRowSelectionProps(checked: SidebarRowSelectionChecked | undefined) {
  if (checked === null || checked === undefined) return {};
  return { role: "checkbox", "aria-checked": checked, "data-selected": checked ? "" : undefined } as const;
}
