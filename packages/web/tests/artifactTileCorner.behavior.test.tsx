/**
 * A home tile's top-right group (Public, Settled, Unfollowed, open in new window) on each kind of cover
 * (#proj-workspace:#424): laid over a picture, as before; on a Markdown excerpt it floats at the start of the
 * words, so they wrap around it instead of running under it. Only the hover button, alone, stays laid over the
 * excerpt (room made for it on hover would move the words).
 */
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "@botiverse/raft-ui";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { allItems } from "../src/apps/artifacts/artifactDashboardItems";
import { ArtifactFileReaderContext } from "../src/apps/artifacts/artifactSource";
import type { ArtifactFileReader } from "../src/apps/artifacts/artifactSource";
import { ArtifactTile } from "../src/apps/artifacts/ArtifactTile";

const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
const SETTLED = { by: REMY, at: "2026-11-18T14:59:00.000Z", version: 2 };
const LONG_FIRST_LINE = "A first line long enough to run the whole width of the tile, under where the Public badge sits";

let urlSeq = 0;
URL.createObjectURL = () => `blob:tile-corner-${++urlSeq}`;
URL.revokeObjectURL = () => {};

const reader = {
  readBytes: async () => new Blob(["png"], { type: "image/png" }),
  readText: async () => "",
} as unknown as ArtifactFileReader;

function card(id: string, preview: ArtifactCard["preview"], extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: asArtifactId(id), url: `https://app.raft.build/artifacts/${id}`, title: id, description: null, kind: "markdown",
    facts: { sizeBytes: 1, fileCount: 1 }, preview, version: 2, pinned: false, latestVersion: 2,
    author: REMY, createdAt: "2026-10-01T10:00:00.000Z", updatedAt: "2026-10-01T10:00:00.000Z", commentCount: 0,
    home: { kind: "public" }, settled: null, reopened: null, ...extra,
  };
}

const excerpt = { kind: "excerpt", text: LONG_FIRST_LINE } as const;

async function renderTile(tileCard: ArtifactCard) {
  const item = allItems([{ card: tileCard, openedAt: null, news: { mentions: 0, versions: 0, comments: 0 } }], false)[0]!;
  const wrap = (node: ReactNode) => (
    <TestIntlProvider>
      <TooltipProvider>
        <ArtifactFileReaderContext value={reader}>{node}</ArtifactFileReaderContext>
      </TooltipProvider>
    </TestIntlProvider>
  );
  render(wrap(<ArtifactTile item={item} readerId={null} onOpen={() => {}} />));
  await act(async () => {});
  return screen.getByTestId("artifacts-dashboard-row");
}

/** Raft Desktop with Artifact windows: the tile's hover button exists. */
function withMiniWindows<T>(run: () => Promise<T>): Promise<T> {
  const host = globalThis as { raftDesktop?: unknown };
  host.raftDesktop = { facts: { objectWindows: true } };
  return run().finally(() => { delete host.raftDesktop; });
}

describe("Artifact tile corner (#proj-workspace:#424)", () => {
  afterEach(cleanup);

  it("floats the badges at the start of a Markdown excerpt's words, not over them", async () => {
    const tile = await renderTile(card("md-public", excerpt, { settled: SETTLED }));
    const cover = within(tile).getByTestId("artifacts-tile-excerpt");
    const corner = within(cover).getByTestId("artifacts-tile-excerpt-corner");
    assert.ok(corner.className.split(" ").includes("float-right"));
    // A click on a badge goes through to the title's link (its `::after` covers the tile), as over a screenshot.
    assert.ok(corner.className.split(" ").includes("pointer-events-none"), "the floated group lets clicks through");
    // Public is said by the meta line's place, not a corner pill (#proj-mobile:#440).
    assert.ok(within(tile).queryByTestId("artifacts-public-badge") === null);
    assert.ok(within(corner).getByTestId("artifact-settled-tag"));
    // In the words' flow: the float comes first, then the words, in one block.
    const words = corner.nextElementSibling;
    assert.equal(words?.textContent, LONG_FIRST_LINE);
    assert.equal(words?.getAttribute("aria-hidden"), "true");
    // A word that doesn't fit beside the float goes down whole: break-words would cut it at the float.
    assert.ok(words?.classList.contains("wrap-normal") && words.classList.contains("[&_code]:wrap-normal") && !words.classList.contains("break-words"), "words beside the corner wrap whole");
    assert.ok(within(tile).queryByTestId("artifacts-tile-corner") === null, "nothing laid over the cover");
    assert.ok(corner.closest("[aria-hidden]") === null, "the badges are not hidden from assistive technology");
  });

  it("keeps the badges laid over a picture's top-right corner", async () => {
    const tile = await renderTile(card("pic-public", { kind: "image", path: "cover.png" }, { kind: "html", settled: SETTLED }));
    assert.ok(within(tile).getByTestId("artifacts-tile-cover"));
    const corner = within(tile).getByTestId("artifacts-tile-corner");
    assert.ok(corner.className.split(" ").includes("absolute"));
    assert.ok(corner.className.split(" ").includes("pointer-events-none"), "the laid-over group lets clicks through");
    assert.ok(within(corner).getByTestId("artifact-settled-tag"));
    assert.ok(within(tile).queryByTestId("artifacts-tile-excerpt-corner") === null, "nothing floated in the words");
  });

  it("keeps the hover button's place in the floated group, so the words don't move on hover", () => withMiniWindows(async () => {
    const tile = await renderTile(card("md-public-win", excerpt, { settled: SETTLED }));
    const corner = within(tile).getByTestId("artifacts-tile-excerpt-corner");
    assert.ok(within(corner).getByTestId("artifacts-open-in-new-window"));
    assert.ok(within(tile).queryByTestId("artifacts-tile-corner") === null, "nothing laid over the cover");
  }));

  it("lays the hover button alone over an excerpt without badges", () => withMiniWindows(async () => {
    const tile = await renderTile(card("md-server-win", excerpt, { home: { kind: "server" } }));
    const corner = within(tile).getByTestId("artifacts-tile-corner");
    assert.ok(corner.className.split(" ").includes("absolute"));
    assert.ok(within(corner).getByTestId("artifacts-open-in-new-window"));
    assert.ok(within(tile).queryByTestId("artifacts-tile-excerpt-corner") === null, "nothing floated in the words");
  }));
});
