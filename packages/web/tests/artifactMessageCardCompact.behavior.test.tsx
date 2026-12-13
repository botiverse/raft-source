/**
 * A message's Artifact card is compact (#proj-mobile:#440, artin and sindresorhus, 2026-11-28): its title once, at
 * the top; a preview that doesn't repeat it; one meta line (author · time · comments, the version only when the card
 * points at an older one); no channel tag (xxchan); what is new to the reader in that meta line, not by the title
 * (artin: a mark by the title took its own line). Needs a DOM: run with `pnpm run test:dom`.
 */
import "./helpers/domSetup";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ArtifactCard, ArtifactExcerptBlock } from "@botiverse/raft-shared";

import ArtifactMessageCard from "../src/apps/artifacts/ArtifactMessageCard";
import { excerptWithoutTitle } from "../src/apps/artifacts/artifactExcerptTitle";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TITLE = "Compact message cards";
const span = (text: string) => [{ text }];
const BLOCKS: ArtifactExcerptBlock[] = [
  { type: "heading", level: 1, spans: span(TITLE) },
  { type: "paragraph", spans: span("A card helps decide whether to open it.") },
];
const HERE = { kind: "conversation" as const, conversation: { id: "ch-live", name: "wg-live", type: "channel" as const } };

function card(extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: "pt_compact",
    kind: "markdown",
    title: TITLE,
    description: null,
    version: 3,
    latestVersion: 3,
    pinned: false,
    commentCount: 4,
    updatedAt: "2026-11-28T06:00:00Z",
    author: { type: "agent", id: "a1", name: "remy", displayName: "Remy", avatarUrl: null },
    home: HERE,
    facts: { sizeBytes: 1, fileCount: 1, pages: 3 },
    preview: { kind: "excerpt", text: `${TITLE}\nA card helps decide whether to open it.`, blocks: BLOCKS },
    settled: null,
    ...extra,
  } as unknown as ArtifactCard;
}

function draw(shown: ArtifactCard, preview = false) {
  render(
    <TestIntlProvider>
      <ArtifactMessageCard reference={{ status: "ok", card: shown }} preview={preview} />
    </TestIntlProvider>,
  );
  return screen.getByTestId("artifact-card");
}

it("says the title once, at the top: the excerpt skips the document's level-1 heading", () => {
  const shown = draw(card());
  expect(shown.textContent?.split(TITLE).length).toBe(2);
  expect(shown.firstElementChild?.textContent).toContain(TITLE);
  expect(screen.getByTestId("artifact-card-excerpt").textContent).toBe("A card helps decide whether to open it.");
});

it("puts author, time and comments on the one meta line, and nothing beside the title", () => {
  draw(card());
  const meta = screen.getByTestId("artifact-card-meta");
  expect(meta.textContent).toContain("Remy");
  expect(within(meta).getByTestId("artifact-card-comments").textContent).toBe("4");
  expect(screen.queryByTestId("artifact-version-badge")).toBeNull();
  expect(screen.queryByTestId("artifact-card-facts")).toBeNull();
});

it("names the version only when the card points at an older one and a newer exists (xxchan)", () => {
  draw(card({ pinned: true, version: 2, latestVersion: 5 }));
  expect(within(screen.getByTestId("artifact-card-meta")).getByTestId("artifact-card-version").textContent).toBe("v2 · latest v5");
  cleanup();
  // The latest version, followed or pinned: nothing about the version.
  for (const latest of [card(), card({ pinned: true, version: 3, latestVersion: 3 })]) {
    draw(latest);
    expect(screen.queryByTestId("artifact-card-version")).toBeNull();
    expect(screen.getByTestId("artifact-card-meta").textContent).not.toMatch(/v\d/);
    cleanup();
  }
});

it("never names the channel it lives in, wherever it is shown (xxchan)", () => {
  const homes: ArtifactCard["home"][] = [
    HERE,
    { kind: "conversation", conversation: { id: "ch-growth", name: "growth", type: "channel" } },
    { kind: "server" },
    { kind: "public" },
  ];
  for (const home of homes) {
    for (const preview of [false, true]) {
      draw(card({ home }), preview);
      expect(screen.queryByTestId("artifact-scope-label")).toBeNull();
      expect(screen.getByTestId("artifact-card-meta").textContent).not.toContain("wg-live");
      expect(screen.getByTestId("artifact-card-meta").textContent).not.toContain("growth");
      cleanup();
    }
  }
});

it("shows the description as the preview when there is no picture or excerpt", () => {
  draw(card({ preview: { kind: "none" }, description: "Weekly signups by region." }));
  expect(screen.getByTestId("artifact-card-description").textContent).toBe("Weekly signups by region.");
  expect(screen.queryByTestId("artifact-card-excerpt")).toBeNull();
});

it("leaves out a leading level-1 heading whatever it says, and a plain first line only when it repeats the title", () => {
  expect(excerptWithoutTitle(`Week 48\nNotes`, [{ type: "heading", level: 1, spans: span("Week 48") }, { type: "paragraph", spans: span("Notes") }], "Weekly notes"))
    .toEqual({ text: "Notes", blocks: [{ type: "paragraph", spans: span("Notes") }] });
  const level2: ArtifactExcerptBlock[] = [{ type: "heading", level: 2, spans: span("Overview") }];
  expect(excerptWithoutTitle("Overview", level2, "Plan")).toEqual({ text: "Overview", blocks: level2 });
  expect(excerptWithoutTitle(`  compact   MESSAGE cards\nBody`, undefined, TITLE)).toEqual({ text: "Body", blocks: undefined });
  expect(excerptWithoutTitle(`Something else\nBody`, undefined, TITLE)).toEqual({ text: `Something else\nBody`, blocks: undefined });
  expect(excerptWithoutTitle(TITLE, [{ type: "heading", level: 1, spans: span(TITLE) }], TITLE)).toBeNull();
  expect(excerptWithoutTitle(TITLE, undefined, TITLE)).toBeNull();
});

it("names the type before the title, in its row, as the 40px tile did (artin, 2026-11-28)", () => {
  const shown = draw(card());
  const row = shown.firstElementChild as HTMLElement;
  expect(within(row).getByTestId("artifact-card-type").textContent).toBe("MD");
  expect(within(row).getByTestId("artifact-card-title").textContent).toBe(TITLE);
  cleanup();
  draw(card({ kind: "html", preview: { kind: "none" } }));
  expect(screen.getByTestId("artifact-card-type").textContent).toBe("HTML");
  cleanup();
  draw(card({ kind: "other", preview: { kind: "none" } }));
  expect(screen.queryByTestId("artifact-card-type")).toBeNull();
});

/** The title row: the card's first child (type chip, title, Settled, ↗). */
const titleRow = (shown: HTMLElement) => shown.firstElementChild as HTMLElement;

it("says new comments in the meta line, as the home page does: the count becomes \"💬 4 · 2 new\" and still opens them (artin)", () => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const shown = draw(card({ unseen: { newerVersion: false, newComments: 2 } } as Partial<ArtifactCard>));
  const meta = screen.getByTestId("artifact-card-meta");
  const count = within(meta).getByTestId("artifact-card-comments");
  expect(count.tagName).toBe("BUTTON");
  expect(count.textContent).toBe("4 · 2 new");
  expect(count.getAttribute("aria-label")).toBe("4 comments, 2 new");
  expect(within(count).getByTestId("artifacts-comment-count").dataset.newComments).toBe("2");
  expect(within(meta).queryByTestId("artifact-card-new-version")).toBeNull();
  expect(within(titleRow(shown)).queryByText(/new/)).toBeNull();
  expect(screen.queryByTestId("artifact-card-new")).toBeNull();
  fireEvent.click(count);
  expect(opened).toHaveBeenCalledTimes(1);
});

it("says a newer version as \"Updated\" right after the time in the meta line, nothing by the title", () => {
  const shown = draw(card({ unseen: { newerVersion: true, newComments: 0 } } as Partial<ArtifactCard>));
  const meta = screen.getByTestId("artifact-card-meta");
  const updated = within(meta).getByTestId("artifact-card-new-version");
  expect(updated.textContent).toBe("Updated");
  const time = within(meta).getByTestId("artifact-meta-time");
  expect(time.nextElementSibling?.contains(updated)).toBe(true);
  expect(within(meta).getByTestId("artifact-card-comments").textContent).toBe("4");
  expect(within(titleRow(shown)).queryByText("Updated")).toBeNull();
});

it("shows both on the one meta line, and none on a preview or without what is unseen", () => {
  const both = { unseen: { newerVersion: true, newComments: 2 } } as Partial<ArtifactCard>;
  draw(card(both));
  const meta = screen.getByTestId("artifact-card-meta");
  expect(within(meta).getByTestId("artifact-card-new-version").textContent).toBe("Updated");
  expect(within(meta).getByTestId("artifact-card-comments").textContent).toBe("4 · 2 new");
  cleanup();
  for (const [shown, preview] of [[card(both), true], [card(), false]] as const) {
    draw(shown, preview);
    expect(screen.queryByTestId("artifact-card-new-version")).toBeNull();
    expect(screen.getByTestId("artifact-card-comments").textContent).toBe("4");
    expect(screen.getByTestId("artifact-card-meta").textContent).not.toContain("new");
    cleanup();
  }
});
