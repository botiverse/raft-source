import { ChevronDown, Plus } from "lucide-react";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Text, helperText } from "@botiverse/raft-ui";
import { FitToolbarButton } from "@botiverse/raft-ui/wip";
import { useId } from "react";
import { useIntl } from "react-intl";
import type { MessageId } from "../../../i18n/messages";
import { LIST_TOOLBAR_STEP } from "../../ui/listToolbar";

/**
 * One way to add an App: its name, and the line under it that says what it is. v33 A3 draws the line
 * under every item; the menu had cut it (HelperText step 1), so the design overrides that here. Its
 * `why` is the nearest of the three: what choosing the item leads to. The item is named by its label
 * alone; the line describes it.
 */
function AddAppMenuItem({ labelId, descriptionId, onClick, testId }: { labelId: MessageId; descriptionId: MessageId; onClick: () => void; testId: string }) {
  const { formatMessage } = useIntl();
  const labelElementId = useId();
  const descriptionElementId = useId();
  return (
    <DropdownMenuItem onClick={onClick} aria-labelledby={labelElementId} aria-describedby={descriptionElementId} data-testid={testId}>
      {/* An item as tall as its two lines (DropdownMenu › Behavior: a description adds only its own height). */}
      <span className="flex min-w-0 flex-col">
        <span id={labelElementId} className="font-bold">{formatMessage({ id: labelId })}</span>
        <Text.Sans id={descriptionElementId} size="caption" variant="muted">
          {helperText(formatMessage({ id: descriptionId }), { why: "consequence", about: "add app" })}
        </Text.Sans>
      </span>
    </DropdownMenuItem>
  );
}

/**
 * "+ Add app" (its menu: v33 A3 add-menu, R26): the ways to add an App, each with a line that says what it is.
 * Explore apps opens Discover; Install from a share link pastes the link another server sent;
 * Build your own describes the App and hands it to an agent (v7 part 5 E1, #wg-apps-ux:#54; no developer
 * form here: cindyz, AppFather); under the line, Connect with an MCP URL, the advanced way. On the Apps page
 * (`inToolbar`) it is the primary action at the end of its toolbar, + once the toolbar gives way
 * (Raft DS › The toolbar over a list, step 4; the button's look stays as it was: cindyz, audit
 * list-08); in Settings it is the section header's button. The MCP Apps Raft maintains are added from Discover, not here.
 */
export function RegisterAppMenu({
  onExplore,
  onInstallFromShareLink,
  onBuild,
  onRegisterMcpServer,
  inToolbar = false,
}: {
  /** Explore apps: Discover. */
  onExplore: () => void;
  /** Install from a share link: the dialog that takes the link. */
  onInstallFromShareLink: () => void;
  /** Build your own: the dialog that hands the App to an agent. */
  onBuild: () => void;
  onRegisterMcpServer: () => void;
  /** An item of the Apps page's FitToolbar. */
  inToolbar?: boolean;
}) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: "settings.connectedApps.addApp" });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={inToolbar ? (
          <FitToolbarButton variant="primary" icon={<Plus />} plusOrder={LIST_TOOLBAR_STEP.primaryPlus} data-testid="register-app-menu-trigger">
            {label}
          </FitToolbarButton>
        ) : (
          <Button variant="accent" size="md" type="button" className="inline-flex items-center gap-1.5" data-testid="register-app-menu-trigger">
            <Plus size={14} />
            {label}
            <ChevronDown size={14} />
          </Button>
        )}
      />
      {/* Capped, never wider than the screen. */}
      <DropdownMenuContent side="bottom" align="end" sideOffset={4} className="max-w-[min(20rem,var(--available-width))]" aria-label={label} data-testid="register-app-menu">
        <AddAppMenuItem labelId="apps.add.explore" descriptionId="apps.add.exploreDescription" onClick={onExplore} testId="register-app-explore" />
        <AddAppMenuItem labelId="apps.add.shareLink" descriptionId="apps.add.shareLinkDescription" onClick={onInstallFromShareLink} testId="register-app-share-link" />
        <AddAppMenuItem labelId="apps.add.build" descriptionId="apps.add.buildDescription" onClick={onBuild} testId="register-app-build" />
        <DropdownMenuSeparator />
        <AddAppMenuItem labelId="settings.mcpApp.register.mcpServer" descriptionId="apps.add.mcpServerDescription" onClick={onRegisterMcpServer} testId="register-app-mcp-server" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
