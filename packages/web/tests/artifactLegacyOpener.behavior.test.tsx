// Artifact Phase 1B (#proj-workspace:#475): Artifact registers its legacy opener
// with workspace/openObject and routes all in-app openers (cards, chips, saved
// attachments, backlinks, announcements, Files rows, Artifacts home, recent
// switcher, and URL deep links) through openObject with unchanged flag-off behavior.
import assert from "node:assert/strict";
import type { MouseEvent as ReactMouseEvent } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ArtifactCard, ArtifactCommentId, ArtifactId, ChannelId } from "@botiverse/raft-shared";
import { afterEach, beforeEach, test, vi } from "vitest";

const objectWindowsMock = vi.hoisted(() => ({
  canOpen: false,
  openObjectWindow: vi.fn(() => true),
  raiseMainWindow: vi.fn(async () => {}),
}));

vi.mock("../src/features/objectWindows", () => ({
  canOpenObjectWindows: () => objectWindowsMock.canOpen,
  openObjectWindow: objectWindowsMock.openObjectWindow,
  raiseMainWindow: objectWindowsMock.raiseMainWindow,
  useObjectWindow: () => null,
}));

// Importing through apps/artifacts exercises the production registration path.
import {
  ensureArtifactLegacyOpener,
  openArtifactOnPlainClick,
  openChannelAnnouncement,
  openConversationArtifact,
  useArtifactViewerStore,
} from "../src/apps/artifacts";
import {
  openArtifactCardClick,
  openArtifactCardInPlace,
  openArtifactLegacy,
  withArtifactTitleHint,
} from "../src/apps/artifacts/artifactLegacyOpener";
import { registerArtifactsPageOpener } from "../src/apps/artifacts/openArtifactInPlace";
import {
  registerArtifactHost,
  registerArtifactShell,
  takeArtifactReturnFocus,
} from "../src/apps/artifacts/artifactViewerStore";
import { useArtifactViewerAddress } from "../src/components/layout/artifactViewerAddress";
import { openObject, registerLegacyOpener } from "../src/workspace/openObject";

const ART_ID = "pt_11111111-1111-4111-8111-111111111111" as ArtifactId;
const CH_ID = "ch-1" as ChannelId;
const COMMENT_ID = "c_22222222-2222-4222-8222-222222222222" as ArtifactCommentId;
const CHANNEL_DEEP_LINK = `/s/acme/channel/${CH_ID}?artifact=${ART_ID}&version=2`;
const CHANNEL_DEEP_LINK_ENTRIES = [CHANNEL_DEEP_LINK];
const SHELL_DEEP_LINK = `/s/acme/saved?artifact=${ART_ID}`;
const SHELL_DEEP_LINK_ENTRIES = [SHELL_DEEP_LINK];

function makeCard(overrides: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: ART_ID,
    title: "Q4 Plan",
    kind: "markdown",
    version: 3,
    latestVersion: 4,
    pinned: false,
    updatedAt: "2026-11-28T10:00:00Z",
    commentCount: 1,
    author: { type: "human", id: "u-1", name: "Alice", displayName: "Alice", avatarUrl: null },
    home: null,
    settled: null,
    ...overrides,
  } as ArtifactCard;
}

function makeClick(
  currentTarget: HTMLElement,
  modifiers: Partial<Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">> = {},
) {
  let defaultPrevented = false;
  const preventDefault = vi.fn(() => {
    defaultPrevented = true;
  });
  const event = {
    button: modifiers.button ?? 0,
    metaKey: modifiers.metaKey ?? false,
    ctrlKey: modifiers.ctrlKey ?? false,
    shiftKey: modifiers.shiftKey ?? false,
    altKey: modifiers.altKey ?? false,
    currentTarget,
    preventDefault,
    get defaultPrevented() {
      return defaultPrevented;
    },
  };
  return event as unknown as ReactMouseEvent<HTMLElement> & {
    preventDefault: ReturnType<typeof vi.fn>;
  };
}

function makeVisibleHost(conversationId: string): { host: HTMLDivElement; trigger: HTMLButtonElement; cleanup: () => void } {
  const host = document.createElement("div");
  const trigger = document.createElement("button");
  host.appendChild(trigger);
  document.body.appendChild(host);
  const rect = { left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  host.getBoundingClientRect = () => rect;
  trigger.getBoundingClientRect = () => rect;
  const unregister = registerArtifactHost(host, conversationId);
  return {
    host,
    trigger,
    cleanup: () => {
      unregister();
      host.remove();
    },
  };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  objectWindowsMock.canOpen = false;
  objectWindowsMock.openObjectWindow.mockClear();
  objectWindowsMock.openObjectWindow.mockImplementation(() => true);
  objectWindowsMock.raiseMainWindow.mockClear();
  useArtifactViewerStore.getState().close();
  useArtifactViewerStore.getState().setAddressed(null);
  takeArtifactReturnFocus();
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  useArtifactViewerStore.getState().close();
  useArtifactViewerStore.getState().setAddressed(null);
  takeArtifactReturnFocus();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

test("plain clicks inside a channel panel route through openObject with source, version, comments, and return focus", () => {
  const { trigger, cleanup: dropHost } = makeVisibleHost(CH_ID);
  cleanups.push(dropHost);

  // Chip click: pinned version + message_chip source + preventDefault
  const chipClick = makeClick(trigger);
  openArtifactOnPlainClick(chipClick, { id: ART_ID, version: 2 });
  assert.equal(chipClick.preventDefault.mock.calls.length, 1);
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: 2,
    conversationId: CH_ID,
    source: "message_chip",
  });
  assert.equal(takeArtifactReturnFocus(), trigger);

  // Card click with unseen comments opens at firstNewComment + pinned version
  const card = makeCard({
    pinned: true,
    version: 3,
    unseen: { newerVersion: false, newComments: 2, mentioned: false, firstNewComment: COMMENT_ID },
  });
  const cardClick = makeClick(trigger);
  assert.equal(openArtifactCardClick(card, cardClick), true);
  assert.equal(cardClick.preventDefault.mock.calls.length, 1);
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: 3,
    conversationId: CH_ID,
    source: "message_card",
    comments: { at: COMMENT_ID },
  });

  // Comment button opens comments list even with no unseen comment id
  const plainCard = makeCard({ pinned: false, unseen: undefined });
  assert.equal(openArtifactCardInPlace(plainCard, trigger, true), true);
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: null,
    conversationId: CH_ID,
    source: "message_card",
    comments: { at: null },
  });
});

test("outside the app shell (public/standalone page), openObject returns false and leaves native links alone", () => {
  const link = document.createElement("a");
  document.body.appendChild(link);
  cleanups.push(() => link.remove());

  const click = makeClick(link);
  openArtifactOnPlainClick(click, { id: ART_ID, version: null }, "link");
  assert.equal(click.preventDefault.mock.calls.length, 0);
  assert.equal(useArtifactViewerStore.getState().open, null);

  assert.equal(openArtifactCardClick(makeCard(), click), false);
  assert.equal(click.preventDefault.mock.calls.length, 0);
});

test("modified clicks leave browser navigation alone unless Desktop mini windows handle a card or home item", () => {
  const { trigger, cleanup: dropHost } = makeVisibleHost(CH_ID);
  cleanups.push(dropHost);
  const card = makeCard({ pinned: true, version: 2 });

  // Browser (no Desktop object windows): Cmd-click, Shift-click, middle-click all decline
  for (const mod of [{ metaKey: true }, { shiftKey: true }, { button: 1 }]) {
    const click = makeClick(trigger, mod);
    assert.equal(openArtifactCardClick(card, click), false);
    assert.equal(click.preventDefault.mock.calls.length, 0);
  }
  assert.equal(useArtifactViewerStore.getState().open, null);

  // Desktop object windows enabled: Cmd-click on a message card opens an Artifact window with its title
  objectWindowsMock.canOpen = true;
  const cardCmdClick = makeClick(trigger, { metaKey: true });
  assert.equal(openArtifactCardClick(card, cardCmdClick), true);
  assert.equal(cardCmdClick.preventDefault.mock.calls.length, 1);
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 1);
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls[0]?.[0], "artifact");
  assert.equal((objectWindowsMock.openObjectWindow.mock.calls[0]?.[2] as { title?: string } | undefined)?.title, "Q4 Plan");

  // Unpinned message card behind latest (v3 < latestVersion 4) still carries card.title even without a token scope
  const behindCard = makeCard({ pinned: false, version: 3, latestVersion: 4, title: "Behind Draft" });
  const behindCmdClick = makeClick(trigger, { metaKey: true });
  assert.equal(openArtifactCardClick(behindCard, behindCmdClick), true);
  assert.equal(behindCmdClick.preventDefault.mock.calls.length, 1);
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 2);
  assert.equal((objectWindowsMock.openObjectWindow.mock.calls[1]?.[2] as { title?: string } | undefined)?.title, "Behind Draft");

  // Cmd-click on a message chip still leaves native browser link untouched
  const chipCmdClick = makeClick(trigger, { metaKey: true });
  openArtifactOnPlainClick(chipCmdClick, { id: ART_ID, version: null });
  assert.equal(chipCmdClick.preventDefault.mock.calls.length, 0);
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 2);

  // Cmd-click on an Artifacts home list item opens an Artifact window with its title hint
  const homeCmdClick = makeClick(trigger, { ctrlKey: true });
  assert.equal(
    withArtifactTitleHint(ART_ID, "Home Doc", () => openObject(
      { kind: "artifact", artifactId: ART_ID },
      { from: "list", list: "artifacts", trigger: homeCmdClick, analyticsSource: "all" },
    )),
    true,
  );
  assert.equal(homeCmdClick.preventDefault.mock.calls.length, 1);
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 3);
  assert.equal((objectWindowsMock.openObjectWindow.mock.calls[2]?.[2] as { title?: string } | undefined)?.title, "Home Doc");
});

// raft-design navigation.md (raft-design#1649; #proj-workspace:#514): a card title is an object's opener, so a
// Cmd/Ctrl-click opens its own window where Raft has one; where none opens (object windows off or unavailable, the
// window limit) the click is a link's again: the system browser on Raft Desktop, as an Alt-click always is (before,
// an Alt-click opened it in place: isPlainPrimaryClick doesn't read Alt).
test("a card title's Cmd/Ctrl-click opens its window where one opens; else, and on Alt-click, the system browser on Raft Desktop", () => {
  const { host, cleanup: dropHost } = makeVisibleHost(CH_ID);
  cleanups.push(dropHost);
  const title = document.createElement("a");
  title.href = new URL(`/artifacts/${ART_ID}/v/2`, window.location.href).href;
  host.appendChild(title);
  const card = makeCard({ pinned: true, version: 2 });
  const systemBrowser = vi.fn();
  const bridged = window as unknown as { raftDesktop?: unknown };
  cleanups.push(() => {
    delete bridged.raftDesktop;
  });
  const click = (modifiers: Parameters<typeof makeClick>[1] = {}, type = "click") => Object.assign(makeClick(title, modifiers), { type, target: title });
  const desktop = () => {
    bridged.raftDesktop = { isDesktop: true, webPreview: {}, openInSystemBrowser: systemBrowser };
  };

  // Raft Desktop with a window that opens: Cmd/Ctrl-click opens it, nothing else.
  desktop();
  objectWindowsMock.canOpen = true;
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    const event = click(modifier);
    assert.equal(openArtifactCardClick(card, event), true);
    assert.equal(event.preventDefault.mock.calls.length, 1);
  }
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 2);
  assert.equal(systemBrowser.mock.calls.length, 0);

  // No window: object windows off or unavailable, or one that doesn't open (the window limit, refused).
  for (const [canOpen, opens] of [[false, true], [true, false]] as const) {
    objectWindowsMock.canOpen = canOpen;
    objectWindowsMock.openObjectWindow.mockImplementation(() => opens);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      systemBrowser.mockClear();
      const event = click(modifier);
      assert.equal(openArtifactCardClick(card, event), true, JSON.stringify({ canOpen, opens, modifier }));
      assert.equal(event.preventDefault.mock.calls.length, 1);
      assert.deepEqual(systemBrowser.mock.calls, [[title.href]]);
    }
  }
  objectWindowsMock.openObjectWindow.mockImplementation(() => true);

  // Alt-click: the system browser, window or not.
  for (const canOpen of [true, false]) {
    objectWindowsMock.canOpen = canOpen;
    systemBrowser.mockClear();
    const event = click({ altKey: true });
    assert.equal(openArtifactCardClick(card, event), true);
    assert.equal(event.preventDefault.mock.calls.length, 1);
    assert.deepEqual(systemBrowser.mock.calls, [[title.href]]);
  }
  assert.equal(useArtifactViewerStore.getState().open, null);

  // A plain click still opens it in place; a middle click (its auxclick) is still the native link's.
  systemBrowser.mockClear();
  const plain = click();
  assert.equal(openArtifactCardClick(card, plain), true);
  assert.equal(useArtifactViewerStore.getState().open?.id, ART_ID);
  useArtifactViewerStore.getState().close();
  const middle = click({ button: 1 }, "auxclick");
  assert.equal(openArtifactCardClick(card, middle), false);
  assert.equal(middle.preventDefault.mock.calls.length, 0);
  assert.equal(systemBrowser.mock.calls.length, 0);

  // No Desktop bridge (a browser): as before, Cmd/Ctrl-click is the native link's, an Alt-click opens it in place.
  delete bridged.raftDesktop;
  objectWindowsMock.canOpen = false;
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    const event = click(modifier);
    assert.equal(openArtifactCardClick(card, event), false);
    assert.equal(event.preventDefault.mock.calls.length, 0);
  }
  assert.equal(useArtifactViewerStore.getState().open, null);
  assert.equal(openArtifactCardClick(card, click({ altKey: true })), true);
  assert.equal(useArtifactViewerStore.getState().open?.id, ART_ID);
  assert.equal(systemBrowser.mock.calls.length, 0);
});

test("clicks inside an object window open another Artifact window when enabled, else raise main window into shell", () => {
  const dropShell = registerArtifactShell();
  cleanups.push(dropShell);

  const auxDoc = document.implementation.createHTMLDocument("aux");
  const auxBtn = auxDoc.createElement("button");
  auxDoc.body.appendChild(auxBtn);

  // Object windows available: opens an Artifact object window without raising main window
  objectWindowsMock.canOpen = true;
  assert.equal(
    openObject({ kind: "artifact", artifactId: ART_ID }, { from: "conversation", triggerEl: auxBtn, analyticsSource: "message_chip" }),
    true,
  );
  assert.equal(objectWindowsMock.openObjectWindow.mock.calls.length, 1);
  assert.equal(objectWindowsMock.raiseMainWindow.mock.calls.length, 0);

  // Object windows unavailable: raises main window and opens in ShellArtifactHost (conversationId: null)
  objectWindowsMock.canOpen = false;
  assert.equal(
    openObject({ kind: "artifact", artifactId: ART_ID }, { from: "conversation", triggerEl: auxBtn, analyticsSource: "message_chip" }),
    true,
  );
  assert.equal(objectWindowsMock.raiseMainWindow.mock.calls.length, 1);
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: null,
    conversationId: null,
    cover: null,
    source: "message_chip",
  });
});

test("dialog cover, activity detail source, Files rows, announcements, and Artifacts home page all route through openObject", () => {
  const dropShell = registerArtifactShell();
  cleanups.push(dropShell);

  // Inside a dialog surface: opens with cover pointing to the dialog surface
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const surface = document.createElement("div");
  surface.setAttribute("data-slot", "dialog-surface");
  const dialogBtn = document.createElement("button");
  surface.appendChild(dialogBtn);
  dialog.appendChild(surface);
  document.body.appendChild(dialog);
  cleanups.push(() => dialog.remove());

  assert.equal(
    openObject({ kind: "artifact", artifactId: ART_ID }, { from: "conversation", triggerEl: dialogBtn, analyticsSource: "link" }),
    true,
  );
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: null,
    conversationId: null,
    cover: surface,
    source: "link",
  });

  // Inside [data-activity-detail]: source becomes "activity"
  const activity = document.createElement("div");
  activity.setAttribute("data-activity-detail", "");
  const activityBtn = document.createElement("button");
  activity.appendChild(activityBtn);
  document.body.appendChild(activity);
  cleanups.push(() => activity.remove());

  openArtifactOnPlainClick(makeClick(activityBtn), { id: ART_ID, version: null });
  assert.equal(useArtifactViewerStore.getState().open?.source, "activity");

  // Files row (sideCard: true vs false) and channel announcement
  const rowBtn = document.createElement("button");
  document.body.appendChild(rowBtn);
  cleanups.push(() => rowBtn.remove());

  openConversationArtifact(makeCard(), rowBtn, CH_ID, { sideCard: true });
  assert.equal(useArtifactViewerStore.getState().open?.conversationId, CH_ID);

  openConversationArtifact(makeCard(), rowBtn, CH_ID, { sideCard: false });
  assert.equal(useArtifactViewerStore.getState().open?.conversationId, null);

  assert.equal(openChannelAnnouncement(ART_ID, rowBtn, CH_ID), true);
  assert.equal(useArtifactViewerStore.getState().open?.conversationId, CH_ID);

  // Programmatic open without a DOM trigger (ArtifactRecentTitle fallback)
  assert.equal(openObject({ kind: "artifact", artifactId: ART_ID }, { from: "panel", conversationId: CH_ID, analyticsSource: "other" }), true);
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: null,
    conversationId: CH_ID,
    source: "other",
  });

  // Artifacts home page opener takes over plain clicks outside dialogs
  const pageOpener = vi.fn();
  const dropPage = registerArtifactsPageOpener(pageOpener);
  cleanups.push(dropPage);
  assert.equal(
    openObject({ kind: "artifact", artifactId: ART_ID }, { from: "list", list: "artifacts", triggerEl: rowBtn, analyticsSource: "all" }),
    true,
  );
  assert.deepEqual(pageOpener.mock.calls, [[{ id: ART_ID, version: null }, "all"]]);
  assert.equal(takeArtifactReturnFocus(), rowBtn);
});

function AddressHarness() {
  useArtifactViewerAddress();
  return null;
}

test("URL deep links (conversation and shell places) route through openObject", () => {
  const spy = vi.fn((ref, opts) => openArtifactLegacy(ref, opts));
  const restore = registerLegacyOpener("artifact", spy);
  cleanups.push(restore);

  // Channel deep link: /s/acme/channel/ch-1?artifact=<id>&version=2
  // ensureArtifactLegacyOpener is idempotent and does not clobber a registered test spy
  ensureArtifactLegacyOpener();
  window.history.replaceState(null, "", CHANNEL_DEEP_LINK);
  const first = render(
    <MemoryRouter initialEntries={CHANNEL_DEEP_LINK_ENTRIES}>
      <AddressHarness />
    </MemoryRouter>,
  );
  assert.equal(spy.mock.calls.length, 1);
  assert.deepEqual(spy.mock.calls[0]?.[0], { kind: "artifact", artifactId: ART_ID, version: 2 });
  assert.deepEqual(spy.mock.calls[0]?.[1], { from: "url", conversationId: CH_ID, analyticsSource: "link" });
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: 2,
    conversationId: CH_ID,
    source: "link",
  });
  act(() => {
    first.unmount();
  });

  // Shell deep link: /s/acme/saved?artifact=<id>
  spy.mockClear();
  useArtifactViewerStore.getState().close();
  window.history.replaceState(null, "", SHELL_DEEP_LINK);
  const second = render(
    <MemoryRouter initialEntries={SHELL_DEEP_LINK_ENTRIES}>
      <AddressHarness />
    </MemoryRouter>,
  );
  assert.equal(spy.mock.calls.length, 1);
  assert.deepEqual(spy.mock.calls[0]?.[0], { kind: "artifact", artifactId: ART_ID });
  assert.deepEqual(spy.mock.calls[0]?.[1], { from: "url", analyticsSource: "link" });
  assert.deepEqual(useArtifactViewerStore.getState().open, {
    id: ART_ID,
    version: null,
    conversationId: null,
    cover: null,
    source: "link",
  });
  act(() => {
    second.unmount();
  });
});
