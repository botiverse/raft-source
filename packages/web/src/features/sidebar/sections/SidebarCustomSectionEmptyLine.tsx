import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Plus } from "lucide-react";
import { SidebarSectionDescription } from "./SidebarSectionDescription";

/**
 * An empty custom section's line (task #589): "No conversations" said
 * nothing to do; Add conversations… there opens the section's own picker.
 * It starts on the text axis as every section's empty line, in the hint color
 * at rest; under the pointer or in focus it takes the body color on the ghost
 * fill, as the section head's controls do. A plain button: raft-ui has no
 * part for an empty line that acts (its SidebarSectionEmpty is display only).
 */
export function SidebarCustomSectionEmptyLine({ sectionId, onAddConversations }: {
  sectionId: string;
  onAddConversations: (sectionId: string) => void;
}) {
  const { formatMessage } = useIntl();
  const add = useCallback(() => onAddConversations(sectionId), [onAddConversations, sectionId]);
  return (
    <SidebarSectionDescription tone="subtle" className="py-1">
      <button
        type="button"
        onClick={add}
        className="-mx-1.5 inline-flex max-w-full items-center gap-1 rounded-sm -my-0.5 px-1.5 py-0.5 hover:bg-fill-subtle hover:text-foreground focus-visible:bg-fill-subtle focus-visible:text-foreground"
        data-testid="sidebar-custom-section-empty-add"
      >
        {/* The line's hint color at rest (SidebarSectionDescription's tone), the body color under the pointer. */}
        <Plus size={12} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{formatMessage({ id: "layout.sidebar.addConversationsMenu" })}</span>
      </button>
    </SidebarSectionDescription>
  );
}
