/**
 * The New tab (#proj-workspace:#490; rules: raft-design tabs-and-panes.md, New tab; contract: workspace/tabModule.ts).
 * The shell's list of modules registers it (registerNewTabModule, in the shell's lazy chunk only).
 *
 * - Which: a page, not an object: what this pane shows next. + at the end of a tab bar, or ⌘T in the desktop app,
 *   adds one at the end of the focused pane, in front, its field focused (newTabFocus.ts `addNewTab`). One per press.
 * - Identity: its own id, so several may be open.
 * - Label: New tab, with the `search` icon. Nothing counts as new; it always opens; inline.
 * - Closing it isn't remembered as a closed tab (tabsStore), and it is never in Recently seen.
 * - Escape: as in a browser's address bar, the page's own (NewTabPage.tsx).
 * - The phone has no New tab: it has no tabs (the shell isn't mounted there).
 */
import { useMemo } from "react";
import { useIntl } from "react-intl";
import { Search } from "lucide-react";

import { registerTabModule } from "../tabModule";
import type { TabAvailability, TabLabel, TabModule } from "../tabModule";
import { NewTabContent } from "./NewTabPage";

const READY: TabAvailability = { state: "ready" };

function useNewTabLabel(): TabLabel {
  const { formatMessage } = useIntl();
  const title = formatMessage({ id: "workspace.newTab.title" });
  return useMemo<TabLabel>(() => ({ source: "object", icon: <Search />, title }), [title]);
}

export const newTabModule: TabModule<"newTab"> = {
  key: (ref) => ref.id,
  useLabel: useNewTabLabel,
  useAvailability: () => READY,
  Content: NewTabContent,
};

/** Register the New tab's module (the shell's moduleList.ts calls it); returns the unregister. */
export function registerNewTabModule(): () => void {
  return registerTabModule("newTab", newTabModule);
}
