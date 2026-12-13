// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ContextMenu, ContextMenuContent, ContextMenuItem } from "@botiverse/raft-ui";

import { TestIntlProvider } from "./helpers/intl";
import { capturePointAnchor } from "../src/components/ui/popupAnchor";
import { NotificationLevelSubmenu } from "../src/components/notifications/NotificationLevelMenu";
import { SidebarRowContextMenu } from "../src/features/sidebar/menus/SidebarRowContextMenu";
import { SidebarCustomSectionAddMenu } from "../src/features/sidebar/sections/SidebarCustomSectionAddMenu";
import { SidebarCustomSectionEmptyLine } from "../src/features/sidebar/sections/SidebarCustomSectionEmptyLine";
import { useNotificationSettingsStore } from "../src/store/notificationSettingsStore";
import type { SidebarData } from "../src/features/sidebar/hooks/useSidebarData";
import type { SidebarViewState } from "../src/features/sidebar/hooks/useSidebarViewState";
import type { SidebarSync } from "../src/features/sidebar/hooks/useSidebarSync";
import type { SidebarItems } from "../src/features/sidebar/hooks/useSidebarItems";
import type { SidebarMenuActions } from "../src/features/sidebar/hooks/useSidebarMenuActions";

// The sidebar's context menus are raft-ui ContextMenus whose open state the
// Sidebar holds (opened at the right-click or long press, closed by its
// DismissBackdrop, its Esc layer and each item's own action).

afterEach(() => {
  cleanup();
  delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
  delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
});

test("NotificationLevelSubmenu is a raft-ui submenu of the row menu: it opens from its trigger, and a level closes it through onDone", async () => {
  // Pre-mark server levels loaded so useEnsureServerLevels does not attempt network fetch.
  useNotificationSettingsStore.setState((s) => ({
    ...s,
    explicit: {
      ...s.explicit,
      "srv-1": { loaded: true, channels: {}, threads: {} },
    },
  }));

  let doneCount = 0;
  const view = render(
    <TestIntlProvider>
      <ContextMenu open>
        <ContextMenuContent aria-label="Row menu">
          <ContextMenuItem data-testid="other-parent-item">Pin</ContextMenuItem>
          <NotificationLevelSubmenu
            target={{ scope: "channel", serverId: "srv-1", channelId: "ch-1" }}
            onDone={() => { doneCount += 1; }}
          />
        </ContextMenuContent>
      </ContextMenu>
    </TestIntlProvider>,
  );

  const trigger = await screen.findByTestId("sidebar-ctx-notification-level");
  assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(screen.queryByTestId("sidebar-ctx-notification-level-menu") === null, true);

  fireEvent.click(trigger);
  await waitFor(() => {
    const submenu = screen.queryByTestId("sidebar-ctx-notification-level-menu");
    assert.equal(submenu !== null, true);
    assert.equal(submenu?.getAttribute("data-slot"), "context-menu-content");
    assert.equal(submenu?.getAttribute("role"), "menu");
  });
  // raft-ui 0.106.2 places a submenu (inline-end of its row, first item level with it); no local side to override it.
  assert.equal(screen.getByTestId("sidebar-ctx-notification-level-menu").getAttribute("data-side"), "inline-end");

  // Choosing a level invokes onDone (which closes the whole menu in the sidebar).
  const choice = screen.getAllByRole("menuitemradio")[0];
  fireEvent.click(choice);
  assert.equal(doneCount, 1);
  view.unmount();
});

test("SidebarRowContextMenu is a raft-ui ContextMenu (role='menu'), absorbs clicks while ctxMenuClickShielded is true, closes when its row detaches, and opens Move to section", async () => {
  const row = document.createElement("div");
  document.body.appendChild(row);
  let pinnedCalls = 0;
  let movedHome = 0;
  let closed = 0;
  const anchor = capturePointAnchor(80, 120, row);

  const makeProps = (opts: { shielded: boolean }) => ({
    data: {
      formatMessage: ({ id }: { id: string }) => id,
      customSections: [],
      ctxMenu: { anchor, type: "channel" as const, id: "ch-1" },
    } as unknown as SidebarData,
    view: {
      ctxMenuClickShielded: opts.shielded,
      capabilities: { archiveChannels: false },
    } as unknown as SidebarViewState,
    sync: {
      clearCtxMenu: () => {},
      closeCtx: () => { closed += 1; },
    } as unknown as SidebarSync,
    items: {
      pinnedRefs: [],
      pinnedAgentIds: [],
    } as unknown as SidebarItems,
    menuActions: {
      contextMovableItem: { kind: "channel", id: "ch-1" },
      contextItemPinned: false,
      ctxChannel: { id: "ch-1", name: "general", type: "public", joined: true },
      ctxHumanDmChannel: undefined,
      ctxDmChannel: undefined,
      ctxAgent: undefined,
      ctxAgentDmChannelId: undefined,
      ctxMuteTarget: undefined,
      toggleContextActivityMute: () => {},
      contextNotificationLevelTarget: null,
      toggleContextChannelPin: () => { pinnedCalls += 1; },
      archiveContextChannel: () => {},
      leaveContextChannel: () => {},
      toggleContextHumanPin: () => {},
      toggleContextDmPin: () => {},
      toggleContextAgentPin: () => {},
      closeContextDm: () => {},
      ctxLounge: undefined,
      toggleContextLoungePin: () => {},
      closeContextLounge: () => {},
      moveContextItemToPinned: () => {},
      moveContextItemToSection: () => {},
      moveContextItemToHome: () => { movedHome += 1; },
      createSectionWithContextItem: () => {},
      contextHomeLabelId: "layout.sidebar.channels",
      contextItemHome: false,
      contextCurrentSectionId: null,
    } as unknown as SidebarMenuActions,
  });

  // While shielded, clicks on menu items must be absorbed by onClickCapture.
  const view = render(
    <TestIntlProvider>
      <SidebarRowContextMenu {...makeProps({ shielded: true })} />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    const menu = screen.queryByRole("menu");
    assert.equal(menu !== null, true);
    assert.equal(menu?.getAttribute("data-slot"), "context-menu-content");
    assert.equal(screen.queryByRole("dialog") === null, true, "SidebarRowContextMenu must never render role='dialog'");
  });
  fireEvent.click(screen.getByRole("menuitem", { name: "layout.sidebar.pin" }));
  assert.equal(pinnedCalls, 0, "shielded menu swallows phantom clicks before menu item runs");

  // Once the shield expires, the items act; the menu's own close request is the item's (closeCtx), not Base UI's.
  view.rerender(
    <TestIntlProvider>
      <SidebarRowContextMenu {...makeProps({ shielded: false })} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "layout.sidebar.pin" }));
  assert.equal(pinnedCalls, 1);
  assert.equal(screen.queryByRole("menu") !== null, true, "an item press does not close the menu behind the Sidebar's back");

  // Move to section ▸ opens its submenu, and its items act.
  const moveTrigger = screen.getByTestId("sidebar-ctx-move-to-section");
  assert.equal(moveTrigger.getAttribute("aria-haspopup"), "menu");
  fireEvent.click(moveTrigger);
  await waitFor(() => {
    assert.equal(screen.queryByTestId("sidebar-move-to-home") !== null, true);
  });
  assert.equal(screen.queryByRole("menu", { name: "layout.sidebar.moveToSection" }) !== null, true);
  assert.equal(screen.getByRole("menu", { name: "layout.sidebar.moveToSection" }).getAttribute("data-side"), "inline-end", "raft-ui's submenu placement, not a local side");
  fireEvent.click(screen.getByTestId("sidebar-move-to-home"));
  assert.equal(movedHome, 1);

  // Removing the row it was opened on closes the menu, with no scroll or resize.
  assert.equal(closed, 0);
  act(() => {
    row.remove();
  });
  await waitFor(() => {
    assert.equal(closed, 1, "detaching the anchored row closes the menu");
  });

  view.unmount();
});

test("a channel row's menu copies the bare channel name to the clipboard; a DM row's menu has no Copy channel name", async () => {
  const row = document.createElement("div");
  document.body.appendChild(row);
  const written: string[] = [];
  const hadClipboard = Object.prototype.hasOwnProperty.call(navigator, "clipboard");
  const previousClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  let cleared = 0;
  const anchor = capturePointAnchor(80, 120, row);
  const props = (ctxMenu: { type: "channel" | "dm"; id: string }) => ({
    data: { formatMessage: ({ id }: { id: string }) => id, customSections: [], ctxMenu: { anchor, ...ctxMenu } } as unknown as SidebarData,
    view: { ctxMenuClickShielded: false } as unknown as SidebarViewState,
    sync: { clearCtxMenu: () => { cleared += 1; }, closeCtx: () => {} } as unknown as SidebarSync,
    items: { pinnedRefs: [], pinnedAgentIds: [] } as unknown as SidebarItems,
    menuActions: {
      contextMovableItem: null,
      ctxChannel: ctxMenu.type === "channel" ? { id: "ch-1", name: "launch-week", type: "private", joined: true } : undefined,
      ctxDmChannel: ctxMenu.type === "dm" ? { id: "dm-1", name: "dm-1", type: "dm" } : undefined,
      contextNotificationLevelTarget: null,
      toggleContextChannelPin: () => {},
      toggleContextDmPin: () => {},
      closeContextDm: () => {},
    } as unknown as SidebarMenuActions,
  });

  try {
    const view = render(
      <TestIntlProvider>
        <SidebarRowContextMenu {...props({ type: "channel", id: "ch-1" })} />
      </TestIntlProvider>,
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "layout.sidebar.copyChannelName" }));
    await waitFor(() => {
      assert.deepEqual(written, ["launch-week"], "the bare name, as #launch-week refers to it");
    });
    assert.equal(cleared, 1, "the item closes the menu");

    view.rerender(
      <TestIntlProvider>
        <SidebarRowContextMenu {...props({ type: "dm", id: "dm-1" })} />
      </TestIntlProvider>,
    );
    await screen.findByRole("menuitem", { name: "layout.sidebar.closeChat" });
    assert.equal(screen.queryByRole("menuitem", { name: "layout.sidebar.copyChannelName" }) === null, true, "a DM has no channel name to copy");
    view.unmount();
  } finally {
    row.remove();
    if (hadClipboard) Object.defineProperty(navigator, "clipboard", { configurable: true, value: previousClipboard });
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
  }
});

test("a custom section's + is a menu of Add conversations… and Create channel…; without create it adds directly; the empty line adds (task #589)", async () => {
  const added: string[] = [];
  const created: string[] = [];
  const onAdd = (id: string) => { added.push(id); };
  const onCreate = (id: string, surface: string) => { created.push(`${id}:${surface}`); };
  const view = render(
    <TestIntlProvider>
      <SidebarCustomSectionAddMenu sectionId="mobile" sectionName="Mobile" onAddConversations={onAdd} onCreateChannel={onCreate} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("sidebar-custom-section-add"));
  await waitFor(() => {
    assert.equal(screen.queryByTestId("sidebar-custom-section-add-menu") !== null, true);
  });
  assert.deepEqual(screen.getAllByRole("menuitem").map((item) => item.textContent), ["Add conversations", "Create channel"]);
  fireEvent.click(screen.getByTestId("sidebar-custom-section-create-channel"));
  assert.deepEqual(created, ["mobile:section_header"]);
  fireEvent.click(screen.getByTestId("sidebar-custom-section-add"));
  await waitFor(() => {
    assert.equal(screen.queryByTestId("sidebar-custom-section-add-conversations") !== null, true);
  });
  fireEvent.click(screen.getByTestId("sidebar-custom-section-add-conversations"));
  assert.deepEqual(added, ["mobile"]);

  view.rerender(
    <TestIntlProvider>
      <SidebarCustomSectionAddMenu sectionId="mobile" sectionName="Mobile" onAddConversations={onAdd} onCreateChannel={null} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("sidebar-custom-section-add"));
  assert.deepEqual(added, ["mobile", "mobile"], "one item is no menu: the + opens Add conversations…");
  assert.equal(screen.queryByTestId("sidebar-custom-section-add-menu") === null, true);
  view.unmount();

  render(
    <TestIntlProvider>
      <SidebarCustomSectionEmptyLine sectionId="design" onAddConversations={onAdd} />
    </TestIntlProvider>,
  );
  const line = screen.getByTestId("sidebar-custom-section-empty-add");
  assert.equal(line.tagName, "BUTTON");
  assert.equal(line.textContent, "Add conversations");
  fireEvent.click(line);
  assert.deepEqual(added, ["mobile", "mobile", "design"]);
});
