import "./helpers/domSetup";
import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import type { useAppNavigate } from "../src/hooks/useAppNavigate";
import type { MessageSearchResult } from "../src/features/search/searchResultTypes";
import { useSearchResultActions } from "../src/features/search/useSearchResultActions";

import { useProfileStore } from "../src/store/profileStore";
import { useThreadStore } from "../src/store/threadStore";
import { openMessagePlace } from "../src/utils/messagePlace";
import type { MessagePlaceNav } from "../src/utils/messagePlace";

// #11969 review: "Open message" on a task message in an agent's activity is
// clicked from that agent's profile panel. The route moves to the task's
// conversation, but the focus is set before React applies it, so the
// store→URL sync it triggers saw the old profile still open and wrote
// `profile=` back onto the task URL (a second history entry, the profile
// stacked over the task dialog). The side panels follow the new URL first.

const originalProfile = useProfileStore.getState();
const originalThread = useThreadStore.getState();

afterEach(() => {
  cleanup();
  useProfileStore.setState(originalProfile, true);
  useThreadStore.setState(originalThread, true);
  window.history.replaceState(null, "", "/");
});

test("a task message opened from an agent's profile panel closes the panel and lands on the message", () => {
  window.history.replaceState(null, "", "/channel/ch-agents?profile=agent:agent-1");
  useProfileStore.setState({ profileType: "agent", profileId: "agent-1" });

  const taskUrl = "/channel/ch-general?task=ch-general:task:task-7";
  const nav: MessagePlaceNav = {
    toMessage: () => assert.fail("not a channel message"),
    toDmMessage: () => assert.fail("not a DM message"),
    toThreadMessage: () => assert.fail("not a thread reply"),
    toTaskConversation: (_channel, _task, _kind, onNavigated) => {
      // As guardedNavigate: the URL has moved, React has not rendered it yet.
      window.history.pushState(null, "", taskUrl);
      onNavigated?.();
    },
  };

  openMessagePlace({
    kind: "task",
    taskId: "task-7",
    parentChannelId: "ch-general",
    parentRouteKind: "channel",
    conversationChannelId: "ch-task-7",
    messageId: "msg-3",
  }, nav);

  assert.equal(useProfileStore.getState().profileId, null, "the profile panel the click came from closes");
  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-7");
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "msg-3", "the dialog lands on the message");
});

// cs113: a hit in a task's own conversation, picked in the ⌘K overlay. The
// overlay is a raft-ui Dialog at layer 1 and the task dialog one at layer 0,
// and the right-panel URL sync is held while the overlay is up. Opened in
// place, the task dialog sat under the overlay, and closing the overlay (back
// to a background URL with no `task=`) closed it too: the hit could never be
// read. The overlay goes to the task's place instead, replacing its own entry.

function searchWrapper({ children }: { children: ReactNode }) {
  return <TestIntlProvider><MemoryRouter initialEntries={["/s/acme/search?q=deploy"]}>{children}</MemoryRouter></TestIntlProvider>;
}

function taskHit(parentChannelType: MessageSearchResult["parentChannelType"]): MessageSearchResult {
  return { id: "msg-3", channelId: "ch-task-7", channelType: "task", parentChannelId: "ch-host", parentChannelType, taskId: "task-7" } as MessageSearchResult;
}

function renderSearchActions(activateResultsInChat: boolean, nav: Partial<ReturnType<typeof useAppNavigate>>) {
  const ref = <T,>(current: T) => ({ current });
  return renderHook(() => useSearchResultActions({
    activateResultsInChat,
    scope: null,
    slug: "acme",
    searchShortcutSource: null,
    railSearchSource: null,
    queryParam: "deploy",
    deferUntilQuery: false,
    channelIdParam: "",
    query: "deploy",
    visibleSearchParams: new URLSearchParams("q=deploy"),
    location: { pathname: "/s/acme/search", search: "?q=deploy", hash: "", state: null, key: "k" },
    navigate: () => assert.fail("the hit opens through nav"),
    nav: nav as ReturnType<typeof useAppNavigate>,
    closeThread: () => {},
    rememberCurrentSearchQuery: () => {},
    rememberMessageResultsSearchQuery: () => {},
    rememberSearchEntityOpen: () => {},
    rememberOpenedChannel: () => {},
    keepRestoredResultsInViewRef: ref(false),
    searchSurfaceRef: ref("overlay"),
    selectedIndexHintRef: ref(0),
    setSelectedResultIdentity: () => {},
    resultClickTimerRef: ref<number | null>(null),
    entityResultClickTimerRef: ref<number | null>(null),
    pendingEntityResultRef: ref(null),
    setChannelContextMenu: () => {},
  }), { wrapper: searchWrapper });
}

test.each([
  ["channel", "channel", "ch-task-7"],
  ["dm", "dm", "ch-task-7"],
  ["joint", "channel", null],
] as const)("from the ⌘K overlay, a task hit in a %s leaves the overlay for the task's place, replacing its entry, the dialog on the hit", async (parentType, routeKind, conversationChannelId) => {
  const visits: Array<{ url: string; replace: boolean }> = [];
  const hook = renderSearchActions(true, {
    toTaskConversation: (parentChannelId, taskId, kind, onNavigated, opts) => {
      // As guardedNavigate: the URL moves (the overlay's route is left), then onNavigated.
      const url = `/s/acme/${kind}/${parentChannelId}?task=${parentChannelId}:task:${taskId}`;
      visits.push({ url, replace: !!opts?.replace });
      window.history.replaceState(null, "", url);
      onNavigated?.();
    },
  });

  await hook.result.current.openResultInChat(taskHit(parentType));

  assert.deepEqual(visits, [{ url: `/s/acme/${routeKind}/ch-host?task=ch-host:task:task-7`, replace: true }], "the route leaves /search in the overlay's entry, so the overlay closes and Back does not bring it back");
  const taskModal = useThreadStore.getState().taskModal;
  assert.equal(taskModal?.taskId, "task-7");
  assert.equal(taskModal?.threadChannelId, conversationChannelId, "a joint channel's conversation is the dialog's to resolve");
  assert.equal(taskModal?.focusedMessageId, "msg-3", "the dialog lands on the hit");
});

test("on the full search page, a task hit still opens its dialog over the page", async () => {
  const hook = renderSearchActions(false, {
    toTaskConversation: () => assert.fail("the full page stays where it is"),
  });

  await hook.result.current.openResultInChat(taskHit("channel"));

  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-7");
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "msg-3");
});
