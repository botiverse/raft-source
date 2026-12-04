import type { ButtonHTMLAttributes, ReactNode } from "react";

/**
 * A hand-rolled `rf-menu__item` row for a list that is not a Base UI menu.
 *
 * Its one user is `InlineBadgeMenuItem`, the option row of `InlineBadgeEditor`'s
 * picker, which is a Popover (with a search and a second step), not a menu
 * root. A menu (from a button, right click or long press) is raft-ui
 * `DropdownMenu` / `ContextMenu` with their items, never this
 * (#proj-workspace:#453, #454).
 *
 * Raft Design System › Menu (`rf-menu__item`): 36 tall, `radius-chip` (6px), 14/20
 * 500 ink, a 16px ink-2 icon, 10px gap; pointer hover and keyboard focus are
 * the yellow-soft highlight, disabled is the disabled ink. The classes mirror
 * raft-ui's menu-item recipe so the picker reads like raft-ui's menus.
 */
export type MenuItemProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Optional leading icon, a Lucide icon; the row draws it at 16px. */
  icon?: ReactNode;
  /** Optional right-aligned slot (e.g. shortcut hint). */
  trailing?: ReactNode;
};

// Compact-viewport density (`max-height: 600px`) is applied unconditionally —
// harmless on tall viewports, without per-callsite opt-in.
const MENU_ITEM_CLASS = [
  "flex min-h-option w-full items-center gap-2.5 rounded-chip px-2.5 py-option-inset text-left [@media(max-height:600px)]:min-h-8 [@media(max-height:600px)]:py-1",
  "font-sans text-callout font-medium text-foreground",
  "outline-none enabled:hover:bg-brand-soft enabled:focus-visible:bg-brand-soft",
  // The leading icon is 16px whatever size a caller passes: a menu's icons are
  // 16px (raft-design iconography.md, Sizes), so callers can't drift to 14px.
  "[&>svg]:shrink-0 [&>svg:first-child]:size-4 [&>svg:first-child]:text-foreground-muted",
  "disabled:cursor-not-allowed disabled:text-foreground-disabled disabled:[&>svg:first-child]:text-foreground-disabled",
].join(" ");

export default function MenuItem({
  icon,
  trailing,
  className = "",
  type = "button",
  role = "menuitem",
  children,
  ...rest
}: MenuItemProps) {
  return (
    <button
      type={type}
      role={role}
      data-slot="menu-item"
      className={`${MENU_ITEM_CLASS} ${className}`.trim()}
      {...rest}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing}
    </button>
  );
}
