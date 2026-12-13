import { useCallback, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Hash, ListPlus, Plus } from "lucide-react";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemLabel,
  DropdownMenuTrigger,
  ListRow,
  ListRowBody,
  ListRowIcon,
  ListRowTitle,
  SidebarSectionControl,
} from "@botiverse/raft-ui";
import Tooltip from "../../../components/ui/Tooltip";
import { PHONE_MEDIA_QUERY } from "../../../components/ui/NarrowDialog";
import { useMediaQuery } from "../../../hooks/effectPrimitives";

/**
 * A custom section's + (task #589): it adds to the section, so it is a menu
 * of Add conversations… and Create channel…, where Channels' + only creates.
 * Without the right to create a channel the menu would hold one item, so the
 * + opens Add conversations… directly. With a mouse or on a tablet it is a
 * menu under the +; on a phone a bottom sheet (raft-ui Drawer), as the
 * phone's other menus of actions.
 */
export function SidebarCustomSectionAddMenu({ sectionId, sectionName, onAddConversations, onCreateChannel }: {
  sectionId: string;
  sectionName: string;
  onAddConversations: (sectionId: string) => void;
  /** Null without the right to create a channel. */
  onCreateChannel: ((sectionId: string, surface: "section_header") => void) | null;
}) {
  const { formatMessage } = useIntl();
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  const [open, setOpen] = useState(false);
  const label = formatMessage({ id: "layout.sidebar.addToSectionAria" }, { section: sectionName });
  const addLabel = formatMessage({ id: "layout.sidebar.addConversationsMenu" });
  const createLabel = formatMessage({ id: "layout.sidebar.createChannelMenu" });
  // The + sits in the section header: its press must not also fold the section.
  const stopHeaderToggle = useCallback((event: MouseEvent) => event.stopPropagation(), []);
  const add = useCallback(() => {
    setOpen(false);
    onAddConversations(sectionId);
  }, [onAddConversations, sectionId]);
  const create = useCallback(() => {
    setOpen(false);
    onCreateChannel?.(sectionId, "section_header");
  }, [onCreateChannel, sectionId]);
  const openSheet = useCallback((event: MouseEvent) => {
    event.stopPropagation();
    setOpen(true);
  }, []);
  const addDirectly = useCallback((event: MouseEvent) => {
    event.stopPropagation();
    onAddConversations(sectionId);
  }, [onAddConversations, sectionId]);

  if (!onCreateChannel) {
    return (
      <Tooltip content={label}>
        <SidebarSectionControl type="button" aria-label={label} onClick={addDirectly} data-testid="sidebar-custom-section-add">
          <Plus />
        </SidebarSectionControl>
      </Tooltip>
    );
  }

  if (phone) {
    return (
      <>
        <SidebarSectionControl type="button" aria-label={label} aria-haspopup="dialog" onClick={openSheet} data-testid="sidebar-custom-section-add">
          <Plus />
        </SidebarSectionControl>
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerContent className="safe-bottom" data-testid="sidebar-custom-section-add-sheet">
            <DrawerHeader>
              <DrawerTitle>{sectionName}</DrawerTitle>
            </DrawerHeader>
            <DrawerBody className="pb-4">
              <ListRow variant="entry" action cell onClick={add} className="min-h-12 py-2.5" data-testid="sidebar-custom-section-add-conversations">
                <ListRowIcon className="[&>svg]:size-4"><ListPlus /></ListRowIcon>
                <ListRowBody><ListRowTitle className="text-callout font-medium">{addLabel}</ListRowTitle></ListRowBody>
              </ListRow>
              <ListRow variant="entry" action cell onClick={create} className="min-h-12 py-2.5" data-testid="sidebar-custom-section-create-channel">
                <ListRowIcon className="[&>svg]:size-4"><Hash /></ListRowIcon>
                <ListRowBody><ListRowTitle className="text-callout font-medium">{createLabel}</ListRowTitle></ListRowBody>
              </ListRow>
            </DrawerBody>
          </DrawerContent>
        </Drawer>
      </>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip content={label}>
        <DropdownMenuTrigger
          render={(
            <SidebarSectionControl type="button" aria-label={label} onClick={stopHeaderToggle} data-testid="sidebar-custom-section-add" />
          )}
        >
          <Plus />
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent side="bottom" align="start" sideOffset={4} aria-label={label} data-testid="sidebar-custom-section-add-menu">
        <DropdownMenuItem onClick={add} data-testid="sidebar-custom-section-add-conversations">
          <ListPlus />
          <DropdownMenuItemLabel>{addLabel}</DropdownMenuItemLabel>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={create} data-testid="sidebar-custom-section-create-channel">
          <Hash />
          <DropdownMenuItemLabel>{createLabel}</DropdownMenuItemLabel>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
