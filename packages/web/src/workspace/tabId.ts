import type { Brand } from "@botiverse/raft-shared";

/**
 * A tab of the workspace tabs shell (`workspace_tabs_v0`, #proj-workspace:#479).
 * Opaque: only the shell makes one (asTabId), and a page that opens something
 * passes back the id it was given (`openObject(ref, { from: "page", openerTab })`).
 */
export type TabId = Brand<string, "TabId">;

/**
 * Brand a string as a {@link TabId}. Only the shell's tab store calls this, when
 * it makes or restores a tab; anywhere else a tab id comes from the shell.
 * (packages/web/src is not scanned by scripts/ci/check-branded-mint-sites.ts yet,
 * so this is a convention, not a gate.)
 */
export const asTabId = (id: string): TabId => id as TabId;
