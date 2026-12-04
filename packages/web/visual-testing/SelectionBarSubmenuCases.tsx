import { useLayoutEffect, useState } from "react";
import { useIntl } from "react-intl";
import { SelectionToolbarDock } from "@botiverse/raft-ui/wip";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { SidebarSelectionBar } from "../src/features/sidebar/selection/SidebarSelectionBar";
import type { SidebarData } from "../src/features/sidebar/hooks/useSidebarData";
import type { SidebarSelection, SidebarSelectionMoveTarget } from "../src/features/sidebar/hooks/useSidebarSelection";
import { TasksSelectionBar } from "../src/components/task/tasksPage/TasksSelectionBar";
import type { BatchOutcome } from "../src/components/task/tasksPage/tasksBatch";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import type { Task } from "../src/store/taskStore";

// raft-ui 0.106.2: a DropdownMenuContent inside a DropdownMenuSubmenu opens beside its item (inline-end),
// its first item level with it, instead of below it over the menu's next items. The two selection bars
// whose menus go into More as submenus when the bar is narrow: the sidebar's Move to, and the Tasks
// page's Status and Assignee (every member, so it scrolls). The real bars in a column too narrow for
// their menus, docked at the window's bottom; the case's clicks (sharedCases.json) open More, then the
// submenu. React only, no parity gate.

export const SELECTION_BAR_SUBMENU_CASE_IDS = [
  "components.sidebar.selection-bar.more-move",
  "components.tasks.selection-bar.more-status",
  "components.tasks.selection-bar.more-assignee",
] as const;
type CaseId = (typeof SELECTION_BAR_SUBMENU_CASE_IDS)[number];

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const SECTIONS = ["🚀 Launch", "📣 GTM", "🧪 Research", "🛠 Infra", "🎨 Design", "📦 Release", "🧾 Billing", "🤝 Partners"];
const MEMBERS = ["ada", "bao", "cora", "dev", "eli", "fern", "gus", "hana", "ivo", "juno", "kai", "lena", "milo", "nia", "otto", "pia", "quin", "rosa"];

function noop() {}

function sidebarProps(formatMessage: SidebarData["formatMessage"]): { data: SidebarData; selection: SidebarSelection } {
  const moveTargets: SidebarSelectionMoveTarget[] = [
    { key: "home", target: { kind: "home" }, label: formatMessage({ id: "layout.sidebar.selection.defaultSection" }), emoji: null, current: false },
    { key: "pinned", target: { kind: "pinned" }, label: formatMessage({ id: "layout.sidebar.pinned" }), emoji: null, current: false },
    ...SECTIONS.map((name, i): SidebarSelectionMoveTarget => {
      const [emoji, label] = name.split(" ") as [string, string];
      return { key: `sec-${i}`, target: { kind: "custom", sectionId: `sec-${i}` }, label, emoji, current: i === 1 };
    }),
  ];
  const selection = {
    selecting: true, selectedCount: 3, endSelection: noop, moveTargets, moveSelectionTo: noop, allPinned: false,
    togglePinSelection: noop, createSectionWithSelection: noop, markSelectionRead: noop, leaveCount: 3,
    askLeaveSelection: noop, leaveConfirm: null, closeLeaveConfirm: noop, confirmLeaveSelection: async () => {},
  } as unknown as SidebarSelection;
  return { data: { formatMessage } as SidebarData, selection };
}

function primeTaskStores() {
  useServerStore.setState({
    current: { id: SERVER_ID, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: OWNER.id, plan: "pro", role: "owner" },
    members: [
      { userId: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, avatarUrl: null, role: "owner" },
      ...MEMBERS.map((name) => ({ userId: `visual-member-${name}`, name, displayName: name[0]!.toUpperCase() + name.slice(1), avatarUrl: null, role: "member" })),
    ],
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({ agents: [], loading: false, loadAgents: async () => {} } as never);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], channelActivity: {} } as never);
}

const TASKS = [1, 2, 3].map((n) => ({
  id: `visual-task-${n}`, messageId: `visual-task-msg-${n}`, channelId: "visual-task-channel", taskNumber: n,
  title: `Task ${n}`, status: "todo", createdById: OWNER.id, createdByType: "user",
})) as unknown as Task[];

async function noBatch(): Promise<BatchOutcome | null> {
  return null;
}

function TasksBar() {
  const [primed, setPrimed] = useState(false);
  useLayoutEffect(() => {
    primeTaskStores();
    setPrimed(true);
  }, []);
  return primed ? (
    <SelectionToolbarDock>
      <TasksSelectionBar tasks={TASKS} runBatch={noBatch} onClear={noop} onGone={noop} />
    </SelectionToolbarDock>
  ) : null;
}

function SidebarBar() {
  const { formatMessage } = useIntl();
  const { data, selection } = sidebarProps(formatMessage as SidebarData["formatMessage"]);
  return <SidebarSelectionBar data={data} selection={selection} />;
}

export function SelectionBarSubmenuCase({ caseId }: { caseId: CaseId }) {
  const sidebar = caseId === "components.sidebar.selection-bar.more-move";
  return (
    <main className="flex h-dvh bg-layer-canvas font-display text-foreground" data-visual-case={caseId}>
      {/* Narrow enough that the bar's menus are in More. */}
      <div className={sidebar ? "relative h-full w-[180px] shrink-0 border-r border-line-seam bg-layer-sidebar" : "relative h-full w-[240px] shrink-0 border-r border-line-seam"}>
        {sidebar ? <SidebarBar /> : <TasksBar />}
      </div>
      <p className="px-6 pt-6 text-body text-ink-2">Goal: ship 1.1 before September 30.</p>
    </main>
  );
}
