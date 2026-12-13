import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactDashboardAllNews, ArtifactSearchHit as ArtifactSearchHitData } from "@botiverse/raft-shared";
import { messageCard } from "@botiverse/raft-ui";

import { ArtifactSavedLine } from "../src/apps/artifacts/ArtifactAttachment";
import { ArtifactBacklinksList } from "../src/apps/artifacts/ArtifactBacklinksList";
import { ArtifactListRow } from "../src/apps/artifacts/ArtifactDashboardRows";
import { allItems } from "../src/apps/artifacts/artifactDashboardItems";
import { LIST_GRID_CLASS } from "../src/apps/artifacts/artifactDashboardParts";
import { ArtifactLinkPreview } from "../src/apps/artifacts/ArtifactLinkPreview";
import { ArtifactRecentRowsList } from "../src/apps/artifacts/ArtifactRecentTitle";
import { ArtifactSearchHit } from "../src/apps/artifacts/ArtifactSearchHit";
import { PublicArtifactSendPreview } from "../src/apps/artifacts/PublicArtifactSendPreview";
import { ConversationArtifactRow } from "../src/components/message/ChannelFilesArtifactRow";

// #proj-mobile:#440: every place besides the message card that shows an Artifact as a card or a row, with the same
// Artifacts in each, so one design rule (raft-design products/raft-chat/artifact-in-lists.md) can be checked across
// them: the Artifacts home's list rows, search hits, Linked from's documents, a channel's Files rows, a link's hover
// card, the recent Artifacts behind a viewer's title, the "Saved as Artifact" line, the public page's send preview.
// The home's tiles and the message card have their own cases (ArtifactTileCases, ArtifactMessageCardCases).

const SURFACES = ["home-rows", "search-hits", "linked-documents", "files-rows", "link-preview", "recent-rows", "saved-line", "send-preview"] as const;
type Surface = (typeof SURFACES)[number];
/** Where a surface exists: a hover card and a desktop head's details are desktop only. */
const DESKTOP_ONLY: readonly Surface[] = ["link-preview", "recent-rows"];

export const ARTIFACT_SURFACE_CASE_IDS = SURFACES.flatMap((surface) => (DESKTOP_ONLY.includes(surface)
  ? [`components.artifacts.${surface}.desktop`, `components.artifacts.${surface}.desktop.dark`]
  : [`components.artifacts.${surface}.desktop`, `components.artifacts.${surface}.phone`, `components.artifacts.${surface}.phone.dark`]));

const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
const ADA = { type: "user" as const, id: "u-ada", name: "ada", displayName: "Ada Park", avatarUrl: null };
const NO_NEWS: ArtifactDashboardAllNews = { mentions: 0, versions: 0, comments: 0 };
const span = (text: string) => [{ text }];
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const WG_LIVE: ArtifactCard["home"] = { kind: "conversation", conversation: { id: "visual-channel-wg-live", name: "wg-live", type: "channel" } };
const GROWTH: ArtifactCard["home"] = { kind: "conversation", conversation: { id: "visual-channel-growth", name: "growth", type: "channel" } };

function card(id: string, title: string, extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: asArtifactId(id), url: `https://app.raft.build/artifacts/${id}`, title, description: null, kind: "markdown",
    facts: { sizeBytes: 18_400, fileCount: 1, pages: 3 }, preview: { kind: "none" } as ArtifactCard["preview"],
    version: 3, pinned: false, latestVersion: 3, author: REMY, createdAt: HOURS_AGO(30), updatedAt: HOURS_AGO(2),
    commentCount: 0, home: WG_LIVE, settled: null, reopened: null, ...extra,
  };
}

const TITLE = "Raft mobile: compact message cards";
const RULES = card("visual-surface-md", TITLE, {
  preview: {
    kind: "excerpt",
    text: `${TITLE}\nA card in a conversation exists to help decide whether to open it; everything else is read after opening.`,
    blocks: [
      { type: "heading", level: 1, spans: span(TITLE) },
      { type: "paragraph", spans: span("A card in a conversation exists to help decide whether to open it; everything else is read after opening.") },
    ],
  },
  version: 5, latestVersion: 5, commentCount: 5,
});
const PRICING = card("visual-surface-html", "Pricing page draft", {
  kind: "html", home: GROWTH, author: ADA, version: 4, latestVersion: 4, commentCount: 1, updatedAt: HOURS_AGO(26),
  facts: { sizeBytes: 52_000, fileCount: 4 },
});
const SIGNUPS = card("visual-surface-csv", "Q4 signups by region", {
  kind: "csv", home: { kind: "server" }, version: 2, latestVersion: 2, updatedAt: HOURS_AGO(50),
  description: "Weekly signups for each region since October, with the trial-to-paid rate.",
  facts: { sizeBytes: 3_200, fileCount: 1, rows: 48, columns: 6 },
});
const LAUNCH = card("visual-surface-public", "Shared Artifacts: public beta launch plan", {
  home: { kind: "public" }, version: 7, latestVersion: 7, updatedAt: HOURS_AGO(200),
});
const CARDS = [RULES, PRICING, SIGNUPS, LAUNCH];
const SIGNUPS_PINNED = { ...SIGNUPS, pinned: true, version: 2, latestVersion: 4 };
const DOCUMENTS = [PRICING, SIGNUPS, LAUNCH];
const NO_DISCUSSIONS: [] = [];
const HITS: ArtifactSearchHitData[] = CARDS.map((each) => ({ card: each, matches: [] }));
const RECENT_PLACE = { conversationId: "visual-channel-wg-live", name: "#wg-live", onShowAll: noop };
const NOW = Date.now();
const RECENT_ITEMS = [
  { id: "visual-surface-md", title: RULES.title, version: 5, openedAt: NOW - 3 * 60 * 1000 },
  { id: "visual-surface-html", title: PRICING.title, version: 4, openedAt: NOW - 2 * 60 * 60 * 1000 },
  { id: "visual-surface-csv", title: SIGNUPS.title, version: 2, openedAt: NOW - 2 * 24 * 60 * 60 * 1000 },
];
const SAVED_CSV = { status: "ok" as const, card: SIGNUPS };
const SAVED_NOTES = { status: "ok" as const, card: { ...RULES, title: "notes.md" } };

function noop() {}

function plain(text: string) {
  return text;
}

function HomeRows() {
  const items = allItems(CARDS.map((each, index) => ({ card: each, news: index === 0 ? { ...NO_NEWS, comments: 2 } : NO_NEWS, openedAt: null })), false);
  return (
    <div className="@container/artifacts-list">
      <div className={LIST_GRID_CLASS}>
        {items.map((item, index) => <ArtifactListRow key={item.card.id} item={item} index={index} onOpen={noop} readerId={null} />)}
      </div>
    </div>
  );
}

function SearchHits() {
  return (
    <div className="flex flex-col gap-0.5 p-2">
      {HITS.map((hit) => <ArtifactSearchHit key={hit.card.id} hit={hit} highlight={plain} selected={false} onOpen={noop} />)}
    </div>
  );
}

function LinkedDocuments() {
  return <div className="p-4"><ArtifactBacklinksList documents={DOCUMENTS} discussions={NO_DISCUSSIONS} /></div>;
}

function FilesRows({ phone }: { phone: boolean }) {
  const here = [RULES, { ...PRICING, home: WG_LIVE }, { ...SIGNUPS, home: WG_LIVE }];
  return (
    <div className="flex flex-col gap-4 p-4">
      <section className={`flex flex-col ${phone ? "" : "w-[320px]"}`}>
        {here.map((each) => <ConversationArtifactRow key={each.id} card={each} conversationId="visual-channel-wg-live" compact />)}
      </section>
      <section className="flex flex-col gap-2">
        {here.map((each) => <ConversationArtifactRow key={each.id} card={each} conversationId="visual-channel-wg-live" compact={false} />)}
      </section>
    </div>
  );
}

const POPUP = `flex flex-col overflow-hidden rounded-container bg-layer-popover text-foreground shadow-float ring-1 ring-line-seam ${messageCard().popover()}`;

function LinkPreviews() {
  return (
    <div className="flex flex-col items-start gap-4 p-4">
      <div className={POPUP}><ArtifactLinkPreview card={RULES} /></div>
      <div className={POPUP}><ArtifactLinkPreview card={SIGNUPS_PINNED} /></div>
    </div>
  );
}

function RecentRows() {
  return (
    <div className="p-4">
      <div className={`${POPUP} w-[320px] p-3`}>
        <ArtifactRecentRowsList place={RECENT_PLACE} items={RECENT_ITEMS} current="visual-surface-md" onPicked={noop} />
      </div>
    </div>
  );
}

function SavedLines() {
  return (
    <div className="flex flex-col gap-1 p-4">
      <ArtifactSavedLine reference={SAVED_CSV} filename={null} />
      <ArtifactSavedLine reference={SAVED_NOTES} filename="notes.md" />
    </div>
  );
}

function SendPreview() {
  return (
    <div className="p-4">
      <PublicArtifactSendPreview title={LAUNCH.title} kind={LAUNCH.kind} link="https://app.raft.build/artifacts/visual-surface-public" />
    </div>
  );
}

export function ArtifactSurfaceCase({ caseId }: { caseId: string }) {
  const surface = caseId.split(".")[2] as Surface;
  const phone = caseId.includes(".phone");
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} style={{ width: phone ? 390 : surface === "home-rows" ? 960 : 640 }}>
        {surface === "home-rows" ? <HomeRows /> : null}
        {surface === "search-hits" ? <SearchHits /> : null}
        {surface === "linked-documents" ? <LinkedDocuments /> : null}
        {surface === "files-rows" ? <FilesRows phone={phone} /> : null}
        {surface === "link-preview" ? <LinkPreviews /> : null}
        {surface === "recent-rows" ? <RecentRows /> : null}
        {surface === "saved-line" ? <SavedLines /> : null}
        {surface === "send-preview" ? <SendPreview /> : null}
      </div>
    </main>
  );
}
