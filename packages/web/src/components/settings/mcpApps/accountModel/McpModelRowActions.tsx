import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@botiverse/raft-ui";
import { EllipsisVertical } from "lucide-react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import AppTooltip from "../../../ui/Tooltip";

/** One action of an account row: its words, its icon in the menu, and what it does. */
export interface McpModelRowAction {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  testId: string;
  /** The button's name where its words alone are ambiguous ("改" → "改共享账号"). */
  ariaLabel?: string;
}

/**
 * An account row's actions (spec §1, the right column): its first action as a button, the rest in a ⋯ menu. Only the
 * actions the caller passes, which are the ones the server allows; none at all draws nothing.
 */
export function McpModelRowActions({
  accountName,
  actions,
  busy,
}: {
  /** The row's account ("共享账号", "我的账号"): names the menu. */
  accountName: string;
  /** In order; the first is the button. */
  actions: readonly McpModelRowAction[];
  busy: boolean;
}) {
  const { formatMessage } = useIntl();
  if (actions.length === 0) return null;
  const [first, ...rest] = actions;
  const menuLabel = formatMessage({ id: "mcpModel.action.more" }, { account: accountName });
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button type="button" size="md" variant="outline" disabled={busy} onClick={first!.onSelect} aria-label={first!.ariaLabel} data-testid={first!.testId}>
        {first!.label}
      </Button>
      {rest.length > 0 ? (
        <DropdownMenu>
          <AppTooltip content={menuLabel}>
            <DropdownMenuTrigger render={<Button type="button" size="icon-md" variant="ghost" disabled={busy} aria-label={menuLabel} data-testid={`${first!.testId}-more`} />}>
              <EllipsisVertical aria-hidden="true" />
            </DropdownMenuTrigger>
          </AppTooltip>
          <DropdownMenuContent align="end" aria-label={menuLabel}>
            {rest.map((action) => (
              <DropdownMenuItem key={action.key} onClick={action.onSelect} disabled={busy} data-testid={action.testId}>
                {action.icon}
                {action.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
