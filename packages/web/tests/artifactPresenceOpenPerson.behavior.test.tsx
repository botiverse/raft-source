// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// artin: the people in an Artifact's "N viewing" list open that person, by the app's rule for a person (the
// share host's useOpenPerson, core's coreArtifactShareHost):
// - inside the server's layout, the profile panel, as a message's avatar or a mention opens it (the profile
//   store: an agent on the reader's first tab, `ordered-first`; a person with no tab intent), and the list closes;
// - the viewer's own "You" row opens their own profile, as their avatar in a message does;
// - on the Artifact's own page (`/artifacts/<id>`, no panel there), the profile's address;
// - nobody behind the actor (`gone`: a deleted account) is plain text, not a button.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { asArtifactCommentId, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactActor, ArtifactCard, ArtifactComment, ArtifactPresence as Presence, ArtifactViewerData, ArtifactWebReview } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { ArtifactAgentFollowersControl } from "../src/apps/artifacts/ArtifactAgentFollowers";
import { CommentItem } from "../src/apps/artifacts/ArtifactCommentItem";
import { ReviewSummary } from "../src/apps/artifacts/ArtifactCommentsReviewParts";
import ArtifactMessageCard from "../src/apps/artifacts/ArtifactMessageCard";
import { ArtifactPresence } from "../src/apps/artifacts/ArtifactPresence";
import { ArtifactStatusSection } from "../src/apps/artifacts/ArtifactSettledParts";
import { ResolvedBy } from "../src/apps/artifacts/ArtifactThreadResolution";
import { ArtifactVersionHistorySheet, ArtifactVersionTag } from "../src/apps/artifacts/ArtifactVersionHistory";
import { ArtifactCommentsProvider } from "../src/apps/artifacts/ArtifactCommentsContext";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { coreArtifactShareHost } from "../src/components/message/artifactShareHost";
import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import { useProfileStore } from "../src/store/profileStore";
import { useServerStore } from "../src/store/serverStore";

const ID = asArtifactId("pt_fake-bundle-report");
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };
const kirby: ArtifactActor & { type: "agent" } = { type: "agent", id: "agent-kirby", name: "kirby", displayName: "Kirby", avatarUrl: null };
const ann: ArtifactActor = { type: "user", id: "user-ann", name: "ann", displayName: "Ann", avatarUrl: null };
const deleted: ArtifactActor = { type: "user", id: "user-gone", name: "", displayName: "", avatarUrl: null, gone: "deleted" };

const presence: Presence = {
  viewing: [{ actor: kirby, state: "reading", path: null, since: new Date().toISOString() }],
  readCurrentVersion: [
    { actor: ann, at: new Date(Date.now() - 60_000).toISOString() },
    { actor: deleted, at: new Date(Date.now() - 120_000).toISOString() },
  ],
  readOtherVersion: [],
};

let viewerData: ArtifactViewerData;

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("the fake Artifact didn't open");
  viewerData = result.data;
});

beforeEach(() => {
  setArtifactShareHost(coreArtifactShareHost);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  useProfileStore.getState().closeProfile();
});

afterEach(() => {
  cleanup();
  setArtifactShareHost(null);
  useProfileStore.getState().closeProfile();
});

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname}</output>;
}

function mount(path: string) {
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[path]}>
        <ArtifactCommentsProvider data={viewerData}>
          <ArtifactPresence presence={presence} />
        </ArtifactCommentsProvider>
        <Where />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function openList() {
  fireEvent.click(screen.getByTestId("artifact-presence"));
  return screen.findByTestId("artifact-presence-list");
}

function rowNamed(list: HTMLElement, name: string): HTMLElement {
  const row = within(list).getAllByTestId("artifact-presence-row").find((r) => within(r).getByTestId("artifact-presence-name").textContent === name);
  if (!row) throw new Error(`no row named ${name}`);
  return row;
}

test("an agent's row opens its profile panel, as a mention does, and closes the list", async () => {
  mount("/s/acme/channel/c1");
  const list = await openList();
  // Everyone who read it: the rows scroll in raft-ui's PopoverBody (a ScrollArea inside the available-height cap,
  // #triage:#644), with no scroller of the app's own inside it.
  const scroller = within(list).getByTestId("artifact-presence-scroll");
  assert.equal(scroller.dataset.slot, "popover-body", "the DS body is the scroller");
  assert.ok(scroller.querySelector("[data-slot=scroll-area]") === null, "no second scroller inside it");
  assert.equal(scroller.getAttribute("role"), "region");
  assert.equal(scroller.getAttribute("aria-label"), list.getAttribute("aria-label"), "a tab stop once it overflows, so it is named");
  const button = within(rowNamed(list, "Kirby")).getByRole("button");
  await act(async () => { fireEvent.click(button); });
  const profile = useProfileStore.getState();
  assert.equal(profile.profileType, "agent");
  assert.equal(profile.profileId, kirby.id);
  assert.equal(profile.defaultAgentTabIntent, "ordered-first", "the reader's first tab, as a message's avatar opens it");
  await waitFor(() => assert.ok(screen.queryByTestId("artifact-presence-list") === null, "the list closes"));
  assert.equal(screen.getByTestId("where").textContent, "/s/acme/channel/c1", "the panel opens beside: no navigation");
});

test("a person's row opens their profile panel; the viewer's own row opens their own", async () => {
  mount("/s/acme/artifacts/pt_fake-bundle-report");
  let list = await openList();
  await act(async () => { fireEvent.click(within(rowNamed(list, "Ann")).getByRole("button")); });
  assert.equal(useProfileStore.getState().profileType, "human");
  assert.equal(useProfileStore.getState().profileId, ann.id);

  useProfileStore.getState().closeProfile();
  list = await openList();
  // The viewer's row is "You" (artifacts.presence.you).
  const you = within(list).getAllByTestId("artifact-presence-row").find((r) => within(r).queryByText("You"));
  if (!you) throw new Error("no You row");
  await act(async () => { fireEvent.click(within(you).getByRole("button")); });
  assert.equal(useProfileStore.getState().profileType, "human");
  assert.equal(useProfileStore.getState().profileId, viewerData.viewer.id);
});

test("on the Artifact's own page (no panel there) a row goes to the profile's address", async () => {
  mount(`/artifacts/${ID}`);
  const list = await openList();
  await act(async () => { fireEvent.click(within(rowNamed(list, "Kirby")).getByRole("button")); });
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, `/s/acme/agent/${kirby.id}`));
  assert.equal(useProfileStore.getState().profileType, null);
});

test("a row with nobody behind it (a deleted account) is plain text; so is every row when the host opens no one", async () => {
  mount("/s/acme/channel/c1");
  let list = await openList();
  const rows = within(list).getAllByTestId("artifact-presence-row");
  assert.equal(rows.length, 4, "Kirby, You, Ann and the deleted account");
  assert.equal(within(list).getAllByTestId("artifact-presence-open").length, 3);
  const gone = rows.find((r) => within(r).getByTestId("artifact-presence-name").textContent === "");
  if (!gone) throw new Error("no deleted row");
  assert.ok(within(gone).queryByRole("button") === null, "no button for a deleted account");

  cleanup();
  setArtifactShareHost(null);
  mount("/s/acme/channel/c1");
  list = await openList();
  assert.equal(within(list).queryAllByTestId("artifact-presence-open").length, 0);
});

const COMMENT_BASE: ArtifactComment = {
  id: asArtifactCommentId("c-1"),
  parentId: null,
  version: 1,
  author: kirby,
  body: [
    { type: "text", text: "Ping " },
    { type: "mention", actor: ann },
    { type: "text", text: " and " },
    { type: "mention", actor: kirby },
  ],
  createdAt: "2026-12-13T10:00:00Z",
  editedAt: null,
  deletedAt: null,
  resolvedAt: "2026-12-13T11:00:00Z",
  resolvedBy: kirby,
  anchor: null,
  images: [],
};

test("comment author avatar/name, @mentions, review summary, and resolved-by open the profile card", async () => {
  const review: ArtifactWebReview = {
    id: "rev-1",
    author: kirby,
    body: [{ type: "text", text: "Looks good." }],
    createdAt: "2026-12-13T10:30:00Z",
    commentCount: 1,
  };
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactCommentsProvider data={viewerData}>
          <CommentItem
            comment={COMMENT_BASE}
            editing={false}
            onEdit={() => {}}
            onStopEditing={() => {}}
            onDelete={() => {}}
          />
          <ReviewSummary review={review} body={review.body} />
          <ResolvedBy root={COMMENT_BASE} />
        </ArtifactCommentsProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );

  // Clicking comment author avatar/name opens agent profile.
  const commentEl = screen.getByTestId("artifact-comment");
  await act(async () => { fireEvent.click(within(commentEl).getByTestId("artifact-actor-trigger")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  assert.equal(useProfileStore.getState().defaultAgentTabIntent, "ordered-first");

  // Clicking @mention in comment body opens that person/agent.
  useProfileStore.getState().closeProfile();
  const mentionBtn = within(commentEl).getByRole("button", { name: "@Ann" });
  await act(async () => { fireEvent.click(mentionBtn); });
  assert.equal(useProfileStore.getState().profileType, "human");
  assert.equal(useProfileStore.getState().profileId, ann.id);
  useProfileStore.getState().closeProfile();
  await act(async () => { fireEvent.click(within(commentEl).getByRole("button", { name: "@Kirby" })); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);

  // Clicking review summary author opens agent profile.
  useProfileStore.getState().closeProfile();
  const summaryEl = screen.getByTestId("artifact-comments-review-summary");
  await act(async () => { fireEvent.click(within(summaryEl).getByTestId("artifact-actor-trigger")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);

  // Clicking resolver name in ResolvedBy opens agent profile.
  useProfileStore.getState().closeProfile();
  const resolvedEl = screen.getByTestId("artifact-comment-resolved-by");
  await act(async () => { fireEvent.click(within(resolvedEl).getByTestId("artifact-actor-link")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);

  // Deleted author renders plain text, not a button.
  cleanup();
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactCommentsProvider data={viewerData}>
          <CommentItem
            comment={{ ...COMMENT_BASE, author: deleted }}
            editing={false}
            onEdit={() => {}}
            onStopEditing={() => {}}
            onDelete={() => {}}
          />
        </ArtifactCommentsProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  assert.ok(within(screen.getByTestId("artifact-comment")).queryByTestId("artifact-actor-trigger") === null, "deleted author is plain text");
});

test("version history publisher names open the profile card without switching versions (desktop menu & phone sheet)", async () => {
  const versionData: ArtifactViewerData = {
    ...viewerData,
    card: { ...viewerData.card, version: 2, latestVersion: 2, fromAnotherServer: false },
    versions: [
      { number: 2, createdAt: "2026-12-13T12:00:00Z", publisher: kirby, note: null, changedPaths: [] },
      { number: 1, createdAt: "2026-12-13T10:00:00Z", publisher: { ...ann, id: undefined }, note: null, changedPaths: [] },
    ],
  };
  const picked: Array<number | null> = [];
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactVersionTag data={versionData} phone={false} onPick={(v) => picked.push(v)} onOpenSheet={() => {}} />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  fireEvent.click(screen.getByTestId("artifact-version-badge"));
  const menu = await screen.findByTestId("artifact-version-list");
  const rows = within(menu).getAllByTestId("artifact-version-row");
  assert.equal(rows.length, 2);
  // Version 1 has omitted id (outsider): no clickable actor link.
  assert.ok(within(rows[1]!).queryByTestId("artifact-actor-link") === null, "outsider publisher is plain text");
  // Version 2 publisher is Kirby: clicking opens profile, closes menu, does NOT pick version.
  await act(async () => { fireEvent.click(within(rows[0]!).getByTestId("artifact-actor-link")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  assert.deepEqual(picked, []);
  await waitFor(() => assert.ok(screen.queryByTestId("artifact-version-list") === null, "version menu closed"));

  // Phone sheet: clicking publisher opens profile, closes sheet, does NOT pick version; clicking row picks version.
  cleanup();
  useProfileStore.getState().closeProfile();
  let sheetOpen = true;
  const { rerender } = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactVersionHistorySheet
          data={versionData}
          open={sheetOpen}
          onOpenChange={(next) => { sheetOpen = next; }}
          onPick={(v) => picked.push(v)}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const sheet = await screen.findByTestId("artifact-version-sheet");
  const sheetLinks = within(sheet).getAllByTestId("artifact-actor-link");
  assert.equal(sheetLinks.length, 1);
  await act(async () => { fireEvent.click(sheetLinks[0]!); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  assert.equal(sheetOpen, false);
  assert.deepEqual(picked, []);

  // Reopen sheet and click v1 row itself -> picks v1.
  sheetOpen = true;
  rerender(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactVersionHistorySheet
          data={versionData}
          open={sheetOpen}
          onOpenChange={(next) => { sheetOpen = next; }}
          onPick={(v) => picked.push(v)}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const sheetRows = within(await screen.findByTestId("artifact-version-sheet")).getAllByTestId("artifact-version-row");
  await act(async () => { fireEvent.click(sheetRows[1]!); });
  assert.deepEqual(picked, [1]);
});

test("settled status, Artifact card meta author, and followers fallback row open agent profiles", async () => {
  const card: ArtifactCard = {
    ...viewerData.card,
    author: kirby,
    settled: { by: kirby, at: "2026-12-13T12:00:00Z", version: 2 },
    reopened: null,
  };
  let closedDetails = 0;
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactStatusSection card={card} settle={null} onOpened={() => { closedDetails += 1; }} />
        <ArtifactMessageCard reference={{ status: "ok", card }} />
        <ArtifactMessageCard reference={{ status: "ok", card }} preview />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  // Settled by Kirby -> opens profile and calls onOpened.
  await act(async () => { fireEvent.click(within(screen.getByTestId("artifact-details-status-body")).getByTestId("artifact-actor-link")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  assert.equal(closedDetails, 1);

  // Live ArtifactMessageCard author is clickable; preview card author is plain text.
  useProfileStore.getState().closeProfile();
  const cards = screen.getAllByTestId("artifact-card");
  await act(async () => { fireEvent.click(within(cards[0]!).getByTestId("artifact-meta-author-link")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  assert.ok(within(cards[1]!).queryByRole("button", { name: "Kirby" }) === null, "preview card author is plain text");

  // Followers fallback row (when AgentFollowerRow is absent) also opens the agent profile.
  cleanup();
  useProfileStore.getState().closeProfile();
  setArtifactShareHost({ ...coreArtifactShareHost, AgentFollowerRow: undefined });
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ArtifactAgentFollowersControl
          initialOpen
          roster={{
            agents: [{ id: kirby.id, name: kirby.name, displayName: kirby.displayName, avatarUrl: null, status: "active", canRemove: false }],
            loading: false,
            loaded: true,
            error: null,
            reload: () => {},
            remove: async () => null,
            restore: async () => false,
          }}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const popover = await screen.findByTestId("artifact-followers-popover");
  await act(async () => { fireEvent.click(within(popover).getByTestId("artifact-follower-open")); });
  assert.equal(useProfileStore.getState().profileType, "agent");
  assert.equal(useProfileStore.getState().profileId, kirby.id);
  await waitFor(() => assert.ok(screen.queryByTestId("artifact-followers-popover") === null, "followers popover closed"));
});

test("in a mobile host shell with hostOpen=message,person, tapping an actor emits #host=open&to= without navigating", async () => {
  __embedTestInternals.reset();
  const restoreEmbed = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message,person"));
  const originalPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.history.replaceState(null, "", "/artifacts/pt_fake-bundle-report?embed=raft-settings-v1&shell=host&hostOpen=message,person");
  try {
    render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={["/artifacts/pt_fake-bundle-report"]}>
          <ArtifactCommentsProvider data={viewerData}>
            <ArtifactPresence presence={presence} />
            <CommentItem
              comment={COMMENT_BASE}
              editing={false}
              onEdit={() => {}}
              onStopEditing={() => {}}
              onDelete={() => {}}
            />
          </ArtifactCommentsProvider>
          <Where />
        </MemoryRouter>
      </TestIntlProvider>,
    );

    // Comment author (agent) asks host via #host=open&to=/s/acme/agent/agent-kirby without router navigation.
    await act(async () => { fireEvent.click(screen.getByTestId("artifact-actor-trigger")); });
    assert.equal(window.location.hash, "#host=open&to=%2Fs%2Facme%2Fagent%2Fagent-kirby");
    assert.equal(screen.getByTestId("where").textContent, "/artifacts/pt_fake-bundle-report", "page stays mounted; no pushState navigation");

    // @mention (human) asks host via #host=open&to=/s/acme/human/user-ann.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "@Ann" })); });
    assert.equal(window.location.hash, "#host=open&to=%2Fs%2Facme%2Fhuman%2Fuser-ann");
    assert.equal(screen.getByTestId("where").textContent, "/artifacts/pt_fake-bundle-report");

    // Presence row (agent) also emits #host=open&to= and closes the list.
    const list = await openList();
    await act(async () => { fireEvent.click(within(rowNamed(list, "Kirby")).getByRole("button")); });
    assert.equal(window.location.hash, "#host=open&to=%2Fs%2Facme%2Fagent%2Fagent-kirby");
    assert.equal(screen.getByTestId("where").textContent, "/artifacts/pt_fake-bundle-report");
    await waitFor(() => assert.ok(screen.queryByTestId("artifact-presence-list") === null, "the list closes"));
  } finally {
    window.history.replaceState(null, "", originalPath);
    restoreEmbed();
    __embedTestInternals.reset();
  }
});

test("in a mobile host shell with hostOpen=message only (1.39.1 / 1.40.0 App), actor names and avatars stay plain text", async () => {
  for (const search of ["?embed=raft-settings-v1&shell=host&hostOpen=message", "?embed=raft-settings-v1&shell=host"]) {
    __embedTestInternals.reset();
    const restoreEmbed = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode(search));
    const originalPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.replaceState(null, "", `/artifacts/pt_fake-bundle-report${search}`);
    try {
      render(
        <TestIntlProvider>
          <MemoryRouter initialEntries={["/artifacts/pt_fake-bundle-report"]}>
            <ArtifactCommentsProvider data={viewerData}>
              <ArtifactPresence presence={presence} />
              <CommentItem
                comment={COMMENT_BASE}
                editing={false}
                onEdit={() => {}}
                onStopEditing={() => {}}
                onDelete={() => {}}
              />
            </ArtifactCommentsProvider>
            <Where />
          </MemoryRouter>
        </TestIntlProvider>,
      );

      assert.ok(screen.queryByTestId("artifact-actor-trigger") === null, `comment author stays plain text for ${search}`);
      assert.ok(screen.queryByRole("button", { name: "@Ann" }) === null, `@mention stays plain text for ${search}`);
      const list = await openList();
      assert.ok(within(rowNamed(list, "Kirby")).queryByRole("button") === null, `presence agent row stays plain text for ${search}`);
      assert.ok(within(rowNamed(list, "Ann")).queryByRole("button") === null, `presence human row stays plain text for ${search}`);
      assert.equal(window.location.hash, "", "no #host=open hash emitted");
      assert.equal(screen.getByTestId("where").textContent, "/artifacts/pt_fake-bundle-report");
      cleanup();
    } finally {
      window.history.replaceState(null, "", originalPath);
      restoreEmbed();
      __embedTestInternals.reset();
    }
  }
});
