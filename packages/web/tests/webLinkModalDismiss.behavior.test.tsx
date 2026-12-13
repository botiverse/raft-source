import "./helpers/domSetup";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Announcement, DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { AppLinkBlockCard } from "../src/components/message/AppLinkBlockCard";
import { AppLinkChip } from "../src/components/message/AppLinkChip";
import { MessageCardBody } from "../src/components/message/MessageCardBody";
import { AgentAppGrantsRow } from "../src/components/agent/AgentAppGrantsRow";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import api from "../src/api/client";
import { useServerStore } from "../src/store/serverStore";
import type { AppLinkResult } from "../src/components/message/useAppLinkPreviews";
import type { AppLinkBlockResult } from "../src/components/message/useMessageLinkCards";
import { WebLinkRouter } from "../src/features/webPreview/WebLinkRouter";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { useNativeViewPlaceholder } from "../src/features/webPreview/useNativeViewPlaceholder";
import { openAppBeside, openCardLinkBeside, openWebLinkBehind, openWebLinkBeside, registerWebPreviewOverlayDismisser } from "../src/features/webPreview/webLinkOpen";
import { APP_TAB_LINK_ATTRIBUTE, WEB_LINK_ATTRIBUTE } from "../src/features/webPreview/webLinkRouting";
import { useOverlayCovers } from "../src/features/webPreview/webPreviewOverlays";
import { WEB_PREVIEW_HOST_ATTRIBUTE, webPreviewHostOf } from "../src/features/webPreview/webPreviewStore";
import { useAnnouncementStore } from "../src/store/announcementStore";
import { openLegacyTaskPanel, useLegacyTaskPanelStore } from "../src/store/legacyTaskPanelStore";
import type { Task } from "../src/store/taskStore";
import { useThreadStore } from "../src/store/threadStore";
import { writeWebLinkOpenPreference } from "../src/store/webLinkOpenPreference";
import { TestIntlProvider } from "./helpers/intl";

const CONVERSATION = "c-main";
const APP_URL = "https://stamp.build/github/botiverse/slock/pull/1";

function installShellMock(order: string[]) {
  const intents: DesktopWebPreviewTabIntent[] = [];
  const tabs = {
    open: () => {},
    activate: () => {},
    close: () => {},
    closeAll: () => {},
    back: () => {},
    forward: () => {},
    reload: () => {},
    setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: {
      get: async () => ({ browsers: [] }) satisfies DesktopWebPreviewTabList,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => {
        order.push(`dispatch:${intent.type}:taskModal=${useThreadStore.getState().taskModal !== null}:ann=${useAnnouncementStore.getState().pending.length}`);
        intents.push(intent);
        return {
          revision: intents.length,
          browsers: [{
            owner: CONVERSATION,
            activeId: "m1",
            tabs: [{ id: "m1", url: intent.type === "open" ? intent.url : null, title: "", loading: true }],
          }],
        };
      },
      present: () => {},
      onChange: () => () => {},
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
  mirrorBrowserTabsList(tabs.list, "user-1");
  return intents;
}

function makeAnnouncement(id: string): Announcement {
  return {
    id,
    title: "What's new",
    pages: [{ body: "Update notes" }],
    cta: null,
    image: null,
    label: null,
    displayMode: "dialog",
    deliveryVersion: 1,
  };
}

function mountChannelHost(inert = false): HTMLElement {
  const wrapper = document.createElement("div");
  if (inert) wrapper.setAttribute("inert", "");
  const host = document.createElement("div");
  host.setAttribute(WEB_PREVIEW_HOST_ATTRIBUTE, CONVERSATION);
  wrapper.append(host);
  document.body.append(wrapper);
  return wrapper;
}

beforeEach(() => {
  resetInstalledApps();
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null, addressFocus: {}, find: {} });
  useThreadStore.setState({ taskModal: null });
  useLegacyTaskPanelStore.getState().closeLegacyTask();
  useAnnouncementStore.getState().reset();
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  mirrorBrowserTabsList(null, null);
  useThreadStore.setState({ taskModal: null });
  useLegacyTaskPanelStore.getState().closeLegacyTask();
  useAnnouncementStore.getState().reset();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
});

it("closes an open task modal BEFORE dispatching App-tab open (even while host root is inert), and clears overlay returnFocus", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(true);
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 1 },
  });
  const unsub = useThreadStore.subscribe((s) => {
    if (s.taskModal === null) order.push("closeTaskModal");
  });

  const overlay = document.createElement("div");
  overlay.setAttribute("data-raft-ui-overlay", "");
  const link = document.createElement("a");
  link.href = APP_URL;
  link.setAttribute(WEB_LINK_ATTRIBUTE, "");
  link.setAttribute(APP_TAB_LINK_ATTRIBUTE, "");
  overlay.append(link);
  document.body.append(overlay);

  const openSpy = vi.fn();
  const realOpen = window.open;
  window.open = openSpy as typeof window.open;
  try {
    render(<WebLinkRouter />);
    await act(async () => {
      fireEvent.click(link);
      await Promise.resolve();
    });
    expect(useThreadStore.getState().taskModal).toBeNull();
    expect(intents).toHaveLength(1);
    expect(intents[0]).toEqual({ type: "open", owner: CONVERSATION, url: APP_URL, app: { origin: "https://stamp.build" } });
    expect(order[0]).toBe("closeTaskModal");
    expect(order[1]).toBe("dispatch:open:taskModal=false:ann=0");
    expect(openSpy).not.toHaveBeenCalled();

    // Closing the browser should NOT focus the link that lived inside the dismissed modal.
    const focusSpy = vi.spyOn(link, "focus");
    useBrowserTabsStore.setState({ browsers: {} });
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    unsub();
    window.open = realOpen;
  }
});

it("closes an active What's new dialog locally (without markRead) before opening an App tab, while leaving sidebar announcements alone", () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(true);
  const channelLink = document.createElement("a");
  channelLink.href = APP_URL;
  document.querySelector(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`)!.append(channelLink);

  // Dialog mounted in DOM -> closed locally before dispatch.
  const modal = document.createElement("div");
  modal.setAttribute("data-testid", "announcement-modal");
  document.body.append(modal);
  useAnnouncementStore.setState({ pending: [makeAnnouncement("ann-1")], markedReadIds: [] });

  expect(openAppBeside(APP_URL, channelLink, ["app.raft.build"])).toBe(true);
  expect(useAnnouncementStore.getState().pending).toEqual([]);
  expect(useAnnouncementStore.getState().markedReadIds).toEqual([]);
  expect(order[0]).toBe("dispatch:open:taskModal=false:ann=0");
  expect(intents).toHaveLength(1);

  // Non-modal sidebar announcement (no [data-testid="announcement-modal"]) stays pending.
  modal.remove();
  useAnnouncementStore.setState({ pending: [makeAnnouncement("ann-2")], markedReadIds: [] });
  expect(openAppBeside(APP_URL, channelLink, ["app.raft.build"])).toBe(true);
  expect(useAnnouncementStore.getState().pending.map((a) => a.id)).toEqual(["ann-2"]);
});

it("does NOT dismiss the task modal when there is no conversation host on screen (e.g. /tasks route)", () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 1 },
  });
  const link = document.createElement("a");
  link.href = APP_URL;
  document.body.append(link);

  expect(webPreviewHostOf(link)).toBeNull();
  expect(openAppBeside(APP_URL, link, ["app.raft.build"])).toBe(false);
  expect(useThreadStore.getState().taskModal).not.toBeNull();
  expect(intents).toHaveLength(0);
});

// Every link to an App installed on this Server opens as that App's tab, not only a card's (Kirby, design): the
// installed Apps' origins (installedApps.ts), matched exactly.
const INSTALLED = "https://deck.example.test";

function installApps(...origins: string[]) {
  useInstalledAppsStore.setState({ serverId: "s1", origins });
}

function messageLink(href: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.href = href;
  link.setAttribute(WEB_LINK_ATTRIBUTE, "");
  document.querySelector(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`)!.append(link);
  return link;
}

it("a plain message link to an installed App's origin opens as its App tab even when links open in the system browser", () => {
  const intents = installShellMock([]);
  mountChannelHost();
  installApps(INSTALLED);
  writeWebLinkOpenPreference("browser");
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    render(<WebLinkRouter />);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    messageLink(`${INSTALLED}/boards/7?x=1`).dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(intents).toEqual([{ type: "open", owner: CONVERSATION, url: `${INSTALLED}/boards/7?x=1`, app: { origin: INSTALLED } }]);
    expect(openSpy).not.toHaveBeenCalled();
    // A modified click keeps its meaning: Cmd-click is the system browser.
    const cmd = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true });
    messageLink(`${INSTALLED}/boards/8`).dispatchEvent(cmd);
    expect(intents).toHaveLength(1);
    expect(openSpy).toHaveBeenCalledWith(`${INSTALLED}/boards/8`, "_blank", "noopener,noreferrer");
  } finally {
    openSpy.mockRestore();
  }
});

it("a link to another origin, a subdomain of the App's or another port follows How web links open as before", () => {
  const intents = installShellMock([]);
  mountChannelHost();
  installApps(INSTALLED);
  writeWebLinkOpenPreference("browser");
  render(<WebLinkRouter />);
  for (const href of ["https://other.example.test/x", "https://www.deck.example.test/x", "https://deck.example.test:8443/x", "http://deck.example.test/x"]) {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    messageLink(href).dispatchEvent(click);
    // How web links open says the system browser: the link is left to its own way (no intent, not prevented).
    expect(click.defaultPrevented, href).toBe(false);
  }
  expect(intents).toEqual([]);
  // Beside: an ordinary tab, never an App's.
  writeWebLinkOpenPreference("beside");
  messageLink("https://www.deck.example.test/y").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  expect(intents).toEqual([{ type: "open", owner: CONVERSATION, url: "https://www.deck.example.test/y" }]);
});

it("a card button, an App's homepage link and an agent's View service link to an installed App open as its App tab (one link decision, #proj-workspace:#506)", () => {
  const intents = installShellMock([]);
  // A card button is a content link now: WebLinkRouter routes its click.
  render(<WebLinkRouter />);
  const wrapper = mountChannelHost();
  installApps(INSTALLED);
  writeWebLinkOpenPreference("browser");
  const host = wrapper.querySelector<HTMLElement>(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`)!;
  const card = {
    version: 1 as const, root: "row",
    elements: {
      row: { type: "Stack" as const, props: {}, children: ["tab", "other"] },
      // `open` says nothing in Raft Desktop: an installed App's button opens as its tab, another page by How web links open.
      tab: { type: "Button" as const, props: { label: "Open board", open: "tab" as const, action: { kind: "navigate" as const, url: `${INSTALLED}/boards/1` } } },
      other: { type: "Button" as const, props: { label: "Docs", open: "tab" as const, action: { kind: "navigate" as const, url: "https://docs.example.test/" } } },
    },
  };
  const view = render(
    <TestIntlProvider>
      <MessageCardBody read={{ card, revision: 1, updatedAt: null, acting: null }} />
      <ConnectedAppUrlLink url={`${INSTALLED}/home`} label="deck.example.test" />
      <AgentAppGrantsRow app={{ clientId: "deck", name: "Deck", description: null, homepageUrl: `${INSTALLED}/about`, logoUrl: null, since: "2026-11-01T00:00:00.000Z", grants: [] }} canManageAgentAccess={false} onRevoke={() => {}} />
    </TestIntlProvider>,
    { container: host },
  );
  const buttons = [...view.container.querySelectorAll<HTMLAnchorElement>("a[data-message-card-button]")];
  expect(buttons.map((button) => button.getAttribute("data-message-card-button"))).toEqual(["beside", "navigate"]);
  for (const [anchor, url] of [
    [buttons[0]!, `${INSTALLED}/boards/1`],
    [view.container.querySelector<HTMLAnchorElement>(`a[href="${INSTALLED}/home"]`)!, `${INSTALLED}/home`],
    [view.container.querySelector<HTMLAnchorElement>(`a[href="${INSTALLED}/about"]`)!, `${INSTALLED}/about`],
  ] as const) {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    anchor.dispatchEvent(click);
    expect(click.defaultPrevented, url).toBe(true);
    expect(intents.at(-1), url).toEqual({ type: "open", owner: CONVERSATION, url, app: { origin: INSTALLED } });
  }
  expect(intents).toHaveLength(3);
  // The other card button follows How web links open (Browser here): its own new tab, the system browser, no intent.
  const other = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  buttons[1]!.dispatchEvent(other);
  expect(other.defaultPrevented).toBe(false);
  expect(intents).toHaveLength(3);
});

it("the installed Apps' origins are read in Raft Desktop only, once per Server", async () => {
  const previous = useServerStore.getState().current;
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: { origins: [INSTALLED, 7], icons: { [INSTALLED]: "/api/integration-logos/a/b.webp", "https://not-listed.example": "/x.webp", [`${INSTALLED}/`]: 7 } } } as never);
  try {
    useServerStore.setState({ current: { id: "s1" } as never });
    const web = render(<WebLinkRouter />);
    await act(async () => { await Promise.resolve(); });
    expect(get).not.toHaveBeenCalled();
    web.unmount();
    installShellMock([]);
    render(<WebLinkRouter />);
    await act(async () => { await Promise.resolve(); });
    expect(get.mock.calls.map(([path]) => path)).toEqual(["/integrations/app-origins"]);
    expect(useInstalledAppsStore.getState()).toEqual({ serverId: "s1", origins: [INSTALLED], icons: { [INSTALLED]: "/api/integration-logos/a/b.webp" } });
    // A Server switch forgets the last Server's Apps at once and reads its own.
    get.mockResolvedValue({ data: { origins: [] } } as never);
    await act(async () => { useServerStore.setState({ current: { id: "s2" } as never }); await Promise.resolve(); });
    expect(get).toHaveBeenCalledTimes(2);
    expect(useInstalledAppsStore.getState()).toEqual({ serverId: "s2", origins: [], icons: {} });
  } finally {
    get.mockRestore();
    useServerStore.setState({ current: previous });
  }
});

it("outside Raft Desktop an installed App's links are the anchors they were", () => {
  mountChannelHost();
  installApps(INSTALLED);
  const host = document.querySelector<HTMLElement>(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`)!;
  const view = render(<TestIntlProvider><ConnectedAppUrlLink url={`${INSTALLED}/home`} label="deck.example.test" /></TestIntlProvider>, { container: host });
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  view.getByRole("link").dispatchEvent(click);
  expect(click.defaultPrevented).toBe(false);
});

it("useOverlayCovers reports covered immediately on mount when an intersecting overlay already exists", () => {
  const placeholder = document.createElement("div");
  placeholder.getBoundingClientRect = () => ({ left: 500, top: 40, right: 900, bottom: 700, width: 400, height: 660, x: 500, y: 40, toJSON() {} }) as DOMRect;
  document.body.append(placeholder);

  const portal = document.createElement("div");
  portal.setAttribute("data-raft-ui-overlay", "");
  const surface = document.createElement("div");
  surface.setAttribute("data-open", "");
  surface.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON() {} }) as DOMRect;
  portal.append(surface);
  document.body.append(portal);

  const hook = renderHook(() => useOverlayCovers({ current: placeholder }));
  expect(hook.result.current).toBe(true);
});

it("useNativeViewPlaceholder with real DOM ref and unmocked useOverlayCovers hides immediately on covered mount without setVisible(true) or capture", async () => {
  const portal = document.createElement("div");
  portal.setAttribute("data-raft-ui-overlay", "");
  const surface = document.createElement("div");
  surface.setAttribute("data-open", "");
  portal.append(surface);
  document.body.append(portal);

  const calls: string[] = [];
  const view = {
    setBounds: () => {},
    setVisible: async (visible: boolean, options?: { snapshot?: boolean }) => {
      calls.push(`setVisible:${visible}${options?.snapshot === false ? ":no-snapshot" : ""}`);
      return null;
    },
    capture: async () => {
      calls.push("capture");
      return "data:image/jpeg;base64,AAAA";
    },
  };
  function MountedNativeView() {
    const ref = useRef<HTMLDivElement | null>(null);
    const { covered } = useNativeViewPlaceholder(ref, view);
    return <div ref={ref} data-testid="real-placeholder" data-covered={covered ? "1" : "0"} />;
  }

  const origRect = HTMLDivElement.prototype.getBoundingClientRect;
  HTMLDivElement.prototype.getBoundingClientRect = function (this: HTMLDivElement) {
    if (this.hasAttribute("data-open")) return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (this.dataset.testid === "real-placeholder") return { left: 500, top: 40, right: 900, bottom: 700, width: 400, height: 660, x: 500, y: 40, toJSON() {} } as DOMRect;
    return origRect.call(this);
  };
  try {
    render(<MountedNativeView />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual(["setVisible:false:no-snapshot"]);
  } finally {
    HTMLDivElement.prototype.getBoundingClientRect = origRect;
  }
});

it("openCardLinkBeside closes blocking modals inside an inert host, and null/disconnected anchor does not close side LegacyTaskPanel", () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(true);
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 1 },
  });
  const overlay = document.createElement("div");
  overlay.setAttribute("data-raft-ui-overlay", "");
  const cardBtn = document.createElement("a");
  cardBtn.href = "https://example.com/card";
  overlay.append(cardBtn);
  document.body.append(overlay);

  expect(openCardLinkBeside("https://example.com/card", cardBtn, ["app.raft.build"], true)).toBe(true);
  expect(useThreadStore.getState().taskModal).toBeNull();
  expect(intents).toHaveLength(1);
  expect(order[0]).toBe("dispatch:open:taskModal=false:ann=0");

  // Null / disconnected anchor must not misread `undefined !== null` and close a non-overlay side LegacyTaskPanel.
  openLegacyTaskPanel({ id: "legacy-1" } as unknown as Task);
  openWebLinkBeside("https://example.com/side", null, ["app.raft.build"]);
  expect(useLegacyTaskPanelStore.getState().task?.id).toBe("legacy-1");
});

it("openWebLinkBehind keeps task modal open when adding a background tab to an open browser, and dismisses when opening first browser", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(true);
  const overlay = document.createElement("div");
  overlay.setAttribute("data-raft-ui-overlay", "");
  const link = document.createElement("a");
  link.href = "https://example.com/first";
  overlay.append(link);
  document.body.append(overlay);

  // No browser open yet: falls back to openWebLinkBeside (opens in front and closes task modal).
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 1 },
  });
  await act(async () => {
    openWebLinkBehind("https://example.com/first", link, ["app.raft.build"]);
    await Promise.resolve();
  });
  expect(useThreadStore.getState().taskModal).toBeNull();
  expect(intents).toHaveLength(1);

  // Browser already exists: background tab keeps the task modal open.
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 2 },
  });
  await act(async () => {
    openWebLinkBehind("https://example.com/bg", link, ["app.raft.build"]);
    await Promise.resolve();
  });
  expect(useThreadStore.getState().taskModal).not.toBeNull();
  expect(intents).toHaveLength(2);
  expect(intents[1]).toEqual({ type: "open-tab", owner: CONVERSATION, url: "https://example.com/bg", background: true });
});

it("does not dismiss blocking modals when nativeView is false on unshowable http links or inert overlay links", () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(true);
  useThreadStore.setState({
    taskModal: { parentChannelId: CONVERSATION, parentMessageId: "m-root", threadChannelId: "t-1", intent: "task", focusNonce: 1 },
  });
  const overlay = document.createElement("div");
  overlay.setAttribute("data-raft-ui-overlay", "");
  const httpCard = document.createElement("a");
  httpCard.href = "http://example.com/card";
  const httpsCard = document.createElement("a");
  httpsCard.href = "https://example.com/card";
  overlay.append(httpCard, httpsCard);
  document.body.append(overlay);

  expect(openCardLinkBeside("http://example.com/card", httpCard, ["app.raft.build"], false)).toBe(false);
  expect(useThreadStore.getState().taskModal).not.toBeNull();
  expect(intents).toHaveLength(0);

  expect(openCardLinkBeside("https://example.com/card", httpsCard, ["app.raft.build"], false)).toBe(false);
  expect(useThreadStore.getState().taskModal).not.toBeNull();
  expect(intents).toHaveLength(0);

  // Even from inside a channel directly (non-inert), non-desktop nativeView=false leaves taskModal intact on unshowable http links.
  const hostLink = document.createElement("a");
  hostLink.href = "http://example.com/local";
  document.querySelector(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`)!.append(hostLink);
  expect(openCardLinkBeside("http://example.com/local", hostLink, ["app.raft.build"], false)).toBe(false);
  expect(useThreadStore.getState().taskModal).not.toBeNull();
  expect(intents).toHaveLength(0);
});

function hoverPointer(el: Element) {
  fireEvent.pointerEnter(el, { pointerType: "mouse" });
  fireEvent.mouseEnter(el);
  fireEvent.pointerMove(el, { pointerType: "mouse" });
  fireEvent.mouseMove(el);
}

function leavePointer(el: Element) {
  fireEvent.pointerLeave(el, { pointerType: "mouse" });
  fireEvent.mouseLeave(el);
}

function previewCardOpen(): boolean {
  return document.querySelector("[data-app-link-preview][data-open]") !== null;
}

function makeCardResult(url = APP_URL): AppLinkResult {
  return {
    kind: "card",
    url,
    app: { name: "Stamp", icon: null },
    title: "Fix hover card dismiss (#1)",
    cardV2: {
      root: "open",
      elements: {
        open: {
          type: "Button",
          props: {
            label: "Open PR files",
            variant: "default",
            action: { kind: "navigate", url: `${url}/files` },
          },
        },
      },
    },
    view: {
      key: `msg-1:${url}`,
      messageId: "msg-1",
      reread: async () => ({ kind: "unshown" }),
      beginExecute: () => {},
    },
  };
}

function mountHostRoot(): HTMLElement {
  const host = document.createElement("div");
  host.setAttribute(WEB_PREVIEW_HOST_ATTRIBUTE, CONVERSATION);
  document.body.append(host);
  return host;
}

it("hover-open card chip dismisses its hover preview on click, stays closed while pointer stays parked, and reopens after pointer leave", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={makeCardResult()} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(chip).not.toBeNull();
    if (!chip) return;

    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);

    await act(async () => {
      fireEvent.click(chip);
      await Promise.resolve();
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toEqual({ type: "open", owner: CONVERSATION, url: APP_URL, app: { origin: "https://stamp.build" } });
    expect(previewCardOpen()).toBe(false);

    // Pointer stays parked on the chip: pending hover or reentry must not reopen it.
    await act(async () => {
      fireEvent.pointerMove(chip, { pointerType: "mouse" });
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);

    // Moving off and back onto the chip restores hover preview.
    await act(async () => {
      leavePointer(chip);
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
  } finally {
    vi.useRealTimers();
    window.open = realOpen;
  }
});

it("fast chip click before the hover delay cancels pending preview open while pointer stays parked", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={makeCardResult()} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(chip).not.toBeNull();
    if (!chip) return;

    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(30);
      fireEvent.click(chip);
      await Promise.resolve();
    });
    expect(intents).toHaveLength(1);
    expect(previewCardOpen()).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);
  } finally {
    vi.useRealTimers();
    window.open = realOpen;
  }
});

it("clicking a link inside an open hover card dismisses the card without returning focus to the chip, while Escape still returns focus", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={makeCardResult()} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(chip).not.toBeNull();
    if (!chip) return;

    // 1. Escape while focus is inside the card still returns focus to the chip.
    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    const navButton = document.querySelector<HTMLElement>('[data-link-card-button="navigate"]');
    expect(navButton).not.toBeNull();
    if (!navButton) return;
    await act(async () => {
      navButton.focus();
      fireEvent.keyDown(navButton, { key: "Escape" });
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);
    expect(document.activeElement).toBe(chip);

    // 2. Opening a link inside the card dismisses it and does NOT pull focus back to the chip.
    await act(async () => {
      leavePointer(chip);
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
    const navAgain = document.querySelector<HTMLElement>('[data-link-card-button="navigate"]');
    expect(navAgain).not.toBeNull();
    if (!navAgain) return;
    const focusSpy = vi.spyOn(chip, "focus");
    await act(async () => {
      navAgain.focus();
      fireEvent.click(navAgain);
      await Promise.resolve();
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toEqual({ type: "open", owner: CONVERSATION, url: `${APP_URL}/files`, app: { origin: "https://stamp.build" } });
    expect(previewCardOpen()).toBe(false);
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    window.open = realOpen;
  }
});

it("clicking Open Link inside an open consent popover dismisses the popover without restoring focus to the consent button", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  const consentHref = "https://example.com/consent-item";
  const consentResult: AppLinkResult = {
    kind: "consent",
    url: consentHref,
    app: { id: "app-consent-1", name: "Example App", icon: null },
  };
  writeWebLinkOpenPreference("beside");
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={consentResult} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const consentButton = document.querySelector<HTMLButtonElement>('[data-app-link-chip="consent"]');
    expect(consentButton).not.toBeNull();
    if (!consentButton) return;

    await act(async () => {
      hoverPointer(consentButton);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);

    const openLink = document.querySelector<HTMLAnchorElement>(`[data-app-link-preview] a[href="${consentHref}"]`);
    expect(openLink).not.toBeNull();
    if (!openLink) return;
    const focusSpy = vi.spyOn(consentButton, "focus");
    await act(async () => {
      openLink.focus();
      fireEvent.click(openLink);
      await Promise.resolve();
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toEqual({ type: "open", owner: CONVERSATION, url: consentHref });
    expect(previewCardOpen()).toBe(false);
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    writeWebLinkOpenPreference(null);
    window.open = realOpen;
  }
});

it("non-native opens and background tabs on an existing browser do not invoke registered overlay dismissers", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(false);
  const host = document.querySelector(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`);
  expect(host).not.toBeNull();
  if (!host) return;
  const link = document.createElement("a");
  link.href = APP_URL;
  host.append(link);

  await act(async () => {
    openWebLinkBeside("https://example.com/already", link, ["app.raft.build"]);
    await Promise.resolve();
  });

  const dismisser = vi.fn();
  const unregister = registerWebPreviewOverlayDismisser(dismisser);
  try {
    expect(openCardLinkBeside(APP_URL, link, ["app.raft.build"], false)).toBe(true);
    expect(openCardLinkBeside("http://example.com/local", link, ["app.raft.build"], false)).toBe(false);
    expect(dismisser).not.toHaveBeenCalled();

    openWebLinkBehind("https://example.com/bg", link, ["app.raft.build"]);
    expect(dismisser).not.toHaveBeenCalled();

    expect(openAppBeside(APP_URL, link, ["app.raft.build"])).toBe(true);
    expect(dismisser).toHaveBeenCalledTimes(1);
    expect(dismisser).toHaveBeenCalledWith(link);
    expect(intents.some((intent) => intent.type === "open" && intent.url === APP_URL)).toBe(true);
  } finally {
    unregister();
  }
});

function makeOverflowCardResult(url = APP_URL): AppLinkBlockResult {
  return {
    kind: "card",
    url,
    app: { name: "Stamp", icon: null },
    title: "Fix hover card dismiss (#1)",
    cardV2: {
      root: "actions",
      elements: {
        actions: {
          type: "Stack",
          props: { direction: "row" },
          children: ["primary", "secondary"],
        },
        primary: {
          type: "Button",
          props: {
            label: "Open summary",
            variant: "ghost",
            action: { kind: "navigate", url: `${url}/summary` },
          },
        },
        secondary: {
          type: "Button",
          props: {
            label: "Open in Stamp",
            variant: "default",
            action: { kind: "navigate", url },
          },
        },
      },
    },
    view: {
      key: `msg-overflow:${url}`,
      messageId: "msg-overflow",
      reread: async () => ({ kind: "unshown" }),
      beginExecute: () => {},
    },
  };
}

function openMoreMenu(button: Element) {
  fireEvent.pointerDown(button, { button: 0, pointerType: "mouse" });
  fireEvent.mouseDown(button, { button: 0 });
  fireEvent.click(button);
}

it("keeps hover reopen suppressed across blur while pointer stays parked, and allows keyboard refocus once pointer is outside", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={makeCardResult()} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(chip).not.toBeNull();
    if (!chip) return;

    // 1. Hover -> focus + click -> blur while pointer stays parked inside chip: must stay suppressed.
    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);

    await act(async () => {
      chip.focus();
      fireEvent.click(chip);
      chip.blur();
      await Promise.resolve();
    });
    expect(intents).toHaveLength(1);
    expect(previewCardOpen()).toBe(false);

    await act(async () => {
      fireEvent.pointerMove(chip, { pointerType: "mouse" });
      fireEvent.mouseMove(chip);
      fireEvent.keyDown(document.body, { key: "Tab" });
      chip.focus();
      vi.advanceTimersByTime(650);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);

    // Leaving the parked trigger lifts suppression so refocus or re-hover reopens cleanly.
    await act(async () => {
      chip.blur();
      leavePointer(chip);
      fireEvent.keyDown(document.body, { key: "Tab" });
      chip.focus();
      vi.advanceTimersByTime(650);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);

    // When the pointer is already outside (keyboard click -> blur), blur clears suppressReopen right away.
    await act(async () => {
      fireEvent.click(chip);
      chip.blur();
      await Promise.resolve();
    });
    expect(intents).toHaveLength(2);
    expect(previewCardOpen()).toBe(false);

    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Tab" });
      chip.focus();
      vi.advanceTimersByTime(650);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
  } finally {
    vi.useRealTimers();
    window.open = realOpen;
  }
});

it("repeated browser dismissals while closing do not restore consent focus, and subsequent Escape still returns focus", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  const consentHref = "https://example.com/consent-escape";
  const consentResult: AppLinkResult = {
    kind: "consent",
    url: consentHref,
    app: { id: "app-consent-escape", name: "Example App", icon: null },
  };
  writeWebLinkOpenPreference("beside");
  vi.useFakeTimers();
  try {
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={consentResult} />
        <AppLinkChip result={makeCardResult()} />
      </TestIntlProvider>,
      { container: hostRoot },
    );
    const consentButton = document.querySelector<HTMLButtonElement>('[data-app-link-chip="consent"]');
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(consentButton).not.toBeNull();
    expect(chip).not.toBeNull();
    if (!consentButton || !chip) return;

    // Click-open consent popover, then trigger two back-to-back browser dismissals before unmount completes.
    await act(async () => {
      fireEvent.click(consentButton);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
    const openLink = document.querySelector<HTMLAnchorElement>(`[data-app-link-preview] a[href="${consentHref}"]`);
    expect(openLink).not.toBeNull();
    if (!openLink) return;
    const consentFocusSpy = vi.spyOn(consentButton, "focus");
    await act(async () => {
      openLink.focus();
      fireEvent.click(openLink);
      openWebLinkBeside("https://example.com/second", hostRoot, ["app.raft.build"]);
      await Promise.resolve();
    });
    expect(intents).toHaveLength(2);
    expect(previewCardOpen()).toBe(false);
    expect(consentFocusSpy).not.toHaveBeenCalled();

    // Reopening consent popover via click and pressing Escape must still return focus.
    consentFocusSpy.mockClear();
    await act(async () => {
      fireEvent.click(consentButton);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
    const openLinkAgain = document.querySelector<HTMLAnchorElement>(`[data-app-link-preview] a[href="${consentHref}"]`);
    expect(openLinkAgain).not.toBeNull();
    if (!openLinkAgain) return;
    await act(async () => {
      openLinkAgain.focus();
      fireEvent.keyDown(openLinkAgain, { key: "Escape" });
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);
    expect(consentFocusSpy).toHaveBeenCalled();

    // Same for hover card: browser dismiss once, then reopen + Escape returns focus to chip.
    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    const nav = document.querySelector<HTMLElement>('[data-link-card-button="navigate"]');
    expect(nav).not.toBeNull();
    if (!nav) return;
    const chipFocusSpy = vi.spyOn(chip, "focus");
    await act(async () => {
      nav.focus();
      fireEvent.click(nav);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);
    expect(chipFocusSpy).not.toHaveBeenCalled();

    chipFocusSpy.mockClear();
    await act(async () => {
      leavePointer(chip);
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    const navReopened = document.querySelector<HTMLElement>('[data-link-card-button="navigate"]');
    expect(navReopened).not.toBeNull();
    if (!navReopened) return;
    await act(async () => {
      navReopened.focus();
      fireEvent.keyDown(navReopened, { key: "Escape" });
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(false);
    expect(document.activeElement).toBe(chip);
  } finally {
    vi.useRealTimers();
    writeWebLinkOpenPreference(null);
    window.open = realOpen;
  }
});

it("clicking a navigate item inside LinkCardMoreMenu (hover and block card) dismisses the menu and hover card without returning focus", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  const hostRoot = mountHostRoot();
  const realOpen = window.open;
  window.open = vi.fn() as typeof window.open;
  vi.useFakeTimers();
  try {
    // Browser panel is already open so opening an App link beside switches tab without mounting/focusing a new panel.
    await act(async () => {
      openWebLinkBeside("https://example.com/already", hostRoot, ["app.raft.build"]);
      await Promise.resolve();
    });

    const card = makeOverflowCardResult();
    render(
      <TestIntlProvider>
        <WebLinkRouter />
        <AppLinkChip result={card} />
        <AppLinkBlockCard result={card} />
      </TestIntlProvider>,
      { container: hostRoot },
    );

    // 1. Inside AppLinkHoverCard's ⋯ menu: clicking navigate dismisses both menu and hover card without focus yank.
    const chip = document.querySelector<HTMLAnchorElement>('[data-app-link-chip="card"]');
    expect(chip).not.toBeNull();
    if (!chip) return;
    await act(async () => {
      hoverPointer(chip);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(previewCardOpen()).toBe(true);
    const hoverMore = document.querySelector<HTMLButtonElement>('[data-app-link-preview]:not([data-app-link-block]) [data-link-card-more]');
    expect(hoverMore).not.toBeNull();
    if (!hoverMore) return;
    await act(async () => {
      hoverMore.focus();
      openMoreMenu(hoverMore);
      await Promise.resolve();
    });
    const hoverMenuNav = document.querySelector<HTMLAnchorElement>('[data-link-card-more-menu] [data-link-card-button="navigate"]');
    expect(hoverMenuNav).not.toBeNull();
    if (!hoverMenuNav) return;
    const hoverMoreFocusSpy = vi.spyOn(hoverMore, "focus");
    const chipFocusSpy = vi.spyOn(chip, "focus");
    await act(async () => {
      hoverMenuNav.focus();
      fireEvent.click(hoverMenuNav);
      await Promise.resolve();
    });
    expect(intents.at(-1)).toEqual({ type: "open", owner: CONVERSATION, url: APP_URL, app: { origin: "https://stamp.build" } });
    expect(document.querySelector('[data-link-card-more-menu]')).toBeNull();
    expect(previewCardOpen()).toBe(false);
    expect(hoverMoreFocusSpy).not.toHaveBeenCalled();
    expect(chipFocusSpy).not.toHaveBeenCalled();

    // 2. Inside AppLinkBlockCard's ⋯ menu: clicking navigate dismisses menu without returning focus to ⋯;
    //    then reopening ⋯ and pressing Escape restores focus to ⋯.
    const blockMore = document.querySelector<HTMLButtonElement>('[data-app-link-block] [data-link-card-more]');
    expect(blockMore).not.toBeNull();
    if (!blockMore) return;
    await act(async () => {
      blockMore.focus();
      openMoreMenu(blockMore);
      await Promise.resolve();
    });
    const blockMenuNav = document.querySelector<HTMLAnchorElement>('[data-link-card-more-menu] [data-link-card-button="navigate"]');
    expect(blockMenuNav).not.toBeNull();
    if (!blockMenuNav) return;
    const blockMoreFocusSpy = vi.spyOn(blockMore, "focus");
    await act(async () => {
      blockMenuNav.focus();
      fireEvent.click(blockMenuNav);
      await Promise.resolve();
    });
    expect(intents.at(-1)).toEqual({ type: "open", owner: CONVERSATION, url: APP_URL, app: { origin: "https://stamp.build" } });
    expect(document.querySelector('[data-link-card-more-menu]')).toBeNull();
    expect(blockMoreFocusSpy).not.toHaveBeenCalled();

    blockMoreFocusSpy.mockClear();
    await act(async () => {
      blockMore.focus();
      openMoreMenu(blockMore);
      await Promise.resolve();
    });
    const reopenedItem = document.querySelector<HTMLElement>('[data-link-card-more-menu] [data-link-card-button="navigate"]');
    expect(reopenedItem).not.toBeNull();
    if (!reopenedItem) return;
    await act(async () => {
      reopenedItem.focus();
      fireEvent.keyDown(reopenedItem, { key: "Escape" });
      await Promise.resolve();
    });
    expect(document.querySelector('[data-link-card-more-menu]')).toBeNull();
    expect(blockMoreFocusSpy).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    window.open = realOpen;
  }
});

it("isolates throwing overlay dismissers so later dismissers and native preview opens still succeed", async () => {
  const order: string[] = [];
  const intents = installShellMock(order);
  mountChannelHost(false);
  const host = document.querySelector(`[${WEB_PREVIEW_HOST_ATTRIBUTE}]`);
  expect(host).not.toBeNull();
  if (!host) return;
  const link = document.createElement("a");
  link.href = APP_URL;
  host.append(link);

  const unregisterBad = registerWebPreviewOverlayDismisser(() => {
    throw new Error("broken dismisser");
  });
  const healthy = vi.fn();
  const unregisterHealthy = registerWebPreviewOverlayDismisser(healthy);
  try {
    await act(async () => {
      openWebLinkBeside("https://example.com/resilient", link, ["app.raft.build"]);
      await Promise.resolve();
    });
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledWith(link);
    expect(intents).toEqual([{ type: "open", owner: CONVERSATION, url: "https://example.com/resilient" }]);
  } finally {
    unregisterBad();
    unregisterHealthy();
  }
});
