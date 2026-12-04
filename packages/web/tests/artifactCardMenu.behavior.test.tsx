// A message's Artifact card has the Artifact's own menu (raft-design: an object embedded in a message has its own
// context menu), the Artifacts home page's items and words: a right-click on the card opens it and not the message's;
// a right-click elsewhere in the message, a long press on a touch screen and anything in select mode stay the
// message's. Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MessageEmbed } from "@botiverse/raft-ui";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { ArtifactCardMenu } from "../src/apps/artifacts/ArtifactCardMenu";
import { ArtifactHomeMenu } from "../src/apps/artifacts/ArtifactHomeMenu";
import ArtifactMessageCard from "../src/apps/artifacts/ArtifactMessageCard";
import { ArtifactHomeSettleContext } from "../src/apps/artifacts/artifactSettled";
import { useServerStore } from "../src/store/serverStore";

const CARD = { id: "pt_card", version: 2, latestVersion: 2, pinned: false, title: "Plan", settled: null } as unknown as ArtifactCard;
type BridgeHost = { raftDesktop?: unknown };

function enableMiniWindows() {
  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: true }, objectWindows: { raise: vi.fn(), setReusable: vi.fn() } };
  useServerStore.setState({ current: { id: "server-1", slug: "raft" } } as never);
}

/** The card in a message row whose own handlers say whether the message got the event. */
function message(onOpen = vi.fn(), selecting = false) {
  const row = { contextMenu: vi.fn(), touchStart: vi.fn() };
  render(
    <TestIntlProvider>
      <div data-testid="message-row" data-selection-active={selecting ? "true" : undefined} onContextMenu={row.contextMenu} onTouchStart={row.touchStart}>
        <p data-testid="message-text">See the plan</p>
        <ArtifactCardMenu card={CARD} onOpen={onOpen} render={<MessageEmbed data-testid="artifact-card" />}>
          <a href="/artifacts/pt_card" data-artifact-open="" data-testid="artifact-card-title">{CARD.title}</a>
        </ArtifactCardMenu>
      </div>
    </TestIntlProvider>,
  );
  return row;
}

function homeRow(onOpen = vi.fn()) {
  const settle = { pending: new Set<string>(), setSettled: vi.fn(async () => undefined) };
  render(
    <TestIntlProvider>
      <ArtifactHomeSettleContext.Provider value={settle}>
        <div data-testid="artifacts-all-list">
          <ArtifactHomeMenu card={CARD} onOpen={onOpen} render={<div data-testid="artifact-home-tile" />}>
            <a href="/artifacts/pt_card" data-artifact-open="" data-testid="artifact-home-title">{CARD.title}</a>
          </ArtifactHomeMenu>
        </div>
      </ArtifactHomeSettleContext.Provider>
    </TestIntlProvider>,
  );
  return settle;
}

const items = (testId = "artifact-card-menu") => [...screen.getByTestId(testId).querySelectorAll('[role="menuitem"]')].map((each) => each.textContent);

afterEach(() => {
  cleanup();
  useServerStore.setState(useServerStore.getInitialState(), true);
  delete (window as unknown as BridgeHost).raftDesktop;
});

it("a right-click on the card opens the Artifact's menu, the home page's items without Settle, and not the message's", async () => {
  const row = message();
  fireEvent.contextMenu(screen.getByTestId("artifact-card-title"));
  await screen.findByTestId("artifact-card-menu");
  expect(items()).toEqual(["Open", "Open in new page", "Copy link"]);
  expect(screen.queryByTestId("artifact-card-menu-settle")).toBeNull();
  expect(row.contextMenu).not.toHaveBeenCalled();
});

it("Open opens it from its title, as a click on the title does", async () => {
  const onOpen = vi.fn();
  message(onOpen);
  fireEvent.contextMenu(screen.getByTestId("artifact-card"));
  fireEvent.click(await screen.findByTestId("artifact-card-menu-open"));
  expect(onOpen).toHaveBeenCalledWith(screen.getByTestId("artifact-card-title"));
});

it("a right-click outside the card is the message's", () => {
  const row = message();
  fireEvent.contextMenu(screen.getByTestId("message-text"));
  expect(row.contextMenu).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("artifact-card-menu")).toBeNull();
});

it("a touch on the card goes on to the message (its long press is the message's menu), and so does Android's contextmenu for it", () => {
  const row = message();
  const card = screen.getByTestId("artifact-card");
  fireEvent.touchStart(card);
  expect(row.touchStart).toHaveBeenCalledTimes(1);
  fireEvent.contextMenu(card);
  expect(row.contextMenu).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("artifact-card-menu")).toBeNull();
  fireEvent.touchEnd(card);
});

it("in select mode the card has no menu: the right-click is the message's, as before", () => {
  const row = message(vi.fn(), true);
  fireEvent.contextMenu(screen.getByTestId("artifact-card-title"));
  expect(row.contextMenu).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("artifact-card-menu")).toBeNull();
});

it("the home menu with mini windows off shows both Open and Open in new page, plus Copy link and Settle", async () => {
  homeRow();
  fireEvent.contextMenu(screen.getByTestId("artifact-home-tile"));
  await screen.findByTestId("artifacts-home-menu");
  expect(items("artifacts-home-menu")).toEqual(["Open", "Open in new page", "Copy link", "Settle"]);
  expect(screen.getByTestId("artifacts-home-menu-open").querySelector("svg.lucide-panel-right-open")).not.toBeNull();
  expect(screen.getByTestId("artifacts-home-menu-open-in-new-page").querySelector("svg.lucide-arrow-up-right")).not.toBeNull();
});

it("the home menu with mini windows on keeps both Open (split column) and Open in new window with OpenInNewWindowIcon", async () => {
  enableMiniWindows();
  const onOpen = vi.fn();
  homeRow(onOpen);
  fireEvent.contextMenu(screen.getByTestId("artifact-home-tile"));
  await screen.findByTestId("artifacts-home-menu");
  expect(items("artifacts-home-menu")).toEqual(["Open", "Open in new window", "Copy link", "Settle"]);
  expect(screen.getByTestId("artifacts-home-menu-open").querySelector("svg.lucide-panel-right-open")).not.toBeNull();
  expect(screen.getByTestId("artifacts-home-menu-open-in-new-page").querySelector("svg.lucide-arrow-up-right")).toBeNull();
  expect(screen.getByTestId("artifacts-home-menu-open-in-new-page").querySelector("svg")).not.toBeNull();
  fireEvent.click(screen.getByTestId("artifacts-home-menu-open"));
  expect(onOpen).toHaveBeenCalledWith(screen.getByTestId("artifact-home-title"));
});

it("the card menu in a message keeps both Open and Open in new window when mini windows are on", async () => {
  enableMiniWindows();
  message();
  fireEvent.contextMenu(screen.getByTestId("artifact-card-title"));
  await screen.findByTestId("artifact-card-menu");
  expect(items("artifact-card-menu")).toEqual(["Open", "Open in new window", "Copy link"]);
});

it("offers Copy link ahead of Follow / Unfollow even with settled off, and omits Follow for cross-server public cards", async () => {
  const unsettleFlagOff = { id: "pt_off", version: 1, latestVersion: 1, pinned: false, title: "Draft", home: { kind: "server" }, following: true } as unknown as ArtifactCard;
  render(
    <TestIntlProvider>
      <div data-testid="artifacts-all-list">
        <ArtifactHomeMenu card={unsettleFlagOff} onOpen={vi.fn()} render={<div data-testid="artifact-home-off" />}>
          <a href="/artifacts/pt_off" data-artifact-open="" data-testid="artifact-home-off-title">Draft</a>
        </ArtifactHomeMenu>
      </div>
    </TestIntlProvider>,
  );
  fireEvent.contextMenu(screen.getByTestId("artifact-home-off"));
  await screen.findByTestId("artifacts-home-menu");
  expect(items("artifacts-home-menu")).toEqual(["Open", "Open in new page", "Copy link", "Unfollow"]);
  expect(screen.queryByTestId("artifacts-home-menu-settle")).toBeNull();
  cleanup();

  const settle = { pending: new Set<string>(), setSettled: vi.fn(async () => undefined) };
  const settledOn = { ...unsettleFlagOff, settled: null, following: false } as unknown as ArtifactCard;
  render(
    <TestIntlProvider>
      <ArtifactHomeSettleContext.Provider value={settle}>
        <div data-testid="artifacts-all-list">
          <ArtifactHomeMenu card={settledOn} onOpen={vi.fn()} render={<div data-testid="artifact-home-on" />}>
            <a href="/artifacts/pt_off" data-artifact-open="">Draft</a>
          </ArtifactHomeMenu>
        </div>
      </ArtifactHomeSettleContext.Provider>
    </TestIntlProvider>,
  );
  fireEvent.contextMenu(screen.getByTestId("artifact-home-on"));
  await screen.findByTestId("artifacts-home-menu");
  expect(items("artifacts-home-menu")).toEqual(["Open", "Open in new page", "Copy link", "Follow", "Settle"]);
  cleanup();

  const outsider = { ...unsettleFlagOff, home: { kind: "public" }, fromAnotherServer: true, following: true } as unknown as ArtifactCard;
  render(
    <TestIntlProvider>
      <ArtifactHomeMenu card={outsider} onOpen={vi.fn()} render={<div data-testid="artifact-outsider" />}>
        <a href="/artifacts/pt_off" data-artifact-open="">Draft</a>
      </ArtifactHomeMenu>
    </TestIntlProvider>,
  );
  fireEvent.contextMenu(screen.getByTestId("artifact-outsider"));
  await screen.findByTestId("artifacts-home-menu");
  expect(items("artifacts-home-menu")).toEqual(["Open", "Open in new page", "Copy link"]);
});

it("hides card ↗ and omits Open in new page in card & home menus inside a standalone mobile PWA (#399)", async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(window, "navigator");
  Object.defineProperty(window, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", standalone: true },
  });
  try {
    const fullCard = {
      id: "pt_pwa",
      kind: "markdown",
      title: "Mobile Spec",
      description: null,
      version: 1,
      latestVersion: 1,
      pinned: false,
      commentCount: 0,
      updatedAt: "2026-11-23T12:00:00Z",
      author: { type: "human", id: "u1", name: "xxchan", displayName: "xxchan", avatarUrl: null },
      home: { kind: "server" },
      facts: {},
      preview: { kind: "none" },
      settled: null,
      following: true,
    } as unknown as ArtifactCard;

    render(
      <TestIntlProvider>
        <ArtifactMessageCard reference={{ status: "ok", url: "https://app.raft.build/artifacts/pt_pwa", card: fullCard }} />
      </TestIntlProvider>,
    );
    expect(screen.queryByTestId("artifact-card-open-in-new-page")).toBeNull();

    fireEvent.contextMenu(screen.getByTestId("artifact-card-title"));
    await screen.findByTestId("artifact-card-menu");
    expect(items("artifact-card-menu")).toEqual(["Open", "Copy link", "Unfollow"]);
    expect(screen.queryByTestId("artifact-card-menu-open-in-new-page")).toBeNull();
    cleanup();

    homeRow();
    fireEvent.contextMenu(screen.getByTestId("artifact-home-tile"));
    await screen.findByTestId("artifacts-home-menu");
    expect(items("artifacts-home-menu")).toEqual(["Open", "Copy link", "Settle"]);
    expect(screen.queryByTestId("artifacts-home-menu-open-in-new-page")).toBeNull();
  } finally {
    if (originalNavigator) Object.defineProperty(window, "navigator", originalNavigator);
  }
});
