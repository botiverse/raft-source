import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import {
  WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY,
  asArtifactCommentDraftId,
  asArtifactId,
  asChannelId,
  asObjectFileId,
} from "@botiverse/raft-shared";
import type {
  ArtifactCommentDraft,
  ArtifactId,
  ArtifactReviewDraftSummary,
  ArtifactViewerData,
} from "@botiverse/raft-shared";
import { TestIntlProvider } from "./helpers/intl";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { forgetDrafts } from "../src/store/draftStorage";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { followSignedInUser } from "../src/store/signedInUser";
import { resetDraftPlacesForTests } from "../src/utils/draftPlaces";
import { registerLegacyOpener } from "../src/workspace/openObject";
import type { ArtifactObjectRef, OpenOptions } from "../src/workspace/openObject";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import {
  discardArtifactLocalDraft,
  resetArtifactLocalDraftsForTests,
  scheduleArtifactLocalDraft,
} from "../src/apps/artifacts/artifactLocalDrafts";
import {
  resetArtifactDraftsStore,
  syncArtifactReviewDraftsForItem,
} from "../src/apps/artifacts/artifactDraftsStore";
import { DraftsNavCount } from "../src/features/sidebar/rows/DraftsNavCount";
import DraftsPanel from "../src/components/drafts/DraftsPanel";

/**
 * Composer drafts are one person's. Someone who signs in after another
 * on the same browser must not find the previous person's unsent text in a
 * shared channel or their DM pre-filled in the composer.
 *
 * Keys are spelled out (not imported) so this test runs against the code from
 * before the fix too, and fails there.
 */

const CHANNEL = "channel-shared";
const SECRET = "unsent text from A";
const DRAFTS_INITIAL_ENTRIES = ["/s/acme/drafts"];

function tokenFor(subject: string): string {
  return `e30.${Buffer.from(JSON.stringify({ sub: subject, type: "access" })).toString("base64url")}.signature`;
}

/** Signs a person in the way the app sees it: tokens in storage, then the auth store's user. */
function signIn(userId: string) {
  localStorage.setItem("slock_access_token", tokenFor(userId));
  localStorage.setItem("slock_refresh_token", `refresh-${userId}`);
  useAuthStore.setState({
    user: { id: userId, email: `${userId}@example.com` } as never,
    accessToken: tokenFor(userId),
    refreshToken: `refresh-${userId}`,
  } as never);
}

/** Stand-in for the page going away: the persistence layer's lifecycle flush. */
function flushDraftsToStorage() {
  window.dispatchEvent(new window.Event("pagehide"));
}

function storedDraftTexts(): string[] {
  const texts: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key?.startsWith("slock_drafts")) texts.push(localStorage.getItem(key) ?? "");
  }
  return texts;
}

let stopFollowing: () => void = () => {};

beforeEach(() => {
  flushDraftsToStorage();
  localStorage.clear();
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null } as never);
  useMessageStore.setState({ currentUserId: null, drafts: {} });
  stopFollowing = followSignedInUser();
});

afterEach(() => {
  stopFollowing();
  flushDraftsToStorage();
  localStorage.clear();
});

test("after A logs out and B logs in, B's composer has nothing of A's draft; A's draft is gone for good", () => {
  signIn("user-a");
  useMessageStore.getState().setDraft(CHANNEL, SECRET);
  flushDraftsToStorage();
  assert.equal(localStorage.getItem("slock_drafts:user-a"), JSON.stringify({ [CHANNEL]: SECRET }));

  useAuthStore.getState().logout();

  assert.deepEqual(useMessageStore.getState().drafts, {}, "logout drops the drafts from memory");
  assert.equal(localStorage.getItem("slock_drafts:user-a"), null, "logout removes A's stored drafts");
  flushDraftsToStorage();
  assert.deepEqual(storedDraftTexts(), [], "nothing written back after logout");

  signIn("user-b");
  assert.equal(useMessageStore.getState().drafts[CHANNEL], undefined, "B's composer for the channel is empty");
  assert.deepEqual(useMessageStore.getState().drafts, {});

  useAuthStore.getState().logout();
  signIn("user-a");
  assert.equal(useMessageStore.getState().drafts[CHANNEL], undefined, "logging out discarded A's draft, as designed");
});

test("switching from A to B without a logout keeps A's draft out of B's view and in A's own entry", () => {
  signIn("user-a");
  useMessageStore.getState().setDraft(CHANNEL, SECRET);
  flushDraftsToStorage();
  // An edit still pending when B's tokens land is not written: storage now
  // holds B's session, and A's entry is only written under A's.
  useMessageStore.getState().setDraft(CHANNEL, `${SECRET}, unsaved`);

  signIn("user-b");
  assert.equal(useMessageStore.getState().drafts[CHANNEL], undefined, "B does not see A's draft");
  useMessageStore.getState().setDraft("channel-b", "B's own");
  flushDraftsToStorage();
  assert.equal(localStorage.getItem("slock_drafts:user-b"), JSON.stringify({ "channel-b": "B's own" }));
  assert.equal(localStorage.getItem("slock_drafts:user-a"), JSON.stringify({ [CHANNEL]: SECRET }));

  signIn("user-a");
  assert.deepEqual(useMessageStore.getState().drafts, { [CHANNEL]: SECRET }, "A gets their own draft back");
});

test("the old shared entry is deleted unread, not handed to whoever signs in", () => {
  localStorage.setItem("slock_drafts", JSON.stringify({ [CHANNEL]: SECRET }));
  signIn("user-b");
  assert.equal(useMessageStore.getState().drafts[CHANNEL], undefined);
  assert.equal(localStorage.getItem("slock_drafts"), null);
});

test("with no one signed in, drafts are not written", () => {
  useMessageStore.getState().setDraft(CHANNEL, "typed while signed out");
  flushDraftsToStorage();
  assert.deepEqual(storedDraftTexts(), []);
});

test("a tab whose session another tab ended does not write the drafts back", () => {
  signIn("user-a");
  useMessageStore.getState().setDraft(CHANNEL, SECRET);
  // Another tab logs out: the tokens and A's entry leave shared storage; this
  // tab's memory still holds the session until it notices.
  localStorage.removeItem("slock_access_token");
  localStorage.removeItem("slock_refresh_token");
  localStorage.removeItem("slock_drafts:user-a");
  flushDraftsToStorage();
  assert.equal(localStorage.getItem("slock_drafts:user-a"), null);

  // Or another tab signed in as B over it.
  localStorage.setItem("slock_access_token", tokenFor("user-b"));
  useMessageStore.getState().setDraft(CHANNEL, `${SECRET} more`);
  flushDraftsToStorage();
  assert.deepEqual(storedDraftTexts(), []);
});

describe("#508 Artifact drafts in Drafts count and DraftsPanel", () => {
  const USER_ID = "user_remy_508";
  const SERVER_ID = "srv_508";
  const SERVER_SLUG = "acme";
  const ARTIFACT_A = asArtifactId("pt_draft_a");
  const ARTIFACT_B = asArtifactId("pt_draft_b");
  const ARTIFACT_LOCAL = asArtifactId("pt_draft_local");
  const ARTIFACT_GONE = asArtifactId("pt_draft_gone");
  const CHANNEL_ID = "ch_508";

  function setArtifactsFlag(enabled: boolean): void {
    setServerFeatureFlagForTests(SERVER_ID, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, enabled);
  }

  function makeViewerData(id: ArtifactId, title: string): ArtifactViewerData {
    const actor = { type: "user" as const, id: USER_ID, name: "remy", displayName: "Remy", avatarUrl: null };
    return {
      card: {
        id,
        title,
        description: null,
        kind: "markdown",
        version: 1,
        latestVersion: 1,
        commentCount: 0,
        home: { kind: "conversation", conversationId: asChannelId(CHANNEL_ID), conversationLabel: "#proj-workspace" },
        author: actor,
        following: true,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      files: [{ path: "README.md", entry: true, kind: "markdown", contentType: "text/markdown", sizeBytes: 42 }],
      versions: [{ version: 1, label: null, note: null, publisher: actor, createdAt: "2026-12-07T00:00:00.000Z", sizeBytes: 42, fileCount: 1, changedPaths: ["README.md"] }],
      capabilities: { comment: true, publish: true, settle: true, rename: true, moveHome: false, narrowHome: false, unpublish: false, delete: false, takedown: false },
    };
  }

  function renderDraftsUi() {
    return render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={DRAFTS_INITIAL_ENTRIES}>
          <DraftsNavCount />
          <DraftsPanel />
        </MemoryRouter>
      </TestIntlProvider>,
    );
  }

  beforeEach(() => {
    localStorage.setItem("slock_access_token", tokenFor(USER_ID));
    resetArtifactLocalDraftsForTests();
    resetArtifactDraftsStore();
    resetDraftPlacesForTests();
    resetFakeArtifactSourceForTests();
    resetServerFeatureFlagsForTests();
    useAuthStore.setState({
      user: { id: USER_ID, name: "remy", displayName: "Remy" } as never,
      accessToken: tokenFor(USER_ID),
      refreshToken: "ref",
    } as never);
    useServerStore.setState({
      current: { id: SERVER_ID, slug: SERVER_SLUG, name: "Acme" } as never,
    } as never);
    useChannelStore.setState({
      channels: [{ id: CHANNEL_ID, name: "proj-workspace", type: "channel" } as never],
      dmChannels: [],
      loading: false,
    } as never);
    useMessageStore.setState({
      currentUserId: USER_ID,
      drafts: {},
      draftUpdatedAt: {},
    } as never);
    setArtifactsFlag(true);
  });

  afterEach(() => {
    cleanup();
    setArtifactSourceForTests(null);
    resetArtifactLocalDraftsForTests();
    resetArtifactDraftsStore();
    resetDraftPlacesForTests();
    resetServerFeatureFlagsForTests();
    document.body.innerHTML = "";
  });

  test("lists server review drafts (mentions, image-only, multi-draft prefix) beside conversation drafts and counts 1 per Artifact", async () => {
    const summaries: ArtifactReviewDraftSummary[] = [
      {
        artifactId: ARTIFACT_A,
        title: "Q4 Rollout Plan",
        draftCount: 3,
        latestBody: [
          { type: "text", text: "Check section 2 with " },
          { type: "mention", actor: { type: "user", id: "u_artin", name: "artin", displayName: "Artin", avatarUrl: null } },
        ],
        latestHasImages: false,
        updatedAt: "2026-12-07T05:00:00.000Z",
      },
      {
        artifactId: ARTIFACT_B,
        title: "Design Spec",
        draftCount: 1,
        latestBody: [],
        latestHasImages: true,
        updatedAt: "2026-12-07T04:00:00.000Z",
      },
    ];
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({ drafts: summaries, hasMore: false }),
    });
    useMessageStore.setState({
      drafts: { [CHANNEL_ID]: "Follow up on staging" },
      draftUpdatedAt: { [CHANNEL_ID]: Date.parse("2026-12-07T04:30:00.000Z") },
    } as never);

    renderDraftsUi();

    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "3");
    });

    const rows = document.querySelectorAll("[data-draft-row]");
    assert.equal(rows.length, 3, "2 Artifacts + 1 channel draft");
    assert.equal(rows[0]?.getAttribute("data-testid"), `draft-row-artifact:${ARTIFACT_A}`);
    assert.equal(rows[1]?.getAttribute("data-testid"), `draft-row-${CHANNEL_ID}`);
    assert.equal(rows[2]?.getAttribute("data-testid"), `draft-row-artifact:${ARTIFACT_B}`);

    assert.equal(screen.getByTestId(`draft-row-title-artifact:${ARTIFACT_A}`).textContent, "Q4 Rollout Plan");
    const bodyA = screen.getByTestId(`draft-row-body-artifact:${ARTIFACT_A}`).textContent ?? "";
    assert.ok(bodyA.includes("3 drafts"), `expected multi-draft prefix, got: ${bodyA}`);
    assert.ok(bodyA.includes("Check section 2 with @Artin"), `expected resolved mention preview, got: ${bodyA}`);

    const bodyB = screen.getByTestId(`draft-row-body-artifact:${ARTIFACT_B}`).textContent ?? "";
    assert.ok(!bodyB.includes("1 draft"), `single review draft should not repeat count prefix: ${bodyB}`);
    assert.ok(bodyB.includes("Image"), `image-only draft should show Image fallback: ${bodyB}`);
  });

  test("groups server review draft and device-local typing on the same Artifact into 1 row counting both in the prefix", async () => {
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({
        drafts: [
          {
            artifactId: ARTIFACT_A,
            title: "Q4 Rollout Plan",
            draftCount: 2,
            latestBody: [{ type: "text", text: "Older server draft" }],
            latestHasImages: false,
            updatedAt: "2026-12-07T01:00:00.000Z",
          },
        ],
        hasMore: false,
      }),
    });

    scheduleArtifactLocalDraft(
      { userId: USER_ID, server: SERVER_ID, artifact: ARTIFACT_A },
      { kind: "new", target: { scope: "artifact" } },
      { text: "Newer local typing on the same doc", picked: [] },
    );

    renderDraftsUi();

    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "1");
    });

    const rows = document.querySelectorAll("[data-draft-row]");
    assert.equal(rows.length, 1, "same Artifact merges server + local into 1 row");
    const body = screen.getByTestId(`draft-row-body-artifact:${ARTIFACT_A}`).textContent ?? "";
    assert.ok(body.includes("3 drafts"), `counts 2 server + 1 local drafts in prefix: ${body}`);
    assert.ok(body.includes("Newer local typing on the same doc"), `uses newer local preview: ${body}`);
  });

  test("resolves device-local-only Artifact titles via details(), updates live on discard, and hides unavailable Artifacts", async () => {
    const detailsCalls: ArtifactId[] = [];
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({ drafts: [], hasMore: false }),
      details: async ({ id }) => {
        detailsCalls.push(id);
        if (id === ARTIFACT_LOCAL) return { status: "ok", data: makeViewerData(ARTIFACT_LOCAL, "Local Typing Doc") };
        return { status: "unavailable" };
      },
    });

    scheduleArtifactLocalDraft(
      { userId: USER_ID, server: SERVER_ID, artifact: ARTIFACT_LOCAL },
      { kind: "new", target: { scope: "artifact" } },
      { text: "Unsent comment on device", picked: [] },
    );
    scheduleArtifactLocalDraft(
      { userId: USER_ID, server: SERVER_ID, artifact: ARTIFACT_GONE },
      { kind: "new", target: { scope: "artifact" } },
      { text: "Draft on deleted Artifact", picked: [] },
    );

    renderDraftsUi();

    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "1");
    });

    assert.equal(screen.getByTestId(`draft-row-title-artifact:${ARTIFACT_LOCAL}`).textContent, "Local Typing Doc");
    assert.ok(screen.queryByTestId(`draft-row-artifact:${ARTIFACT_GONE}`) === null, "unavailable Artifact is hidden");
    assert.ok(detailsCalls.includes(ARTIFACT_LOCAL));
    assert.ok(detailsCalls.includes(ARTIFACT_GONE));

    act(() => {
      discardArtifactLocalDraft(
        { userId: USER_ID, server: SERVER_ID, artifact: ARTIFACT_LOCAL },
        { kind: "new", target: { scope: "artifact" } },
      );
    });

    await waitFor(() => {
      assert.ok(screen.queryByTestId("sidebar-drafts-count") === null);
    });
    assert.ok(screen.queryByTestId(`draft-row-artifact:${ARTIFACT_LOCAL}`) === null);
  });

  test("syncArtifactReviewDraftsForItem updates count and rows live without a refetch", async () => {
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({ drafts: [], hasMore: false }),
    });

    renderDraftsUi();
    await waitFor(() => {
      assert.ok(screen.queryByTestId("sidebar-drafts-count") === null);
    });

    const draft: ArtifactCommentDraft = {
      id: asArtifactCommentDraftId("11111111-1111-4111-8111-111111111111"),
      version: 1,
      target: { scope: "artifact" },
      body: [{ type: "text", text: "Live added review draft" }],
      images: [{ fileId: asObjectFileId("f_1"), contentType: "image/png", sizeBytes: 10, width: 10, height: 10 }],
      replyTo: null,
      createdAt: "2026-12-07T05:10:00.000Z",
      updatedAt: "2026-12-07T05:10:00.000Z",
      expiresAt: "2027-01-06T05:10:00.000Z",
    };

    act(() => {
      syncArtifactReviewDraftsForItem(USER_ID, ARTIFACT_A, "Live Doc", [draft]);
    });

    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "1");
    });
    assert.equal(screen.getByTestId(`draft-row-title-artifact:${ARTIFACT_A}`).textContent, "Live Doc");
    assert.ok((screen.getByTestId(`draft-row-body-artifact:${ARTIFACT_A}`).textContent ?? "").includes("Live added review draft"));

    act(() => {
      syncArtifactReviewDraftsForItem(USER_ID, ARTIFACT_A, "Live Doc", []);
    });

    await waitFor(() => {
      assert.ok(screen.queryByTestId("sidebar-drafts-count") === null);
    });
  });

  test("renders <count>+ in sidebar and Drafts subtitle when hasMore is true", async () => {
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({
        drafts: Array.from({ length: 50 }, (_, idx) => ({
          artifactId: asArtifactId(`pt_cap_${idx}`),
          title: `Doc ${idx}`,
          draftCount: 1,
          latestBody: [{ type: "text", text: `Draft ${idx}` }],
          latestHasImages: false,
          updatedAt: new Date(Date.parse("2026-12-07T00:00:00.000Z") + idx * 1000).toISOString(),
        })),
        hasMore: true,
      }),
    });

    renderDraftsUi();

    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "50+");
    });
    assert.ok(screen.getByText("50+ drafts"));
  });

  test("clicking an Artifact draft row invokes openObject with openComments: true", async () => {
    const opened: Array<{ ref: ArtifactObjectRef; opts: OpenOptions }> = [];
    const unregister = registerLegacyOpener("artifact", (ref, opts) => {
      opened.push({ ref, opts });
      return true;
    });
    try {
      setArtifactSourceForTests({
        ...fakeArtifactSource,
        reviewDraftSummaries: async () => ({
          drafts: [
            {
              artifactId: ARTIFACT_A,
              title: "Q4 Rollout Plan",
              draftCount: 1,
              latestBody: [{ type: "text", text: "Open me" }],
              latestHasImages: false,
              updatedAt: "2026-12-07T05:00:00.000Z",
            },
          ],
          hasMore: false,
        }),
      });

      renderDraftsUi();
      const trigger = await screen.findByTestId(`draft-row-open-artifact:${ARTIFACT_A}`);
      fireEvent.click(trigger);

      assert.equal(opened.length, 1);
      assert.deepEqual(opened[0]?.ref, { kind: "artifact", artifactId: ARTIFACT_A, openComments: true });
      assert.equal(opened[0]?.opts.from, "list");
      assert.equal(opened[0]?.opts.list, "artifacts");
      assert.ok(opened[0]?.opts.triggerEl === trigger);
    } finally {
      unregister();
    }
  });

  test("flag off hides Artifact drafts and makes no server review-drafts request", async () => {
    setArtifactsFlag(false);
    const spy = vi.fn(async () => ({
      drafts: [
        {
          artifactId: ARTIFACT_A,
          title: "Should Not Load",
          draftCount: 1,
          latestBody: [{ type: "text", text: "Hidden" }],
          latestHasImages: false,
          updatedAt: "2026-12-07T05:00:00.000Z",
        },
      ],
      hasMore: false,
    }));
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: spy,
    });
    scheduleArtifactLocalDraft(
      { userId: USER_ID, server: SERVER_ID, artifact: ARTIFACT_LOCAL },
      { kind: "new", target: { scope: "artifact" } },
      { text: "Local draft while flag off", picked: [] },
    );

    renderDraftsUi();

    await waitFor(() => {
      assert.ok(screen.getByText("No drafts"));
    });
    assert.equal(spy.mock.calls.length, 0, "must not call reviewDraftSummaries when flag is off");
    assert.ok(screen.queryByTestId("sidebar-drafts-count") === null);
  });

  test("forgetDrafts (sign-out) clears cached Artifact draft summaries", async () => {
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      reviewDraftSummaries: async () => ({
        drafts: [
          {
            artifactId: ARTIFACT_A,
            title: "Signed-in Doc",
            draftCount: 1,
            latestBody: [{ type: "text", text: "Private draft" }],
            latestHasImages: false,
            updatedAt: "2026-12-07T05:00:00.000Z",
          },
        ],
        hasMore: false,
      }),
    });

    renderDraftsUi();
    await waitFor(() => {
      assert.equal(screen.getByTestId("sidebar-drafts-count").textContent, "1");
    });

    act(() => {
      forgetDrafts(USER_ID);
      useAuthStore.setState({ user: null, accessToken: null, refreshToken: null } as never);
    });

    await waitFor(() => {
      assert.ok(screen.queryByTestId("sidebar-drafts-count") === null);
    });
    assert.ok(screen.queryByTestId(`draft-row-artifact:${ARTIFACT_A}`) === null);
  });
});
