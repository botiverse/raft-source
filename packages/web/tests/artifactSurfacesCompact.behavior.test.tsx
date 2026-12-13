/**
 * The Artifact's places besides the message card follow the same rule (#proj-mobile:#440, raft-design
 * products/raft-chat/artifact-in-lists.md): each shows only what answers its question, the version only when what
 * is shown is behind ("v2 · latest v5"), where it lives only in a list that mixes places. Needs a DOM: run with
 * `pnpm run test:dom`.
 */
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ArtifactCard, ArtifactExcerptBlock } from "@botiverse/raft-shared";

import { ArtifactLinkPreview } from "../src/apps/artifacts/ArtifactLinkPreview";
import { ArtifactSearchHit } from "../src/apps/artifacts/ArtifactSearchHit";
import { PublicArtifactSendPreview } from "../src/apps/artifacts/PublicArtifactSendPreview";
import { ConversationArtifactRow } from "../src/components/message/ChannelFilesArtifactRow";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
});

const TITLE = "Compact message cards";
const BLOCKS: ArtifactExcerptBlock[] = [
  { type: "heading", level: 1, spans: [{ text: TITLE }] },
  { type: "paragraph", spans: [{ text: "A card helps decide whether to open it." }] },
];
const HERE = { kind: "conversation" as const, conversation: { id: "ch-live", name: "wg-live", type: "channel" as const } };

function card(extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: "pt_surfaces",
    kind: "markdown",
    title: TITLE,
    description: null,
    version: 5,
    latestVersion: 5,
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

function draw(node: ReactNode) {
  return render(<TestIntlProvider>{node}</TestIntlProvider>);
}

it("link hover card: no version for the latest, both numbers when the link is to an older one", () => {
  const latest = draw(<ArtifactLinkPreview card={card()} />);
  expect(latest.container.querySelector("[data-artifact-link-version]")).toBeNull();
  expect(latest.container.querySelector("[data-artifact-link-details]")?.textContent).not.toMatch(/v\d/);
  cleanup();
  const behind = draw(<ArtifactLinkPreview card={card({ pinned: true, version: 2, latestVersion: 5 })} />);
  expect(behind.container.querySelector("[data-artifact-link-version]")?.textContent).toBe("v2 · latest v5");
});

it("link hover card: no place (as the card under a message), and the text skips the leading title heading", () => {
  const shown = draw(<ArtifactLinkPreview card={card()} />);
  expect(shown.container.querySelector("[data-artifact-link-home]")).toBeNull();
  expect(shown.container.textContent).not.toContain("wg-live");
  expect(shown.container.querySelector("[data-artifact-link-description]")?.textContent).toBe("A card helps decide whether to open it.");
  expect(shown.container.textContent?.split(TITLE).length).toBe(2);
});

it("search hit: the marked title and where it lives, not who wrote it or when", () => {
  draw(<ArtifactSearchHit hit={{ card: card(), matches: [] }} highlight={(text) => text} selected={false} onOpen={() => {}} />);
  const line = screen.getByTestId("search-app-hit-line");
  expect(within(line).getByTestId("search-app-hit-place").textContent).toBe("wg-live");
  expect(screen.getByTestId("search-app-hit").textContent).not.toContain("Remy");
});

it("search hit: a deleted conversation's home says nothing rather than an icon alone", () => {
  const gone = card({ home: { kind: "conversation", conversation: { id: "ch-gone", name: "", type: "channel" } } } as Partial<ArtifactCard>);
  draw(<ArtifactSearchHit hit={{ card: gone, matches: [] }} highlight={(text) => text} selected={false} onOpen={() => {}} />);
  expect(screen.queryByTestId("search-app-hit-line")).toBeNull();
});

it("a channel's Files row: no version, the row opens the latest", () => {
  draw(<ConversationArtifactRow card={card({ latestVersion: 7, version: 7 })} conversationId="ch-live" compact={false} />);
  const row = screen.getByTestId("conversation-artifact-row");
  expect(screen.queryByTestId("conversation-artifact-version")).toBeNull();
  expect(row.textContent).not.toMatch(/v7/);
  expect(screen.getByTestId("conversation-artifact-time")).toBeTruthy();
});

it("public page's send preview: the type chip before the title, no version", () => {
  draw(<PublicArtifactSendPreview title={TITLE} kind="markdown" link="https://example.test/a" />);
  const preview = screen.getByTestId("public-artifact-send-preview");
  expect(within(preview).getByTestId("artifact-card-type").textContent).toBe("MD");
  expect(preview.textContent).not.toMatch(/v\d/);
});
