import { useCallback, useId, useMemo } from "react";
import { useIntl } from "react-intl";
import { FolderInput, Pin } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemLeading,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@botiverse/raft-ui";
import { useServerStore } from "../../store/serverStore";
import type { SidebarCustomSection } from "../../store/sidebarSections";
import FormField from "../ui/FormField";
import { NEW_CHANNEL_SIDEBAR_HOME, NEW_CHANNEL_SIDEBAR_PINNED, newChannelSidebarCustomSection } from "./newChannelSidebarSection";
import type { NewChannelSidebarSection } from "./newChannelSidebarSection";

const NO_SECTIONS: SidebarCustomSection[] = [];

/**
 * Create channel's "Place in sidebar" (task #589): the channel's home section
 * (Channels, or External while External is chosen), Pinned and the person's
 * own sections, drawn as channel settings' Move to section select
 * (ChannelSectionSelect). It opens on the section the dialog was opened
 * from: a custom section's + or menu chooses that section.
 */
export function CreateChannelSidebarSectionField({ value, onChange, external, disabled = false }: {
  value: NewChannelSidebarSection;
  onChange: (value: NewChannelSidebarSection) => void;
  external: boolean;
  /** The channel exists already (a bridge retry): where it went is decided. */
  disabled?: boolean;
}) {
  const { formatMessage } = useIntl();
  const triggerId = useId();
  // Older payloads may omit the array.
  const customSections = useServerStore((s) => s.sidebarOrder.customSections) ?? NO_SECTIONS;
  const options = useMemo(() => [
    { value: NEW_CHANNEL_SIDEBAR_HOME, label: formatMessage({ id: external ? "layout.sidebar.external" : "layout.sidebar.channels" }), emoji: null },
    { value: NEW_CHANNEL_SIDEBAR_PINNED, label: formatMessage({ id: "layout.sidebar.pinned" }), emoji: null },
    ...customSections.map((section) => ({ value: newChannelSidebarCustomSection(section.id), label: section.name, emoji: section.emoji })),
  ], [customSections, external, formatMessage]);
  // A section deleted while the dialog is open: back to home.
  const shown = options.some((option) => option.value === value) ? value : NEW_CHANNEL_SIDEBAR_HOME;
  const handleChange = useCallback((next: unknown) => {
    if (typeof next === "string") onChange(next as NewChannelSidebarSection);
  }, [onChange]);
  return (
    <FormField label={formatMessage({ id: "channel.create.sidebarSectionLabel" })} htmlFor={triggerId}>
      <Select value={shown} onValueChange={handleChange} items={options} disabled={disabled}>
        <SelectTrigger className="w-full" id={triggerId} data-testid="create-channel-sidebar-section">
          <SelectValue />
          <SelectIcon />
        </SelectTrigger>
        <SelectContent>
          <SelectList>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value} data-testid={`create-channel-sidebar-section-${option.value}`}>
                <SelectItemLeading>{option.value === NEW_CHANNEL_SIDEBAR_PINNED ? <Pin /> : <FolderInput />}</SelectItemLeading>
                <SelectItemText>
                  {option.emoji && <span aria-hidden className="mr-1">{option.emoji}</span>}
                  {option.label}
                </SelectItemText>
                <SelectItemIndicator />
              </SelectItem>
            ))}
          </SelectList>
        </SelectContent>
      </Select>
    </FormField>
  );
}
