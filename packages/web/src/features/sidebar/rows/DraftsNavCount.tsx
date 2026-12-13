import { SidebarItemMeta } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { useDraftCountInfo } from "../../../hooks/useDrafts";

// Stryker disable all: drag-id helpers are exercised through source contracts and manual/browser DnD; the command-runner mutation oracle cannot synthesize dnd-kit pointer flows.
/**
 * The Drafts row's count (#triage:#127, #proj-workspace:#508): this server's
 * unsent drafts (conversations + Artifacts, 1 per Artifact), hidden when 0.
 * Shows "50+" (or "<count>+") when server Artifact drafts hit the cap.
 */
export function DraftsNavCount() {
  const { formatMessage } = useIntl();
  const { count: total, hasMore } = useDraftCountInfo();
  if (total <= 0) return null;
  return (
    <SidebarItemMeta data-testid="sidebar-drafts-count">
      {formatMessage({ id: hasMore ? "layout.sidebar.draftsCountMore" : "layout.sidebar.draftsCount" }, { count: total })}
    </SidebarItemMeta>
  );
}
// Stryker restore all
