// A link to a Raft App installed on this Server ends in ↗ and "(opens in a new tab)" only where a click leaves Raft
// (raft-design navigation.md, "Links that leave Raft"; #proj-raft-ui:#302): in Raft Desktop, beside a conversation, it
// opens as the App's tab, so it has neither; on the web, and on the Apps page (no conversation to open beside,
// #proj-workspace:#414), it keeps both. The same holds for an App card's own link buttons and More-menu items.
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import type { ManagedMcpServerView } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { AgentAppGrantsRow } from "../src/components/agent/AgentAppGrantsRow";
import { AgentMcpAppRow } from "../src/components/agent/AgentMcpAppRow";
import { AppLinkBlockCard } from "../src/components/message/AppLinkBlockCard";
import { loadLinkCardActions } from "../src/components/message/linkCardActionsChunk";
import type { AppLinkBlockResult } from "../src/components/message/useMessageLinkCards";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";
import { mirrorBrowserTabsList } from "../src/features/webPreview/browserTabsStore";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { WEB_PREVIEW_HOST_ATTRIBUTE } from "../src/features/webPreview/webPreviewStore";
import { useAuthStore } from "../src/store/authStore";
import { TestIntlProvider } from "./helpers/intl";

const INSTALLED = "https://deck.example.test";
const OPENS_IN_NEW_TAB = "(opens in a new tab)";

function installDesktopShell() {
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: {
      get: async () => ({ browsers: [] }),
      dispatch: async () => ({ browsers: [] }),
      present: () => {},
      onChange: () => () => {},
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
}

/** The conversation's panel (ChatPanel's host), with the links inside it; none: the Apps page. */
function container(conversation: boolean): HTMLElement {
  const element = document.createElement("div");
  if (conversation) element.setAttribute(WEB_PREVIEW_HOST_ATTRIBUTE, "c-main");
  document.body.append(element);
  return element;
}

function renderLinks(where: HTMLElement) {
  const mcp = { id: "deck-mcp", name: "Deck MCP", authMode: "none", toolCatalog: [], homepageUrl: `${INSTALLED}/mcp`, agentConnection: { mode: "default", status: "ready", connectionName: null, grant: "automatic" } } as unknown as ManagedMcpServerView;
  return render(
    <TestIntlProvider>
      <ConnectedAppUrlLink url={`${INSTALLED}/home`} label="deck.example.test" />
      <AgentAppGrantsRow app={{ clientId: "deck", name: "Deck", description: null, homepageUrl: `${INSTALLED}/about`, logoUrl: null, since: "2026-11-01T00:00:00.000Z", grants: [] }} canManageAgentAccess={false} onRevoke={() => {}} />
      <AgentMcpAppRow server={mcp} agentName="Penny" canChange={false} onChange={() => {}} onRevoke={() => {}} />
    </TestIntlProvider>,
    { container: where },
  );
}

/** Each link: whether it ends in ↗ and whether a screen reader hears "(opens in a new tab)". */
function marks(where: HTMLElement) {
  return ["home", "about", "mcp"].map((path) => {
    const link = where.querySelector<HTMLAnchorElement>(`a[href="${INSTALLED}/${path}"]`);
    if (!link) throw new Error(`no link to /${path}`);
    const name = link.getAttribute("aria-label") ?? link.textContent ?? "";
    return { path, arrow: link.querySelector("svg.lucide-arrow-up-right") !== null, opensInNewTab: name.includes(OPENS_IN_NEW_TAB) };
  });
}

const all = (arrow: boolean) => ["home", "about", "mcp"].map((path) => ({ path, arrow, opensInNewTab: arrow }));

beforeAll(async () => {
  await loadLinkCardActions();
});

beforeEach(() => {
  resetInstalledApps();
  mirrorBrowserTabsList(null, null);
  useAuthStore.setState({ user: { id: "u1" } } as never);
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
});

it("in Raft Desktop beside a conversation, an installed App's homepage and an agent row's View service have no ↗ and no (opens in a new tab)", () => {
  installDesktopShell();
  useInstalledAppsStore.setState({ serverId: "s1", origins: [INSTALLED] });
  const where = container(true);
  renderLinks(where);
  expect(marks(where)).toEqual(all(false));
});

it("on the web the same links keep ↗ and (opens in a new tab): a new browser tab is another site", () => {
  useInstalledAppsStore.setState({ serverId: "s1", origins: [INSTALLED] });
  const where = container(true);
  renderLinks(where);
  expect(marks(where)).toEqual(all(true));
});

it("in Raft Desktop on the Apps page (no conversation to open beside) they keep ↗: the click still goes to the system browser", () => {
  installDesktopShell();
  useInstalledAppsStore.setState({ serverId: "s1", origins: [INSTALLED] });
  const where = container(false);
  renderLinks(where);
  expect(marks(where)).toEqual(all(true));
  // Decided in Raft (the App rule, #proj-workspace:#506), with nowhere on screen to lay it out: the system browser.
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => { opened.push(String(url)); return null; }) as typeof window.open;
  try {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    where.querySelector<HTMLAnchorElement>(`a[href="${INSTALLED}/home"]`)!.dispatchEvent(click);
    expect(opened).toEqual([`${INSTALLED}/home`]);
  } finally {
    window.open = realOpen;
  }
});

it("in Raft Desktop a link to an App not installed on this Server keeps ↗", () => {
  installDesktopShell();
  useInstalledAppsStore.setState({ serverId: "s1", origins: ["https://other.example.test"] });
  const where = container(true);
  renderLinks(where);
  expect(marks(where)).toEqual(all(true));
});

// An App link card's own buttons and More-menu items, on the card's origin: the App's link (appTabLinkProps).
function appCard(): AppLinkBlockResult {
  const button = (label: string, url: string) => ({ type: "Button" as const, props: { label, variant: "ghost" as const, action: { kind: "navigate" as const, url } } });
  return {
    kind: "card",
    url: `${INSTALLED}/boards/1`,
    app: { name: "Deck", icon: null },
    title: "Board 1",
    cardV2: {
      root: "actions",
      elements: {
        actions: { type: "Stack", props: { direction: "row" }, children: ["own", "other", "own2", "other2"] },
        own: button("Open board", `${INSTALLED}/boards/1`),
        other: button("Docs", "https://docs.example.test/"),
        own2: button("Open settings", `${INSTALLED}/settings`),
        other2: button("Status", "https://status.example.test/"),
      },
    },
    view: { key: "msg-card:deck", messageId: "msg-card", reread: async () => ({ kind: "unshown" }), beginExecute: () => {} },
  } as AppLinkBlockResult;
}

/** Every navigate control of the card, in its row and in its More menu (opened if there is one): ↗ and label by address. */
async function cardMarks(where: HTMLElement) {
  const more = where.querySelector<HTMLButtonElement>("[data-link-card-more]");
  if (more) {
    await act(async () => {
      fireEvent.pointerDown(more, { button: 0, pointerType: "mouse" });
      fireEvent.mouseDown(more, { button: 0 });
      fireEvent.click(more);
      await Promise.resolve();
    });
  }
  return [...document.querySelectorAll<HTMLAnchorElement>('a[data-link-card-button="navigate"]')]
    .map((link) => {
      const name = link.getAttribute("aria-label") ?? link.textContent ?? "";
      return { href: link.getAttribute("href"), arrow: link.querySelector("svg.lucide-arrow-up-right") !== null, opensInNewTab: name.includes(OPENS_IN_NEW_TAB) };
    })
    .sort((a, b) => String(a.href).localeCompare(String(b.href)));
}

const cardExpected = (ownArrow: boolean) => [
  { href: `${INSTALLED}/boards/1`, arrow: ownArrow, opensInNewTab: ownArrow },
  { href: `${INSTALLED}/settings`, arrow: ownArrow, opensInNewTab: ownArrow },
  { href: "https://docs.example.test/", arrow: true, opensInNewTab: true },
  { href: "https://status.example.test/", arrow: true, opensInNewTab: true },
].sort((a, b) => a.href.localeCompare(b.href));

it("an App card's own link buttons and menu items have no ↗ in Raft Desktop beside a conversation; links to other sites keep it", async () => {
  installDesktopShell();
  const where = container(true);
  render(<TestIntlProvider><AppLinkBlockCard result={appCard()} /></TestIntlProvider>, { container: where });
  const marks = await cardMarks(where);
  expect(marks).toEqual(cardExpected(false));
});

it("on the web an App card's own link buttons and menu items keep ↗ and (opens in a new tab)", async () => {
  const where = container(true);
  render(<TestIntlProvider><AppLinkBlockCard result={appCard()} /></TestIntlProvider>, { container: where });
  const marks = await cardMarks(where);
  expect(marks).toEqual(cardExpected(true));
});
