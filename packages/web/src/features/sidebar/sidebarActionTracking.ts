// sidebar_action_selected (Artea, 2026-11-21, #proj-raft-ui:edecc8c7; Nova, #proj-analytics:3b53492f): the row menus'
// entries with the row's kind. Registry: SIDEBAR_ACTIONS, SIDEBAR_ROW_KINDS.
import type { NotificationLevel, ProductEventProperties } from "@botiverse/raft-shared";
import { trackSidebarAction } from "../../analytics/entries";
import { useChannelStore } from "../../store/channelStore";
import type { CtxMenu } from "./sidebarContextMenu";
import type { SidebarSortMode } from "../../components/layout/sidebarSort";

type SidebarAction = ProductEventProperties<"sidebar_action_selected">;

/** A row menu's row kind: a person's row is a `dm`, an agent's `agent_dm`; a DM row by its peer; an external channel a `channel`. */
export function sidebarRowKind(type: CtxMenu["type"], id: string): NonNullable<SidebarAction["row"]> {
  if (type === "channel" || type === "lounge") return type;
  if (type === "human") return "dm";
  if (type === "agent") return "agent_dm";
  const dm = useChannelStore.getState().dmChannels.find((candidate) => candidate.id === id);
  return dm?.peerType === "agent" ? "agent_dm" : "dm";
}

/** One entry of a row's right-click / long-press menu (`row_menu`), for the row it was opened on. */
export function trackSidebarRowAction(action: SidebarAction["action"], row: Pick<CtxMenu, "type" | "id"> | null): void {
  if (!row) return;
  trackSidebarAction(action, "row_menu", sidebarRowKind(row.type, row.id));
}

/** A section's sort mode as its sidebar_action_selected value (`az` is `sort_alpha`). */
export const SIDEBAR_SORT_ACTION = { manual: "sort_manual", recent: "sort_recent", az: "sort_alpha" } as const satisfies Record<SidebarSortMode, SidebarAction["action"]>;

/** A channel's notification level (Notifications ▸) as its sidebar_action_selected value. */
export const NOTIFY_ACTION = { all: "notify_all", mentions: "notify_mentions", none: "notify_none" } as const satisfies Record<NotificationLevel, SidebarAction["action"]>;
