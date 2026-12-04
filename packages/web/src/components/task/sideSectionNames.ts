import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { ChannelSideSection } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import type { SideDropTarget } from "./sideSectionDrag";

/** What the side sections are called, in the drag's proxy, grip and announcements (sideSectionDrag.tsx). */
const SECTION_TITLE: Record<ChannelSideSection, MessageId> = {
  thread: "message.threadPanel.thread",
  tasks: "task.panel.heading",
  files: "message.chatPanel.tabFiles",
  artifact: "artifacts.viewer.regionLabel",
  profile: "agent.detail.tab.profile", context: "agentContextView.title", details: "channel.details.title",
};

export function sectionTitleId(section: ChannelSideSection): MessageId {
  return SECTION_TITLE[section];
}

/** How a place reads to a screen reader. */
export function useDescribe() {
  const { formatMessage, formatList } = useIntl();
  return useCallback((target: SideDropTarget) => {
    const name = (section: ChannelSideSection) => formatMessage({ id: sectionTitleId(section) });
    const d = target.description;
    if (d.kind === "above") return formatMessage({ id: "layout.sideSection.targetAbove" }, { section: name(d.section) });
    const sections = formatList(d.sections.map(name), { type: "conjunction" });
    if (d.kind === "bottom") return formatMessage({ id: "layout.sideSection.targetBottom" }, { sections });
    return formatMessage({ id: d.side === "left" ? "layout.sideSection.targetNewLeft" : "layout.sideSection.targetNewRight" }, { sections });
  }, [formatList, formatMessage]);
}
