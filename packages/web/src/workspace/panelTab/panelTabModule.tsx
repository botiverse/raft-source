/**
 * A channel's panels as workspace tabs (#proj-workspace:#487; rules: raft-design tabs-and-panes.md, Opening an
 * object: "from a channel panel … as a tab, one per object"; the panels' module table in the prototype, v9.2;
 * contract: workspace/tabModule.ts). The shell's list of modules registers it (registerPanelTabModule, in the shell's
 * lazy chunk only); the module never reads the flag.
 *
 * - Which: the channel's Tasks and Files, from the channel header's buttons. A press shows the panel's tab, or brings
 *   it to the front; in front and on screen, the press closes it (routeOpen `toggle`). The channel details and a
 *   member's details still open where they do today (`elsewhere`): their bodies hold state of the conversation's own
 *   (ChatPanel's details, the one profile slot), see the PR's gaps.
 * - Identity: one per channel and panel.
 * - Where: the pane that holds a channel's panels (the side pane, `pane: "side"`: split off right of the conversation
 *   where there is none), as the prototype draws it while S12 waits for xxchan.
 * - Label: the panel's icon and name.
 * - Row: today's head of the panel (ChannelSideCard) without its title, fold, Expand, Close and moves: Tasks keeps its
 *   own buttons and ⋯; Files has none, so no head. It is the panel's own, at the top of the body.
 * - New: nothing. Can't open: follows the channel: it waits for the channel to load, and a channel this person can't
 *   read shows the one look.
 * - Background: inline. Escape: the panel's own (its search's completion).
 *
 * The header button shows pressed while its tab is on screen: the Provider publishes that (workspaceShellShown.ts),
 * so the shell knows nothing of it.
 */
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { ListTodo, Paperclip } from "lucide-react";

import ChannelFilesCard from "../../components/message/ChannelFilesCard";
import ChannelTasksPanel from "../../components/task/ChannelTasksPanel";
import { SideCardContext } from "../../components/task/sideCardsLayout";
import type { SideCardState } from "../../components/task/sideCardsLayout";
import { PanelLoading } from "../../components/layout/PanelLoading";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import type { PanelObjectRef } from "../openObject";
import { registerTabModule } from "../tabModule";
import type { TabAvailability, TabContentProps, TabLabel, TabModule, TabProviderProps, TabState } from "../tabModule";
import { setWorkspacePanelShown } from "../workspaceShellShown";

type TabbedPanel = "tasks" | "files";

const TABBED: ReadonlySet<PanelObjectRef["panel"]> = new Set<TabbedPanel>(["tasks", "files"]);

const READY: TabAvailability = { state: "ready" };
const LOADING: TabAvailability = { state: "loading" };

function useChannelOf(channelId: string) {
  return useChannelStore((s) => findStoredChannel(s, channelId) ?? null);
}

/** Its channel, loaded where it isn't yet (a tab restored before the channel list); whether the load failed. */
function useChannelLoad(channelId: string): "known" | "loading" | "failed" {
  const known = useChannelOf(channelId) !== null;
  const ensureChannel = useChannelStore((s) => s.ensureChannel);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (known) return;
    let cancelled = false;
    ensureChannel(channelId).then(
      (channel) => {
        if (!cancelled && !channel) setFailed(channelId);
      },
      () => {
        if (!cancelled) setFailed(channelId);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [channelId, ensureChannel, known]);
  if (known) return "known";
  return failed === channelId ? "failed" : "loading";
}

/** One per tab: tells the channel's header whether its panel's tab is on screen (its button's pressed state). */
function PanelTabProvider({ tab, children }: TabProviderProps<"panel">) {
  const { channelId, panel } = tab.ref;
  const shown = tab.visible;
  // Published to the header's store (outside React), not state of this component's.
  useLayoutEffect(() => {
    setWorkspacePanelShown(channelId, panel, shown);
    return () => setWorkspacePanelShown(channelId, panel, false);
  }, [channelId, panel, shown]);
  return <>{children}</>;
}

function usePanelTabLabel(tab: TabState<"panel">): TabLabel {
  const { formatMessage } = useIntl();
  const tasks = tab.ref.panel === "tasks";
  const failed = useChannelLoad(tab.ref.channelId) === "failed";
  const title = formatMessage({ id: tasks ? "task.panel.heading" : "message.chatPanel.tabFiles" });
  return useMemo<TabLabel>(() => ({ source: "object", icon: tasks ? <ListTodo /> : <Paperclip />, title: failed ? null : title }), [failed, tasks, title]);
}

function usePanelTabAvailability(tab: TabState<"panel">): TabAvailability {
  const { formatMessage } = useIntl();
  const load = useChannelLoad(tab.ref.channelId);
  const unavailable = useMemo<TabAvailability>(() => ({ state: "unavailable", message: formatMessage({ id: "workspace.tabs.panelUnavailable" }) }), [formatMessage]);
  if (load === "failed") return unavailable;
  return load === "known" ? READY : LOADING;
}

/** In a tab: its head without the title and the column's controls (ChannelSideCard `inTab`). */
const IN_TAB: Omit<SideCardState, "card"> = { mode: "beside", collapsible: false, collapsed: false, onCollapsedChange: () => {}, inTab: true };

function PanelTabContent({ tab, closeTab }: TabContentProps<"panel">) {
  const { formatMessage } = useIntl();
  const { channelId, panel } = tab.ref;
  const channel = useChannelOf(channelId);
  const context = useMemo<SideCardState>(() => ({ ...IN_TAB, card: panel === "tasks" ? "tasks" : "files" }), [panel]);
  if (!channel) return <PanelLoading label={formatMessage({ id: "common.loadingLabel" })} testId="panel-tab-loading" />;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid={`panel-tab-${panel}`}>
      <SideCardContext.Provider value={context}>
        {panel === "tasks" ? <ChannelTasksPanel channelId={channelId} onClose={closeTab} /> : <ChannelFilesCard channel={channel} onClose={closeTab} />}
      </SideCardContext.Provider>
    </div>
  );
}

/** The panels' module (workspace/tabModule.ts). Registered by the shell's list of modules, never at startup. */
export const panelTabModule: TabModule<"panel"> = {
  key: (ref) => (ref.panel === "memberDetails" ? `${ref.channelId}:memberDetails:${ref.memberType}:${ref.memberId}` : `${ref.channelId}:${ref.panel}`),
  useLabel: usePanelTabLabel,
  useAvailability: usePanelTabAvailability,
  // Tasks and Files are tabs in the pane of the channel's panels; the details are today's (see the file comment).
  placeOpen: (ref) => (TABBED.has(ref.panel) ? { at: "tab", pane: "side" } : { at: "elsewhere" }),
  Provider: PanelTabProvider,
  Content: PanelTabContent,
};

/** Register the panels' module (the shell's moduleList.ts calls it); returns the unregister. */
export function registerPanelTabModule(): () => void {
  return registerTabModule("panel", panelTabModule);
}
