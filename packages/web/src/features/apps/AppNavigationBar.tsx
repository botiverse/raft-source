import { useIntl } from "react-intl";
import { EllipsisVertical, Plus, X } from "lucide-react";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@botiverse/raft-ui";
import { useAppNavigationBar } from "./useAppNavigationBar";

/**
 * The App's ⋮ on its card on the Apps page: Add to navigation bar, or Remove from navigation bar (shown disabled
 * where it can't be done: the phone's bar keeps at least one place).
 */
export function AppCardMenu({ clientId, name }: { clientId: string; name: string }) {
  const { formatMessage } = useIntl();
  const bar = useAppNavigationBar(clientId, name);
  if (!bar) return null;
  const label = formatMessage({ id: "apps.card.moreActions" }, { name });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button type="button" variant="ghost" size="icon-sm" aria-label={label} data-testid="app-card-menu">
            <EllipsisVertical aria-hidden="true" />
          </Button>
        )}
      />
      <DropdownMenuContent align="end" aria-label={label}>
        <DropdownMenuItem onClick={bar.toggle} disabled={bar.disabled} data-testid={bar.onList ? "app-card-menu-remove-from-bar" : "app-card-menu-add-to-bar"}>
          {bar.onList ? <X aria-hidden /> : <Plus aria-hidden />}
          <span>{formatMessage({ id: bar.onList ? "layout.railPlaces.remove" : "layout.railPlaces.add" })}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The same beside the App's details head, a button that says what it does: `bar` is useAppNavigationBar's answer. */
export function AppNavigationBarButton({ bar }: { bar: NonNullable<ReturnType<typeof useAppNavigationBar>> }) {
  const { formatMessage } = useIntl();
  return (
    <Button type="button" variant="outline" size="md" onClick={bar.toggle} disabled={bar.disabled} data-testid={bar.onList ? "app-detail-remove-from-bar" : "app-detail-add-to-bar"}>
      {bar.onList ? <X aria-hidden /> : <Plus aria-hidden />}
      {formatMessage({ id: bar.onList ? "layout.railPlaces.remove" : "layout.railPlaces.add" })}
    </Button>
  );
}
