// DOM nodes never go to node:assert as values (enforced by raft-test/no-dom-node-in-assert).
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { asArtifactCommentDraftId, asArtifactCommentId, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactCommentDraft, ArtifactPresence, ArtifactSettled, ArtifactViewerData, ArtifactWebBacklinks } from "@botiverse/raft-shared";
import type { ObjectWatchSignal } from "../src/objects/objectWatch";

import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests, viewerKey } from "../src/apps/artifacts/artifactSource";
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { SUPPORTS_FIELD_SIZING } from "../src/components/message/useComposerAutosize";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

const watchListeners = vi.hoisted(() => new Map<string, Set<(signal: ObjectWatchSignal) => void>>());
vi.mock("../src/objects/objectWatch", () => ({
  watchObject: (kind: string, id: string, listener: (signal: ObjectWatchSignal) => void) => {
    const key = `${kind}:${id}`;
    let set = watchListeners.get(key);
    if (!set) {
      set = new Set();
      watchListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) watchListeners.delete(key);
    };
  },
  useStandaloneObjectWatchSocket: () => {},
}));

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));

function emitWatchSignal(id: string, signal: ObjectWatchSignal) {
  const set = watchListeners.get(`artifact:${id}`);
  if (!set) return;
  for (const listener of [...set]) listener(signal);
}

const { default: ArtifactStandalonePage } = await import("../src/apps/artifacts/ArtifactStandalonePage");

const USER_ID = "phone-talk-user";
const ID = asArtifactId("pt_fake-bundle-report");
const OTHER_ID = asArtifactId("pt_22222222-2222-4222-8222-222222222222");
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };
const UNAVAILABLE_EL = <div>Unavailable</div>;

const SETTLED: ArtifactSettled = {
  by: { type: "agent", id: "a-juno", name: "juno", displayName: "Juno", avatarUrl: null },
  at: "2026-11-25T07:00:00Z",
  version: 1,
};

const STUB_SHARE_HOST: ArtifactShareHost = {
  ForwardDialog: () => null,
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: () => null,
  conversationOf: () => null,
};

let baseData: ArtifactViewerData;
let backlinksFixture: ArtifactWebBacklinks;
const cleanups: Array<() => void> = [];
const realMatchMedia = window.matchMedia;

function mockMedia({ phone, touch }: { phone: boolean; touch: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: (phone && query.includes("max-width")) || (touch && query.includes("pointer: coarse")),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function installHostMode(query: string) {
  __embedTestInternals.reset();
  window.history.replaceState(null, "", `/${query}`);
  const mode = __embedTestInternals.parseEmbedMode(query);
  cleanups.push(__setEmbedModeForTests(mode));
}

function renderStandalone(data: ArtifactViewerData) {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactStandalonePage
          target={{ id: data.card.id, version: null }}
          server={ACME}
          seed={{ key: viewerKey({ id: data.card.id, version: null }), data }}
          onGo={vi.fn()}
          onPickVersion={vi.fn()}
          unavailable={UNAVAILABLE_EL}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("fake fixture failed");
  baseData = {
    ...result.data,
    card: {
      ...result.data.card,
      author: { type: "agent", id: "a-juno", name: "juno", displayName: "Juno", avatarUrl: null },
      settled: SETTLED,
    },
    capabilities: { ...result.data.capabilities, comment: true },
  };
  backlinksFixture = {
    documents: {
      items: [{ ...baseData.card, id: OTHER_ID, title: "Related doc" }],
      total: 1,
      capped: false,
    },
    discussions: { items: [], total: 0, capped: false },
  };
});

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = realMatchMedia;
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  setArtifactShareHost(STUB_SHARE_HOST);
});

afterEach(() => {
  cleanup();
  watchListeners.clear();
  window.matchMedia = realMatchMedia;
  for (const fn of cleanups.splice(0).reverse()) fn();
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  signOutReaderForTests();
  localStorage.clear();
  __embedTestInternals.reset();
  window.history.replaceState(null, "", "/");
});

test("phone Artifact page has a 5-control head, bottom talk bar, Details Linked-from row, no bottom backlinks strip, and Desktop mode next to Report a display problem (#proj-mobile:#366)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser");
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getComments: async () => ({ comments: [], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
  } as unknown as ArtifactSource);

  renderStandalone(baseData);

  // Talk bar is a fake-input button (not a real fixed textarea) with agent placeholder.
  const talkInput = await screen.findByTestId("artifact-phone-talk-input");
  assert.equal(talkInput.tagName, "BUTTON");
  assert.match(talkInput.textContent ?? "", /Tell Juno what to change/);

  // 5-control head: no comments toggle, no settled tag, no backlinks chip, no open-in-browser.
  assert.ok(screen.queryByTestId("artifact-review-comments") === null);
  assert.ok(screen.queryByTestId("artifact-page-comments-toggle") === null);
  assert.ok(screen.queryByTestId("artifact-settled-tag") === null);
  assert.ok(screen.queryByTestId("artifact-backlinks-chip") === null);
  assert.ok(screen.queryByTestId("artifact-page-host-open-in-browser") === null);
  assert.ok(screen.queryByTestId("artifact-backlinks-strip") === null);

  // At 0 comments the talk bar count button shows only the icon, no "0".
  const countBtn = screen.getByTestId("artifact-phone-talk-comments");
  assert.ok(countBtn.querySelector("[data-testid='artifact-comment-count']") === null);

  // Details popover holds "Linked from 1" row which opens the backlinks bottom sheet.
  fireEvent.click(screen.getByTestId("artifact-details-trigger"));
  const detailsBacklinks = await screen.findByTestId("artifact-details-backlinks");
  assert.match(detailsBacklinks.textContent ?? "", /Linked from 1/);
  fireEvent.click(detailsBacklinks);
  assert.ok(await screen.findByTestId("artifact-backlinks-sheet") !== null);

  // ⋯ menu places Desktop mode in the display group after Report a display problem, not first.
  fireEvent.click(screen.getByTestId("artifact-page-menu-trigger"));
  const desktopItem = await screen.findByTestId("artifact-page-menu-host-desktop-mode");
  const copyItem = screen.getByTestId("artifact-page-menu-copy-link");
  assert.ok(Boolean(copyItem.compareDocumentPosition(desktopItem) & Node.DOCUMENT_POSITION_FOLLOWING));
});

test("sending a comment shows 'Sent to Juno', saving an unsent draft switches to '1 draft · Send', and clearing drafts restores 'Sent to Juno' (DiRenJie msg=00342316)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode");

  const storedComments: ArtifactComment[] = [];
  const storedDrafts: ArtifactCommentDraft[] = [];
  let seq = 0;

  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => ({ documents: { items: [], total: 0, capped: false }, discussions: { items: [], total: 0, capped: false } }),
    getComments: async () => ({ comments: [...storedComments], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [...storedDrafts] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
    postComment: async (_id, input) => {
      seq += 1;
      const comment: ArtifactComment = {
        id: asArtifactCommentId(`c_00000000-0000-4000-8000-00000000000${seq}`),
        version: input.version,
        target: input.target,
        replyTo: input.replyTo ?? null,
        author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
        body: input.body,
        images: [],
        createdAt: "2026-11-25T08:30:00.000Z",
        editedAt: null,
        deletedAt: null,
        resolvedAt: null,
        resolvedBy: null,
      };
      storedComments.push(comment);
      return { comment };
    },
    createReviewDraft: async (_id, input) => {
      seq += 1;
      const draft: ArtifactCommentDraft = {
        id: asArtifactCommentDraftId(`d_00000000-0000-4000-8000-00000000000${seq}`),
        version: input.version,
        target: input.target,
        replyTo: input.replyTo ?? null,
        body: input.body,
        images: [],
        createdAt: "2026-11-25T08:31:00.000Z",
        updatedAt: "2026-11-25T08:31:00.000Z",
        expiresAt: "2026-12-02T08:31:00.000Z",
      };
      storedDrafts.push(draft);
      return { draft };
    },
    submitReview: async () => {
      const posted: ArtifactComment[] = storedDrafts.splice(0).map((draft, i) => ({
        id: asArtifactCommentId(`c_00000000-0000-4000-8000-00000000009${i}`),
        version: draft.version,
        target: draft.target,
        replyTo: draft.replyTo,
        author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
        body: draft.body,
        images: [],
        createdAt: "2026-11-25T08:32:00.000Z",
        editedAt: null,
        deletedAt: null,
        resolvedAt: null,
        resolvedBy: null,
      }));
      storedComments.push(...posted);
      return {
        review: {
          id: "r_1" as never,
          artifactId: ID,
          version: 1,
          author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
          body: null,
          createdAt: "2026-11-25T08:32:00.000Z",
          commentCount: posted.length,
        },
        comments: posted,
      };
    },
  } as unknown as ArtifactSource);

  renderStandalone(baseData);

  // 1. Send comment #1 from the talk bar (both talk-bar buttons use the touch-responsive control radius).
  const talkInput = await screen.findByTestId("artifact-phone-talk-input");
  const talkComments = screen.getByTestId("artifact-phone-talk-comments");
  assert.ok(talkInput.className.includes("rounded-(--control-radius)"));
  assert.ok(talkComments.className.includes("rounded-(--control-radius)"));
  fireEvent.click(talkInput);
  const input1 = await screen.findByTestId("artifact-comment-input");
  // While the keyboard reply composer is open over the footer, the talk dock keeps its in-flow
  // slot reserved (invisible + inert) so the document/iframe height never bounces (#457).
  const reservedDock = screen.getByTestId("artifact-phone-talk-dock");
  assert.equal(reservedDock.getAttribute("data-reserved-for-composer"), "true");
  assert.equal(reservedDock.getAttribute("aria-hidden"), "true");
  assert.ok(reservedDock.className.includes("invisible"));
  fireEvent.change(input1, { target: { value: "Move meeting time to 7:30" } });
  fireEvent.click(screen.getByTestId("artifact-comment-send"));

  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "sent");
    assert.match(status.textContent ?? "", /Sent to Juno/);
  });
  assert.equal(screen.getByTestId("artifact-phone-talk-dock").getAttribute("data-reserved-for-composer"), null);

  // 2. Open talk bar again while the status line is present: the status line stays inside the
  // invisible reserved dock so opening the composer doesn't jump by the status line's height (~36px).
  fireEvent.click(screen.getByTestId("artifact-phone-talk-input"));
  const input2 = await screen.findByTestId("artifact-comment-input");
  const statusWhileComposerOpen = screen.getByTestId("artifact-phone-status-line");
  assert.equal(
    statusWhileComposerOpen.closest("[data-testid='artifact-phone-talk-dock']")?.getAttribute("data-reserved-for-composer"),
    "true",
  );
  assert.equal(
    statusWhileComposerOpen.closest("[data-testid='artifact-phone-talk-dock']")?.getAttribute("aria-hidden"),
    "true",
  );
  assert.ok(
    statusWhileComposerOpen.closest("[data-testid='artifact-phone-talk-dock']")?.className.includes("invisible") ?? false,
  );
  fireEvent.change(input2, { target: { value: "Also switch to Exit B" } });
  fireEvent.click(screen.getByTestId("artifact-review-comment-cancel"));

  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "drafts");
    assert.match(status.textContent ?? "", /1 unsent draft/);
    assert.equal(screen.getByTestId("artifact-phone-status-action").textContent, "Send");
  });
  // No floating drafts pill on phone.
  assert.ok(screen.queryByTestId("artifact-review-bar") === null);

  // 3. Send the draft from the status line -> drafts clear, 'Sent to Juno' returns, and the comments sheet stays closed (#proj-mobile:#366).
  fireEvent.click(screen.getByTestId("artifact-phone-status-action"));
  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "sent");
    assert.match(status.textContent ?? "", /Sent to Juno/);
  });
  assert.ok(screen.queryByTestId("artifact-page-comments-sheet") === null, "sending drafts from the status line keeps the page visible");

  // 4. Opening the comments sheet does NOT auto-focus a textarea and renders the talk bar in its footer.
  fireEvent.click(screen.getByTestId("artifact-phone-talk-comments"));
  await screen.findByTestId("artifact-page-comments-sheet");
  assert.notEqual(document.activeElement?.tagName, "TEXTAREA");
  assert.ok(screen.getByTestId("artifact-phone-sheet-talk-input") !== null);
  assert.ok(screen.queryByTestId("artifact-list-composer") === null);
});

test("Desktop mode (hostDesktop=on) and hostHead split-pane omit the talk bar and keep desktop header controls (#proj-mobile:#366)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode&hostDesktop=on");
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getComments: async () => ({ comments: [], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [] }),
  } as unknown as ArtifactSource);

  const desktopModeView = renderStandalone(baseData);
  await waitFor(() => {
    assert.ok(screen.getByTestId("artifact-backlinks-chip") !== null);
  });
  assert.ok(screen.queryByTestId("artifact-phone-talk-bar") === null);
  assert.ok(screen.getByTestId("artifact-review-comments") !== null);
  desktopModeView.unmount();

  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode&hostHead=56");
  renderStandalone(baseData);
  await waitFor(() => {
    assert.ok(screen.getByTestId("artifact-backlinks-chip") !== null);
  });
  assert.ok(screen.queryByTestId("artifact-phone-talk-bar") === null);
  assert.ok(screen.getByTestId("artifact-review-comments") !== null);
});

test("live working object:watch ping updates presence to show 'Juno is working on it', shows 'Got your comment' when viewer commented, and clears on working clear or TTL expiry (#proj-mobile:#377)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode");

  let presenceReply: ArtifactPresence = { viewing: [], readCurrentVersion: [], readOtherVersion: [] };
  let commentReads = 0;
  let presenceReads = 0;

  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => ({ documents: { items: [], total: 0, capped: false }, discussions: { items: [], total: 0, capped: false } }),
    getComments: async () => {
      commentReads += 1;
      return { comments: [], olderCursor: null };
    },
    reviewDrafts: async () => ({ drafts: [] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
    presence: async () => {
      presenceReads += 1;
      return presenceReply;
    },
    postComment: async (_id, input) => ({
      comment: {
        id: asArtifactCommentId("c_00000000-0000-4000-8000-000000000101"),
        version: input.version,
        target: input.target,
        replyTo: input.replyTo ?? null,
        author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
        body: input.body,
        images: [],
        createdAt: "2026-11-25T09:00:00.000Z",
        editedAt: null,
        deletedAt: null,
        resolvedAt: null,
        resolvedBy: null,
      },
    }),
  } as unknown as ArtifactSource);

  renderStandalone(baseData);
  await screen.findByTestId("artifact-phone-talk-input");
  await waitFor(() => assert.ok(presenceReads >= 1));
  const commentsBeforePing = commentReads;
  assert.ok(screen.queryByTestId("artifact-phone-status-line") === null);

  // 1. Another viewer wakes the agent -> "working" ping refreshes presence without re-reading comments.
  const now = Date.now();
  presenceReply = {
    viewing: [],
    readCurrentVersion: [],
    readOtherVersion: [],
    agentWorking: {
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 120_000).toISOString(),
    },
  };
  act(() => emitWatchSignal(ID, "working"));

  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "agent-working");
    assert.match(status.textContent ?? "", /Juno is working on it/);
    assert.doesNotMatch(status.textContent ?? "", /Got your comment/);
  });
  assert.equal(commentReads, commentsBeforePing, "'working' ping must not trigger comment reload");

  // 2. This viewer sends a comment -> detail text shows "Got your comment" while agentWorking stays live.
  fireEvent.click(screen.getByTestId("artifact-phone-talk-input"));
  fireEvent.change(await screen.findByTestId("artifact-comment-input"), { target: { value: "Make the chart larger" } });
  fireEvent.click(screen.getByTestId("artifact-comment-send"));
  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "agent-working");
    assert.match(status.textContent ?? "", /Juno is working on it/);
    assert.match(status.textContent ?? "", /Got your comment/);
  });

  // 3. Server clears agentWorking -> "working" ping drops back to "Sent to Juno".
  presenceReply = { viewing: [], readCurrentVersion: [], readOtherVersion: [] };
  act(() => emitWatchSignal(ID, "working"));
  await waitFor(() => {
    const status = screen.getByTestId("artifact-phone-status-line");
    assert.equal(status.getAttribute("data-status-kind"), "sent");
    assert.match(status.textContent ?? "", /Sent to Juno/);
  });

  // 4. Short-lived TTL expires automatically on the client even without a server clear ping.
  const shortNow = Date.now();
  presenceReply = {
    viewing: [],
    readCurrentVersion: [],
    readOtherVersion: [],
    agentWorking: {
      since: new Date(shortNow).toISOString(),
      expiresAt: new Date(shortNow + 80).toISOString(),
    },
  };
  act(() => emitWatchSignal(ID, "working"));
  await waitFor(() => {
    assert.equal(screen.getByTestId("artifact-phone-status-line").getAttribute("data-status-kind"), "agent-working");
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("artifact-phone-status-line").getAttribute("data-status-kind"), "sent");
  }, { timeout: 2_000 });
});

test("the phone talk bar's box takes Return as a new line and grows to five lines without field-sizing, then scrolls (#proj-workspace:#469)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode");
  const postComment = vi.fn();
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => ({ documents: { items: [], total: 0, capped: false }, discussions: { items: [], total: 0, capped: false } }),
    getComments: async () => ({ comments: [], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
    postComment,
  } as unknown as ArtifactSource);
  // jsdom lays nothing out: a 24px line per line of text stands in for the textarea's content height.
  // CSS.supports answers false for field-sizing here (helpers/domSetup), as an older Android WebView does,
  // so the box must measure itself.
  assert.equal(SUPPORTS_FIELD_SIZING, false);
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) { return this.value.split("\n").length * 24; },
  });
  cleanups.push(() => { delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight; });

  renderStandalone(baseData);
  fireEvent.click(await screen.findByTestId("artifact-phone-talk-input"));
  const input = await screen.findByTestId("artifact-comment-input") as HTMLTextAreaElement;
  // The keyboard's row keeps raft-ui's cap (128px, five lines), not one of its own.
  assert.ok(input.className.includes("max-h-32"));
  assert.ok(!/\bmax-h-24\b/.test(input.className));

  // Return (the keyboard's 换行) is the textarea's own: a new line, never a send.
  fireEvent.change(input, { target: { value: "Make the title larger" } });
  assert.equal(fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13 }), true, "Enter is not prevented on a phone");
  fireEvent.change(input, { target: { value: "Make the title larger\nand the chart" } });
  await waitFor(() => assert.equal(input.style.height, "48px"));

  fireEvent.change(input, { target: { value: "one\ntwo\nthree\nfour" } });
  await waitFor(() => assert.equal(input.style.height, "96px"));
  fireEvent.change(input, { target: { value: "one\ntwo\nthree\nfour\nfive" } });
  await waitFor(() => assert.equal(input.style.height, "120px"));
  // Past five lines it stops at the cap and scrolls inside.
  fireEvent.change(input, { target: { value: "one\ntwo\nthree\nfour\nfive\nsix\nseven" } });
  await waitFor(() => assert.equal(input.style.height, "128px"));

  // Emptied, it is one line again at once.
  fireEvent.change(input, { target: { value: "" } });
  assert.equal(input.style.height, "24px");
  assert.equal(postComment.mock.calls.length, 0);
});

test("tapping the talk bar inside the Comments bottom sheet mounts and focuses the composer inline inside the modal Drawer (#proj-workspace:#519)", async () => {
  mockMedia({ phone: true, touch: true });
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode");

  const storedComments: ArtifactComment[] = [];
  const storedDrafts: ArtifactCommentDraft[] = [];
  let seq = 1;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getComments: async () => ({ comments: [...storedComments], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [...storedDrafts] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
    postComment: async (_id, input) => {
      const comment: ArtifactComment = {
        id: asArtifactCommentId(`c_00000000-0000-4000-8000-00000000020${seq++}`),
        version: input.version,
        target: input.target,
        replyTo: input.replyTo ?? null,
        author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
        body: input.body,
        images: [],
        createdAt: "2026-12-13T18:40:00.000Z",
        editedAt: null,
        deletedAt: null,
        resolvedAt: null,
        resolvedBy: null,
      };
      storedComments.push(comment);
      return { comment };
    },
    saveReviewDraft: async (_id, input) => {
      const draft: ArtifactCommentDraft = {
        id: asArtifactCommentDraftId(`d_00000000-0000-4000-8000-00000000020${seq++}`),
        artifactId: ID,
        version: input.version,
        target: input.target,
        replyTo: input.replyTo ?? null,
        author: { type: "user", id: USER_ID, name: "reader", displayName: "Reader", avatarUrl: null },
        body: input.body,
        images: [],
        createdAt: "2026-12-13T18:41:00.000Z",
        updatedAt: "2026-12-13T18:41:00.000Z",
        expiresAt: "2026-12-20T18:41:00.000Z",
      };
      storedDrafts.push(draft);
      return { draft };
    },
  } as unknown as ArtifactSource);

  renderStandalone(baseData);

  // 1. Open the Comments bottom sheet from the bottom-left comment button.
  fireEvent.click(await screen.findByTestId("artifact-phone-talk-comments"));
  const sheet = await screen.findByTestId("artifact-page-comments-sheet");
  const sheetInputBtn = screen.getByTestId("artifact-phone-sheet-talk-input");
  assert.ok(sheet.contains(sheetInputBtn));

  // 2. Tap the sheet's talk bar -> composer mounts INLINE inside the modal Drawer (not portaled at z-app behind it) and focuses synchronously.
  fireEvent.click(sheetInputBtn);
  const composers = screen.getAllByTestId("artifact-phone-talk-composer");
  assert.equal(composers.length, 1, "only one talk composer renders (never both sheet inline and page portal)");
  const composer = composers[0];
  assert.equal(composer.getAttribute("data-placement"), "sheet");
  assert.ok(sheet.contains(composer), "sheet talk composer must render inside DrawerContent so modal focus trap & z-dialog never block typing");
  assert.ok(!composer.className.includes("z-app"), "inline sheet composer must not float at z-app");
  const textarea = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
  assert.ok(sheet.contains(textarea));
  assert.ok(document.activeElement === textarea, "textarea receives focus inside the modal Drawer within the tap gesture");
  assert.equal(screen.getByTestId("artifact-phone-talk-dock").getAttribute("data-reserved-for-composer"), null);

  // 3. Typing and sending posts the comment, reveals it inside the sheet, and folds back to the sheet talk bar.
  fireEvent.change(textarea, { target: { value: "23654" } });
  assert.equal(textarea.value, "23654");
  fireEvent.click(screen.getByTestId("artifact-comment-send"));
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifact-phone-talk-composer") === null);
    assert.ok(screen.getByTestId("artifact-phone-sheet-talk-input") !== null);
    assert.match(sheet.textContent ?? "", /23654/);
  });

  // 4. Escape inside the sheet talk composer closes only the composer (not the whole Comments sheet) and keeps focus inside the sheet.
  fireEvent.click(screen.getByTestId("artifact-phone-sheet-talk-input"));
  const textarea2 = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
  fireEvent.keyDown(textarea2, { key: "Escape", code: "Escape" });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifact-phone-talk-composer") === null);
    assert.ok(screen.getByTestId("artifact-page-comments-sheet") !== null);
  });
  assert.ok(sheet.contains(document.activeElement), "closing sheet composer keeps focus inside CommentsSheet");

  // 5. Closing the Comments sheet while the sheet composer is open drops composer state cleanly (no stray page portal, and reopening starts closed).
  fireEvent.click(screen.getByTestId("artifact-phone-sheet-talk-input"));
  assert.ok(screen.getByTestId("artifact-phone-talk-composer") !== null);
  fireEvent.click(screen.getByTestId("artifact-comments-close"));
  await waitFor(() => {
    assert.ok(screen.queryByTestId("artifact-page-comments-sheet") === null);
    assert.ok(screen.queryByTestId("artifact-phone-talk-composer") === null);
  });
  fireEvent.click(screen.getByTestId("artifact-phone-talk-comments"));
  await screen.findByTestId("artifact-page-comments-sheet");
  assert.ok(screen.queryByTestId("artifact-phone-talk-composer") === null);
  assert.ok(screen.getByTestId("artifact-phone-sheet-talk-input") !== null);
});
