// DOM nodes never go to node:assert as values (enforced by raft-test/no-dom-node-in-assert).
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { asArtifactId, asChannelId, asMessageId } from "@botiverse/raft-shared";
import type { ArtifactBacklinkMessage, ArtifactViewerData } from "@botiverse/raft-shared";

import { ArtifactBacklinksList } from "../src/apps/artifacts/ArtifactBacklinksList";
import { namedBacklinkMessages } from "../src/apps/artifacts/artifactBacklinksModel";
import { artifactShareHost, setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { ArtifactMessageOpeningContext } from "../src/apps/artifacts/useArtifactBacklinks";
import { installArtifactShareHost } from "../src/components/message/artifactShareHost";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const surface = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../src/apps/artifacts/ArtifactSurface", () => ({
  useArtifactSurface: () => surface.current,
}));

const { ArtifactDetailsTitle } = await import("../src/apps/artifacts/ArtifactDetailsTitle");

const originalChannels = useChannelStore.getState();
const originalServer = useServerStore.getState();

const VIEWER_DATA = {
  card: {
    id: asArtifactId("pt_00000000-0000-4000-8000-000000000426"),
    title: "Q4 Roadmap",
    kind: "markdown",
    version: 1,
    latestVersion: 1,
    home: { kind: "conversation", conversation: { id: asChannelId("ch-ws"), name: "proj-workspace", type: "channel" } },
    author: { type: "user", id: "u1", name: "Remy", avatarUrl: null },
    updatedAt: "2026-11-25T07:00:00.000Z",
    fromAnotherServer: false,
  },
  origin: {
    messageId: asMessageId("m-origin"),
    conversationId: asChannelId("ch-ws"),
    via: "link",
  },
  versions: [
    { number: 1, createdAt: "2026-11-25T07:00:00.000Z", publisher: { type: "user", id: "u1", name: "Remy", avatarUrl: null } },
  ],
  files: [],
  entry: "index.md",
} as unknown as ArtifactViewerData;

beforeEach(() => {
  installArtifactShareHost();
  useServerStore.setState({ current: { id: "srv-raft", slug: "raft", name: "Raft", role: "member" } as never });
  useChannelStore.setState({
    loading: false,
    channels: [
      { id: "ch-ws", name: "proj-workspace", description: null, type: "channel", createdAt: "2026-11-25T00:00:00.000Z" } as Channel,
    ],
    dmChannels: [],
    loungeChannels: [],
  });
});

afterEach(() => {
  cleanup();
  setArtifactShareHost(null);
  surface.current = null;
  useChannelStore.setState(originalChannels, true);
  useServerStore.setState(originalServer, true);
});

test("ArtifactDetailsTitle omits the separate Original message section even when data.origin is present (#426)", async () => {
  surface.current = { data: VIEWER_DATA, presence: null, actions: {}, chipRef: { current: null }, pickVersion: () => {} };
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactDetailsTitle testId="artifact-viewer-title" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("artifact-details-trigger"));
  await screen.findByTestId("artifact-details");

  assert.ok(screen.queryByTestId("artifact-details-scope") !== null);
  assert.ok(screen.queryAllByTestId("artifact-details-version").length > 0);
  assert.ok(screen.queryByTestId("artifact-details-origin") === null, "Original message lives in Linked from instead");
});

const OPENING_CONTEXT = { replace: false } as const;
const NO_DOCUMENTS: readonly [] = [];
const BACKLINK_ITEMS: ArtifactBacklinkMessage[] = [
  {
    messageId: asMessageId("m-share-origin"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
    createdAt: "2026-11-25T06:00:00.000Z",
    excerpt: "",
    isOrigin: true,
    originVia: "share",
  },
  {
    messageId: asMessageId("m-attach-named-origin"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
    createdAt: "2026-11-25T06:05:00.000Z",
    excerpt: "spec.pdf",
    isOrigin: true,
    originVia: "attachment",
  },
  {
    messageId: asMessageId("m-attach-unnamed-origin"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
    createdAt: "2026-11-25T06:10:00.000Z",
    excerpt: "",
    isOrigin: true,
    originVia: "attachment",
  },
  {
    messageId: asMessageId("m-link-only"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
    createdAt: "2026-11-25T07:00:00.000Z",
    excerpt: "",
  },
];

const THREAD_REPLIES_ONLY_ITEMS: ArtifactBacklinkMessage[] = [
  {
    messageId: asMessageId("m-thread-origin-reply"),
    conversationId: asChannelId("ch-ws"),
    threadRootId: asMessageId("m-thread-root-a"),
    threadRoot: { excerpt: "Design review thread" },
    author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
    createdAt: "2026-11-25T06:10:00.000Z",
    excerpt: "Uploaded v1 draft",
    isOrigin: true,
    originVia: "attachment",
  },
  {
    messageId: asMessageId("m-thread-newer-reply"),
    conversationId: asChannelId("ch-ws"),
    threadRootId: asMessageId("m-thread-root-a"),
    threadRoot: { excerpt: "Design review thread" },
    author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
    createdAt: "2026-11-25T07:10:00.000Z",
    excerpt: "Looks good",
  },
  {
    messageId: asMessageId("m-other-msg"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
    createdAt: "2026-11-25T07:30:00.000Z",
    excerpt: "Separate mention",
  },
];

const THREAD_WITH_LINKING_OPENING_ITEMS: ArtifactBacklinkMessage[] = [
  {
    messageId: asMessageId("m-thread-origin-reply-b"),
    conversationId: asChannelId("ch-ws"),
    threadRootId: asMessageId("m-thread-root-b"),
    threadRoot: { excerpt: "Thread opening with link" },
    author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
    createdAt: "2026-11-25T06:20:00.000Z",
    excerpt: "Original reply",
    isOrigin: true,
    originVia: "share",
  },
  {
    messageId: asMessageId("m-thread-newer-reply-b"),
    conversationId: asChannelId("ch-ws"),
    threadRootId: asMessageId("m-thread-root-b"),
    threadRoot: { excerpt: "Thread opening with link" },
    author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
    createdAt: "2026-11-25T07:20:00.000Z",
    excerpt: "Follow-up reply",
  },
  {
    messageId: asMessageId("m-thread-root-b"),
    conversationId: asChannelId("ch-ws"),
    author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
    createdAt: "2026-11-25T06:00:00.000Z",
    excerpt: "Thread opening with link",
  },
];

function BacklinksHarness({ items }: { items: readonly ArtifactBacklinkMessage[] }) {
  const nameOf = artifactShareHost().useConversationNames!();
  const discussions = namedBacklinkMessages(items, nameOf);
  return (
    <ArtifactMessageOpeningContext.Provider value={OPENING_CONTEXT}>
      <ArtifactBacklinksList documents={NO_DOCUMENTS} discussions={discussions} />
    </ArtifactMessageOpeningContext.Provider>
  );
}

test("ArtifactBacklinksList renders positive fallback labels for bare-link and attachment origins and marks each origin with the Original message badge (#426)", () => {
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <BacklinksHarness items={BACKLINK_ITEMS} />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  const badges = screen.getAllByTestId("artifact-backlinks-origin-badge");
  assert.equal(badges.length, 3);
  for (const badge of badges) assert.equal(badge.textContent, "Original message");

  const rows = screen.getAllByTestId("artifact-backlinks-discussion");
  const byId = new Map(rows.map((row) => [row.getAttribute("data-message-id"), row.textContent ?? ""]));
  assert.match(byId.get("m-share-origin") ?? "", /Shared the link/, "empty-text link/share origin shows Shared the link");
  assert.match(byId.get("m-attach-named-origin") ?? "", /spec\.pdf/, "attachment origin with filename shows the filename");
  assert.match(byId.get("m-attach-unnamed-origin") ?? "", /Shared a file/, "attachment origin without filename shows Shared a file");
  assert.match(byId.get("m-link-only") ?? "", /Shared the link/, "non-origin link-only row keeps Shared the link");
});

test("ArtifactBacklinksList keeps an origin thread-reply group first with the origin reply topmost while its thread header opens the newest linking reply (#426)", () => {
  const opened: Array<{ messageId: string; replace?: boolean }> = [];
  const host = artifactShareHost();
  setArtifactShareHost({
    ...host,
    useOpenMessage: () => (_where, messageId, options) => {
      opened.push({ messageId, replace: options?.replace });
    },
  });

  // Case 1: thread with only replies (opening does not link); origin reply is older than a newer linking reply.
  const firstRender = render(
    <TestIntlProvider>
      <MemoryRouter>
        <BacklinksHarness items={THREAD_REPLIES_ONLY_ITEMS} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const groups1 = screen.getAllByTestId("artifact-backlinks-discussion-group");
  assert.equal(groups1.length, 2);
  const replyRows1 = groups1[0]!.querySelectorAll('[data-testid="artifact-backlinks-discussion"]');
  assert.deepEqual(
    Array.from(replyRows1, (el) => el.getAttribute("data-message-id")),
    ["m-thread-origin-reply", "m-thread-newer-reply"],
    "origin reply is topmost inside the first group",
  );
  const threadHeader1 = groups1[0]!.querySelector('[data-testid="artifact-backlinks-thread"]')!;
  assert.equal(threadHeader1.getAttribute("data-message-id"), "m-thread-newer-reply");
  fireEvent.click(threadHeader1);
  assert.deepEqual(opened, [{ messageId: "m-thread-newer-reply", replace: false }]);
  firstRender.unmount();

  // Case 2: thread where BOTH the opening message and a reply link, and the reply is the origin.
  // The opening message serves ONLY as the thread title (no duplicate row under replies).
  opened.length = 0;
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <BacklinksHarness items={THREAD_WITH_LINKING_OPENING_ITEMS} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const groups2 = screen.getAllByTestId("artifact-backlinks-discussion-group");
  assert.equal(groups2.length, 1);
  const rows2 = groups2[0]!.querySelectorAll('[data-testid="artifact-backlinks-discussion"]');
  assert.deepEqual(
    Array.from(rows2, (el) => el.getAttribute("data-message-id")),
    ["m-thread-origin-reply-b", "m-thread-newer-reply-b"],
    "origin reply is first among replies and the linking opening message is not duplicated below the thread title",
  );
  const threadHeader2 = groups2[0]!.querySelector('[data-testid="artifact-backlinks-thread"]')!;
  assert.equal(threadHeader2.getAttribute("data-message-id"), "m-thread-newer-reply-b");
  fireEvent.click(threadHeader2);
  assert.deepEqual(opened, [{ messageId: "m-thread-newer-reply-b", replace: false }]);
});

test("ArtifactBacklinksList pins the Original message first ahead of both Documents and Discussions (#proj-mobile:#366)", () => {
  const docCard = {
    ...VIEWER_DATA.card,
    id: asArtifactId("pt_00000000-0000-4000-8000-000000000999"),
    title: "Referencing Doc",
  };
  const items: ArtifactBacklinkMessage[] = [
    {
      messageId: asMessageId("m-other-discussion"),
      conversationId: asChannelId("ch-ws"),
      author: { type: "user", id: "u2", displayName: "Kirby", avatarUrl: null },
      createdAt: "2026-11-25T09:00:00.000Z",
      excerpt: "Later discussion",
    },
    {
      messageId: asMessageId("m-pinned-origin"),
      conversationId: asChannelId("ch-ws"),
      author: { type: "user", id: "u1", displayName: "Remy", avatarUrl: null },
      createdAt: "2026-11-25T05:00:00.000Z",
      excerpt: "Where it was posted",
      isOrigin: true,
      originVia: "share",
    },
  ];
  function WithDocsHarness() {
    const nameOf = artifactShareHost().useConversationNames!();
    const discussions = namedBacklinkMessages(items, nameOf);
    return (
      <ArtifactMessageOpeningContext.Provider value={OPENING_CONTEXT}>
        <ArtifactBacklinksList documents={[docCard]} discussions={discussions} />
      </ArtifactMessageOpeningContext.Provider>
    );
  }
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <WithDocsHarness />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const list = screen.getByTestId("artifact-backlinks-list");
  const sectionIds = Array.from(list.children, (el) => el.getAttribute("data-testid"));
  assert.deepEqual(sectionIds, [
    "artifact-backlinks-origin",
    "artifact-backlinks-documents",
    "artifact-backlinks-discussions",
  ]);
  const originRows = screen.getByTestId("artifact-backlinks-origin").querySelectorAll('[data-testid="artifact-backlinks-discussion"]');
  assert.deepEqual(Array.from(originRows, (el) => el.getAttribute("data-message-id")), ["m-pinned-origin"]);
  const otherRows = screen.getByTestId("artifact-backlinks-discussions").querySelectorAll('[data-testid="artifact-backlinks-discussion"]');
  assert.deepEqual(Array.from(otherRows, (el) => el.getAttribute("data-message-id")), ["m-other-discussion"]);
  // A document names the other Artifact as every Artifact row does (#proj-mobile:#440): the type chip and the title,
  // no 40px tile; then the meta line with where it lives (the documents come from many places), and no version.
  const doc = screen.getByTestId("artifact-backlinks-document");
  assert.equal(within(doc).getByTestId("artifact-card-type").textContent, "MD");
  assert.ok(doc.querySelector('[data-slot="file-preview"]') === null, "no 40px tile");
  const meta = within(doc).getByTestId("artifact-backlinks-document-meta");
  assert.equal(within(meta).getByTestId("artifact-meta-location").textContent, "proj-workspace");
  assert.ok(within(meta).queryByTestId("artifact-card-version") === null, "no version");
});
