import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import {
  ContextMenuContent,
  ContextMenuItemLabel,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSubmenu,
  ContextMenuSubmenuTrigger,
} from "@botiverse/raft-ui";
import {
  levelIcon,
  useNotificationLevelModel,
  useNotificationLevelNotes,
} from "./notificationLevelModel";
import type {
  NotificationLevelChoice,
  NotificationLevelOption,
  NotificationLevelTarget,
} from "./notificationLevelModel";

/**
 * "Notifications ▸" in a context menu (the sidebar's row menu): a raft-ui
 * submenu with the levels, opened on hover or click; hovering another row of
 * the menu closes it, as the sidebar's Move to section ▸ does. `onDone`
 * closes the whole menu after a choice. `onChoose`: told of a choice that
 * changes the level, before it is written (the sidebar's sidebar_action_selected).
 */
export function NotificationLevelSubmenu({
  target,
  onDone,
  onChoose,
}: {
  target: Extract<NotificationLevelTarget, { scope: "channel" }>;
  onDone: () => void;
  onChoose?: (choice: NotificationLevelChoice) => void;
}) {
  const { formatMessage } = useIntl();
  const model = useNotificationLevelModel(target);
  const notes = useNotificationLevelNotes(model);
  const label = formatMessage({ id: "notifications.level.menuLabel" });
  // Hover opens it (raft-ui); a click on its row opens it too, as it always has.
  const [open, setOpen] = useState(false);
  const openMenu = useCallback(() => setOpen(true), []);

  const choose = useCallback((choice: NotificationLevelChoice) => {
    if (choice !== model.value) {
      onChoose?.(choice);
      void model.set(choice);
    }
    onDone();
  }, [model, onChoose, onDone]);

  return (
    <ContextMenuSubmenu open={open} onOpenChange={setOpen}>
      <ContextMenuSubmenuTrigger onClick={openMenu} data-testid="sidebar-ctx-notification-level">
        {levelIcon(model.effective)}
        <ContextMenuItemLabel>{label}</ContextMenuItemLabel>
      </ContextMenuSubmenuTrigger>
      {/* raft-ui places a submenu: beside its row, first item level with it, flipped or slid at the window's edge. */}
      <ContextMenuContent
        aria-label={label}
        className="w-72 select-none"
        onMouseDown={stopPropagation}
        onTouchStart={stopPropagation}
        data-testid="sidebar-ctx-notification-level-menu"
      >
        <ContextMenuRadioGroup value={model.value}>
          {model.options.map((option) => (
            <LevelMenuItem key={option.value} option={option} onChoose={choose} />
          ))}
        </ContextMenuRadioGroup>
        {notes.map((note) => (
          <ContextMenuLabel key={note} className="whitespace-normal font-normal text-foreground-muted">{note}</ContextMenuLabel>
        ))}
      </ContextMenuContent>
    </ContextMenuSubmenu>
  );
}

function stopPropagation(event: { stopPropagation(): void }) {
  event.stopPropagation();
}

function LevelMenuItem({ option, onChoose }: {
  option: NotificationLevelOption;
  onChoose: (choice: NotificationLevelChoice) => void;
}) {
  const choose = useCallback(() => onChoose(option.value), [onChoose, option.value]);
  return (
    <ContextMenuRadioItem
      value={option.value}
      onClick={choose}
      data-testid={`sidebar-ctx-notification-level-${option.value}`}
    >
      <span className="min-w-0 flex-1 whitespace-normal">{option.label}</span>
    </ContextMenuRadioItem>
  );
}
