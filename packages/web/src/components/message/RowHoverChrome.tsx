import Tooltip from "../ui/Tooltip";
import type { TooltipProps } from "../ui/Tooltip";

/**
 * Defers Base UI Tooltip / TooltipPortal fiber mounting for unhovered message
 * rows until the pointer enters the row. Before activation, renders `children`
 * directly with zero extra DOM or wrapper elements.
 */
export function RowTooltip({ active, children, ...props }: TooltipProps & { active: boolean }) {
  return active ? <Tooltip {...props}>{children}</Tooltip> : children;
}

/**
 * Lightweight 1-node keyboard entry point standing in for MessageHoverToolbar
 * until a message row is hovered or reached via Tab. Focusing it mounts the
 * real toolbar and transfers focus to its first action button before paint.
 */
export function MessageToolbarFocusProxy({
  label,
  onActivate,
}: {
  label: string;
  onActivate: () => void;
}) {
  return (
    <span
      tabIndex={0}
      role="button"
      className="sr-only"
      aria-label={label}
      data-testid="message-toolbar-focus-proxy"
      onFocus={onActivate}
    />
  );
}
