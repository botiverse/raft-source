import { asArtifactId, asObjectFileId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactDashboardAllNews } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { allItems } from "../src/apps/artifacts/artifactDashboardItems";
import { TILE_GRID_CLASS } from "../src/apps/artifacts/artifactDashboardParts";
import { artifactScreenshotRoute } from "../src/apps/artifacts/artifactScreenshot";
import { ArtifactTile } from "../src/apps/artifacts/ArtifactTile";

// #proj-workspace:#424: the Artifacts home's tiles with the top-right group
// (Public, Settled) on each kind of cover. On a Markdown excerpt the words wrap
// around the group (its first line is long, so it would run under it); on a
// screenshot the group is laid over the picture. The screenshot is drawn on a
// canvas and served to the tile's screenshot read (api.get), as the app reads it.

export const ARTIFACT_TILE_CASE_IDS = [
  "components.artifacts.tiles.desktop",
  "components.artifacts.tiles.desktop.dark",
  "components.artifacts.tiles.phone",
  "components.artifacts.tiles.phone.dark",
] as const;

const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
const NO_NEWS: ArtifactDashboardAllNews = { mentions: 0, versions: 0, comments: 0 };
const span = (text: string) => [{ text }];

function card(id: string, title: string, preview: ArtifactCard["preview"], extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: asArtifactId(id), url: `https://app.raft.build/artifacts/${id}`, title, description: null, kind: "markdown",
    facts: { sizeBytes: 1, fileCount: 1 }, preview, version: 2, pinned: false, latestVersion: 2,
    author: REMY, createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z", commentCount: 0,
    home: { kind: "public" }, settled: null, reopened: null, ...extra,
  };
}

const SCREENSHOT = card("visual-tile-shot", "Pricing page draft", {
  kind: "screenshot", desktop: asObjectFileId("visual-tile-shot-desktop"), phone: null,
}, { kind: "html" });

const ROWS = [
  {
    card: card("visual-tile-md", "Shared Artifacts: public beta launch plan", {
      kind: "excerpt",
      text: "Everything we need before the public beta of shared Artifacts opens next week, and who owns each part of it.",
      blocks: [
        { type: "paragraph", spans: span("Everything we need before the public beta of shared Artifacts opens next week, and who owns each part of it.") },
        { type: "heading", level: 2, spans: span("Open questions") },
        { type: "list", items: [{ level: 0, spans: span("Who can see a public Artifact's comments?") }, { level: 0, spans: span("Do links expire?") }] },
      ],
    }),
    news: NO_NEWS,
  },
  {
    card: card("visual-tile-md-settled", "Weekly notes", {
      kind: "excerpt",
      text: "Decisions this week: the excerpt cover keeps its frame, the badges no longer cover its words, and the phone follows the web.\n\nNext: the list view.",
    }, { commentCount: 3, settled: { by: REMY, at: "2026-11-18T14:59:00.000Z", version: 2 } }),
    news: { ...NO_NEWS, comments: 1 },
  },
  { card: SCREENSHOT, news: NO_NEWS },
  {
    card: card("visual-tile-md-server", "Release checklist", {
      kind: "excerpt",
      text: "A server Artifact has no badge in its corner, so its first line runs the whole width of the tile as before.",
    }, { home: { kind: "server" } }),
    news: { ...NO_NEWS, mentions: 1 },
  },
];

/** A light page as a publish check shoots one: a header bar, a heading at the top right, lines of text. */
function screenshotPng(): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 800;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 1280, 800);
  g.fillStyle = "#1f2937";
  g.fillRect(0, 0, 1280, 96);
  g.fillStyle = "#ffffff";
  g.font = "bold 44px sans-serif";
  g.fillText("Pricing", 48, 64);
  g.textAlign = "right";
  g.fillText("Sign in", 1232, 64);
  g.textAlign = "left";
  g.fillStyle = "#111827";
  g.font = "bold 72px sans-serif";
  g.fillText("Simple plans for every team", 48, 220);
  g.fillStyle = "#d1d5db";
  for (let row = 0; row < 6; row += 1) g.fillRect(48, 290 + row * 64, row % 2 ? 900 : 1180, 28);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob!), "image/png"));
}

let screenshotStubInstalled = false;
function installScreenshotStub() {
  if (screenshotStubInstalled) return;
  screenshotStubInstalled = true;
  const route = artifactScreenshotRoute(SCREENSHOT, asObjectFileId("visual-tile-shot-desktop"));
  const get = api.get.bind(api);
  api.get = (async (url: string, config?: unknown) => {
    if (url === route) return { data: await screenshotPng() };
    return get(url, config as never);
  }) as typeof api.get;
}

function noop() {}

export function ArtifactTileCase({ caseId }: { caseId: string }) {
  installScreenshotStub();
  const phone = caseId.includes(".phone");
  const items = allItems(ROWS.map((row) => ({ ...row, openedAt: null })), false);
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className="@container/artifacts-list" style={{ width: phone ? 390 : 960 }}>
        <div className={TILE_GRID_CLASS}>
          {items.map((item) => <ArtifactTile key={item.card.id} item={item} readerId={null} onOpen={noop} />)}
        </div>
      </div>
    </main>
  );
}
