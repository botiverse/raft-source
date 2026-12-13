# features/sidebar

The app's left sidebar: the Chat tab's sections (Pinned, joint channels,
Channels, Direct Messages, custom sections), the Computers rail, the
settings sub-nav, their context menus and drag and
drop. One component per file, named exports, no index files.

- Entry: `Sidebar.tsx`, the named export `Sidebar` (`memo`'d), rendered by
  `components/layout/MainLayout.tsx` (the shell's sidebar column, inline on a
  phone) and by `visual-testing/VisualTestingCases`. It only composes: it
  calls the hooks below in a fixed order, each taking the results of the
  earlier ones (`data`, `view`, `sync`, ...), and renders the parts with them.
  Keep that order: together the hooks are one component's hook sequence.
- `hooks/`: `useSidebarData` (store reads, flags, dialog / menu / drag state),
  `useSidebarViewState` (section menus, collapsed state, permissions, rail
  mode, sort modes), `useSidebarSync` (effects: inbox reset, order ids, unread
  summary, route auto-expand, Escape), `useSidebarRowHandlers` (select / open /
  context-menu handlers, menu placement), `useSidebarRoute` (selection by
  route, settings sub-nav), `useSidebarCreateActions`, `useSidebarItems` (what
  each section lists), `useSidebarProjection` (reveal on navigation, unread
  flags, DM list, drag projection, row counts), `useSidebarDnd` (pin / section
  / drag mutations and handlers), `useSidebarHomeEntries`,
  `useSidebarMenuActions` (context-menu targets and actions, dialog handlers),
  `useSidebarBrowserInUse` (the built-in browser's marks, rows and folded
  heads), `useSidebarSelection` (multi-select mode: the rows in order, the
  ticked rows, the bar's actions).
- Parts: `SidebarTopBar.tsx`, `SidebarDialogs.tsx`,
  `sections/SidebarChatSections.tsx` (the Chat sections in their drag
  context), `rows/SidebarHomeEntries.tsx`,
  `computers/SidebarComputersRail.tsx`, and `menus/` (the row, section and
  surface context menus). They hold no hooks of their own.
- `rows/`: the per-row leaves, each `memo`'d or subscribing to only its own
  slice so a message or status push re-renders one row, not the Sidebar
  (`ChannelRow`, `DmRow`, `AgentDmRow`, `SidebarPeerRowBody`,
  `ChannelUnreadSegments`, `SidebarActivityMutedMark`, `SidebarAgentMeta`,
  `SidebarAgentActivityBadge`, `SavedNavCount`, `DraftsNavCount`,
  `SidebarBrowserInUseMark`: the built-in browser's kept pages of a conversation
  off screen play sound or use the mic / camera, a row's and a folded section
  head's optional `browserInUse` prop, from `hooks/useSidebarBrowserInUse`
  over `webPreview/browserInUseStore` (Raft Desktop's `tabs.list.onInUse`;
  rules in `sidebarBrowserInUse.ts`: never the route's conversation, a folded
  head's is its rows' together; also on `AgentLoungeRow`; it also publishes
  which conversations have a row, `setBrowserMarkable`, as the shell keeps
  a page using a device only for those);
  `SidebarCellList` and `SidebarRowsSkeleton` (raft-ui SidebarItems with an
  avatar or a glyph-box lead; also the boot frame's); `sidebarRowClasses.ts`
  (`sidebarItemClass`, `SIDEBAR_ROW_TRAILING_CLASS`, and
  `SIDEBAR_SECTION_ROWS_CLASS`, a section's column of rows).
- `computers/`: the Computers rail (`ComputersRailList`, `ComputerRow`,
  `ComputerRowBody`); each row subscribes to its own machine.
  `ComputerRowSkeleton` is a row while the list loads, from the row's parts
  (`computerRowClasses.ts`), as many as last time (`useSidebarData`'s
  `rememberedComputerRows`); the head has no count until the list is read.
- `sections/`: the section heads (`SidebarSectionHeader`,
  `SidebarSectionToggle`, `SidebarSectionChevronIcon`,
  `SidebarSectionDescription`; the empty lines `SidebarPinnedEmptyHint` and
  `SidebarJointEmptyLine`, whose `reserved` box a loading section keeps), `SortableSidebarSection` and the drag-handle
  context it provides to the toggle (`sidebarSectionDragHandleContext.ts`),
  and `sidebarSortSections.ts` (sort modes and their labels, the system
  section order, `sidebarSectionOrderKey`; also `SidebarSortMenu` and
  `SectionSortModeMenuItem`'s). The heads are raft-ui's parts:
  `tests/sidebarSectionControls.contract.test.ts` fails on a wrapper of our own.
  `SidebarPinnedEmptyHint` (Pinned's empty hint, or its invisible box while
  the pins are read) and `PendingSidebarSkeleton` (the sidebar of the boot
  frame, `components/layout/PendingServerLayout`: the loaded sidebar's Saved
  row, section heads and columns with remembered row counts; a section the
  person folded is its folded head alone, from the same per-person setting
  the loaded sidebar reads, `sidebarCollapsedSections`).
- A custom section's + (task #589): `sections/SidebarCustomSectionAddMenu` (a
  leaf with its own open state, as `SidebarSortMenu`): a menu of Add
  conversations… and Create channel… (a raft-ui DropdownMenu; a Drawer bottom
  sheet on a phone; without the right to create a channel the + opens Add
  conversations… directly). The section's right-click menu starts with the
  same two, and an empty custom section's line is the button
  `sections/SidebarCustomSectionEmptyLine`. Add conversations… is the New
  section dialog's step 2 on its own (`sectionDialog` `add` with `standalone`:
  Cancel, no step line, only what is shown elsewhere, each saying where:
  `sectionAddCandidates.ts`); Create channel… is Create channel with "Place in
  sidebar" chosen on that section (`showCreateChannel` holds the section;
  `components/channel/newChannelSidebarSection.ts` writes the placement once
  the channel exists). Channels' + still only creates; Pinned has none.
  Guards: `tests/sidebarCustomSectionAdd.test.ts`,
  `tests/sidebarContextMenus.behavior.test.tsx`.
- `dnd/`: `SortableSidebarItem`, `SidebarDndContainer`,
  `SidebarDndProjectionMeasurements`, the drag ids and collision/drop-edge
  helpers (`sidebarDragIds.ts`) and the drag transforms
  (`sidebarDragTransform.ts`). The live projection during a drag is a store
  per Sidebar (`sidebarDndProjectionStore.ts`,
  `data.sidebarDndProjectionStore`), not Sidebar state: each section reads
  its own container through `SidebarDndProjectedCount` (visibility, count)
  and `SidebarDndProjectedItems` (rows), so a move renders only the sections
  it changes, never the Sidebar (~~`tests/sidebarDragRenders.behavior.test.tsx`~~ (removed in the [web DOM test prune](../../../../../docs/development/README.md#web-dom-test-prune-2026-11))).
  The drag model itself (containers, projection, reserved height) is
  `components/layout/sidebarDnd.ts`.
- Here too: `sidebarContextMenu.ts` (menu target types, `SidebarCtxKind`,
  `SidebarLongPress`, a row's key and button in the DOM), `sidebarDisplayItems.ts`, `sidebarOrderIds.ts`,
  `expandSidebarSections.ts`.
- Multi-select mode (task #376; `selection/`): tick several rows, then act on
  them from a bar at the bottom of the list. A row's key is its drag id
  (`channel:<id>`, `agent:<id>`), the id `SortableSidebarItem` draws as
  `data-sidebar-drag-item`.
  - State: `selection/sidebarSelection.ts` (pure: toggle, a Shift-click's run
    over the rows on screen, a section's box, what a click means), kept in
    `useSidebarData` (`sidebarSelection`) and read per server, so a selection
    made on another server is none; `useSidebarSelection` clears it on a server
    switch. Toggling re-renders the Sidebar as opening a row's menu does; each
    memo'd row gets the primitive `selectionChecked` (`true` / `false` while
    selecting, `null` otherwise).
  - Entering: Shift-click a row; a row's menu › Move to section ▸ Select
    several to move… (`CtxMenu.rowKey`); a section's menu › Select
    conversations… (nothing ticked). ⌘/Ctrl-click is Open in new window
    (features/objectWindows) and never ticks a row, with or without ⌥.
  - While selecting: `SortableSidebarItem` `onRowClick` sees every row click
    first (capture) and `useSidebarRowHandlers` `handleRowSelectionClick`
    takes it, so a row ticks and never opens; rows carry `role="checkbox"`
    (`rows/sidebarRowSelection.ts`) with `rows/SidebarRowCheckbox` before the
    glyph and `fill-cell-selected` when ticked (never the yellow sticker); an
    open section's head has `sections/SidebarSectionSelectBox` in place of its
    controls (a folded one says "· N selected"); no row has a menu or is
    picked up for a drag; ↑ ↓ move focus between rows (Shift ticks).
  - The bar: `selection/SidebarSelectionBar` (raft-ui SelectionToolbar in its
    Dock, as the Tasks page's): Move to ▾ (each row's default section,
    Pinned, the custom sections, New section), then Mark as read, Pin / Unpin
    and Leave, which are in More in the sidebar's width. Each is the row
    menu's own rule for many rows (`selection/sidebarSelectionEntries.ts`).
    Leave asks first and covers only public channels you joined
    (`canBulkLeaveChannel`: a private or external one, and #all, are left
    alone and counted in the question).
  - A move is ONE sidebar-order write (`store/sidebarSections`
    `sidebarBulkMoveUpdate`); its toast offers Undo
    (`selection/sidebarBulkMoveToast.ts`), which puts each moved row back in
    its place on the order as it is then (`sidebarBulkMoveUndoUpdate`). New
    section creates the section with the rows in it, with no second step
    (`useSidebarDnd` `createCustomSection` `moveEntries`); its Undo takes the
    empty section back too.
  - Ending: any action that completes, × , Escape (a `selection` shortcut
    layer, so an open menu or dialog takes Escape first), another server.
    Focus goes back to the row the selection started from when ending left it
    nowhere.
  - Not yet: dragging the ticked rows as a group (no row drags while
    selecting), Notifications, Archive and Close conversation for several
    rows, a context menu for the selection.
  - Guards: `tests/sidebarSelection.test.ts`, `tests/sidebarSections.test.ts`
    (the bulk move and its Undo), `tests/sidebarMultiSelect.behavior.test.tsx`
    here. Screenshots: `visual-testing/sidebar-multiselect/` (the real Sidebar
    on fixture stores; `?state=` presses its way to each state).
- Still in `components/layout/` and moving here later: the sort
  (`sidebarSort.ts`, `SidebarSortMenu`), drag model (`sidebarDnd.ts`),
  visibility, focus, collapsed-state and row-count helpers
  (`sidebarChannelVisibility`, `sidebarChannelFocus`,
  `sidebarCollapsedSections`, `sidebarSectionRowCounts`,
  `sidebarEmptySectionVisibility`,
  `sidebarDmContext`, `sidebarMachineOrder`, `agentDmProfileSource`), the
  custom-section dialogs (`SidebarSectionDialog`,
  `SidebarSectionAddConversationsDialog`, `SidebarSectionEmojiPicker`), the
  menu items (`MoveToSectionMenuItem`, `SectionSortModeMenuItem`,
  `SidebarReadToggleMenuItem`), `AgentLoungeRow`, `QuietUnreadDot`, `StaleCountsNotice`,
  `WorkingNowSummary`, `TabRootBar`, `NotificationTrigger`. None of them
  imports this directory's `Sidebar.tsx`.
- State: `channelStore`, `messageStore` (unread, drafts), `agentStore`,
  `machineStore`, `serverStore`, `uiStore`, `inboxStore`, `markedUnreadStore`,
  `store/sidebarSections` (custom sections and placement) and
  `utils/sidebarPinnedRefs`; the saved order loads with the server
  (`serverStore`, `GET /servers/:id/sidebar-order`).
- Agent Lounge v0 (`agent_lounge_v0`, never for a Guest): a Lounge is its own
  row (`components/layout/AgentLoungeRow`, "{Name}'s Lounge" with the
  LoungeAvatar), not a sub-row of its agent's DM row. `useSidebarItems`
  builds `loungeEntryById` from `channelStore.loungeChannels` and what the DM
  list said (`GET /channels/dm?include=lounges`, `readDmListAnswer`): the
  agent DM rows' `lounge` summaries, and `channelStore.dmlessLounges`, the
  Lounges it lists of agents this person has no DM with (no DM row is made
  up for one; an agent's DM row summary comes first, `findAgentLoungeSummary`,
  so an agent never has two). `useSidebarProjection` lists the `listed` ones
  (the server's `listed`: you follow a thread there; or you were mentioned
  there; from an older server that does not send `listed`, once you joined:
  `isAgentLoungeListed`) in Direct Messages, sorted with the
  DMs by the section's mode (in manual order after the DMs: the row is not
  draggable and has no place in `dmOrder`), whether or not the DM row is
  shown. A person is not a member of a Lounge: their unread and @ there are
  those of the threads they follow, wherever a row, a menu or a section dot
  reads them (`agentLoungeUnread`, the one place; `useAgentLoungeUnread` for
  a row, `useLoungeUnreadStores` for the parent's narrowed flags). The
  summary is a snapshot (it changes only when the DM list is read again), so
  it is shown only until the followed-thread list has been answered
  (rwFreshness `followed.answered`); from then on the live followed
  threads replace it (their unread replies: a reply raises the count, a read
  lowers it), never added to it. While the person is still a member
  (`joined`), the Lounge channel's own live count is added, as the summary
  counted it; for anyone else that count is left out. From an older server
  (no `listed`): the channel's live count, else the summary.
  `store/loungeFollowListing` is the one place that keeps `listed` up with
  follows between two reads of the DM list: it watches the thread store's own
  record of a follow or an unfollow (its overrides, so every surface that
  follows is covered), a message of the person's own (the send), the
  followed-thread list once the server has answered it (threads the server
  followed for them; never its saved copy) and the server's frame for a
  follow made anywhere (`notification_prefs:updated`, type `thread`, of this
  server only). A follow it can place lists the Lounge at once. Where the DM
  list could say more (an unfollow in a Lounge, a thread whose channel is not
  known here, a Lounge the client holds no summary of) it asks for that list
  again, debounced, once per unknown conversation (once more after a failed
  read, for an event that names none too), and only where the answer could
  matter: the Lounge flag is on, the person is not a Guest, and the server
  says `listed` (`requestDmList`). A thread inside a task's own conversation
  counts in the task's channel, as on the server (`listingChannel`). A DM
  list answer then settles it both ways (`hydrateDmChannels`): the Lounge's
  own row takes its summary's `listed`, on or off, unless a thread was
  followed there after that answer was asked for.
  A menu reads a Lounge as its row does (`SidebarReadToggleMenuItem`
  `lounge` / `alsoLounge`): unread or a mention in the threads followed
  there, never its channel's own count.
  Pinned is `channel:<lounge id>` (Pinned shows it instead, no
  duplicate; the server must accept Lounge ids in pins); no custom sections.
  Its menu is the `lounge` type: Mark all as read (the Lounge with the
  threads followed there; only while something is unread), Pin, Close; no
  Mark as unread (what is unread in a Lounge is a thread) and no Mute (one
  muted before keeps its Unmute, `canToggleActivityMute`). Close is a closed DM's (`useSidebarSync` `closeDm`): the Lounge's
  channel id goes in `sidebarOrder.hiddenDmIds` (the server accepts Lounge
  ids there). Like a closed DM it shows again while it has unread or a
  mention for you (display only), and opening it (its channel route) or
  posting there yourself (`reopenDmAfterOwnReply`) takes it off the list.
- Lounge default entry: for an agent that offers a Lounge (flag on, not a
  Guest, `agentOffersLounge`, agent in the directory) the agent has ONE row:
  `useSidebarItems` `agentLoungeByAgentId` (a `SidebarAgentLounge`) goes to
  its DM row (`DmRow` / `AgentDmRow` `lounge`), which then reopens the side
  last open for that agent (`handleSelectAgentLounge`): the DM, as a DM row's
  click opens it, when that side was "private" and the agent has a DM; else
  the Lounge (the known Lounge, else `useOpenAgentLounge` makes it), also the
  first time. The side is kept in this browser per person, server and agent
  (`components/agent/agentConversationSideMemory`, written by `ChatPanel`
  whenever it shows the agent's DM or Lounge with the avatar's menu, however it was
  opened; an unreadable value is the Lounge). The row adds the Lounge's unread and @ (`rows/useAgentLoungeRowUnread`;
  a Lounge muted before adds no count), one count per side with unread, so the
  row says where it is (`SidebarPeerRowBody` `dmSideUnread` / `loungeSideUnread`: the DM's after a lock, the
  Lounge's after the sofa, both side by side; unread that belongs to neither side
  is the plain total with no icon, never nothing; the click is not sent to the side
  with unread, #proj-desktop:#59), and is selected in either conversation. Its
  Lounge row is dropped while a DM row of the agent is listed anywhere
  (`useSidebarProjection` `agentIdsWithDmRow`); without one, the listed
  Lounge keeps its place drawn as the agent's row with the Lounge's menu. A
  pinned Lounge is the agent's row in Pinned (and takes its DM out of the
  other sections, `pinnedLoungeAgentIds`) unless the agent is pinned too,
  then the agent's row stands for it. Menus act on the row's own
  conversation (the DM for a DM row) except: Mark as read clears both, and
  Close hides both (`closeDm(...ids)`). Links, `nav.toDm`, profile Message,
  members and search still open the DM. Guard:
  `src/features/sidebar/tests/agentLoungeSidebarEntry.behavior.test.tsx`
  (recording the side: `src/features/channel/tests/agentConversationSwitch.behavior.test.tsx`).
- Tests live in `packages/web/tests/` and `tests/` here (`sidebar*`, `sidebarMultiSelect`, plus `agentLoungeSidebar`,
  `agentPinnedDmProfileSource`, `appBotBadgeLists`, `savedNavCount*`,
  `drafts`, `computerUpgrade*`, `computerVersionNotice`, `pendingServerLayout`,
  `threadUnreadSidebar`, `layoutNamespace.i18n`, `phoneTab*`,
  `searchSidebarChannelFocus`, `jointChannelCreateEntry`); the unread display
  rules are `packages/shared/contract-cases/unread`. Run named files with
  `pnpm --filter @botiverse/raft-web test:dom <files>`.
