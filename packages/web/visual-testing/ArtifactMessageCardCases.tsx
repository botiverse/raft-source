import { asArtifactId, asObjectFileId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactReference } from "@botiverse/raft-shared";

import api from "../src/api/client";
import ArtifactMessageCard, { ArtifactMessageCardLoading } from "../src/apps/artifacts/ArtifactMessageCard";
import { artifactScreenshotRoute } from "../src/apps/artifacts/artifactScreenshot";
import { useAuthStore } from "../src/store/authStore";

// #proj-mobile:#440: Artifact cards under a message, as a conversation in
// #wg-live shows them, at a phone's width and a desktop's, light and dark. A
// Markdown document that starts with its own title as a level-1 heading, with
// both kinds of news (new comments and a newer version); a page with a
// screenshot that lives in another channel (no channel tag on the card all the
// same) with new comments only; a CSV with a description and no preview,
// pinned to an older version (the only kind of card that names its version).
// Then the reader's assistant's cards ("Ottie for you"), the widest meta lines
// a card can have: a newer version only, and, pinned to v2 of 4 (a pinned card
// is never marked "Updated"), 12 comments with 3 new. What is new is in the
// meta line, never by the title (artin, 2026-11-28). The screenshot is drawn
// on a canvas and served to the card's screenshot read (api.get), as the app
// reads it.

export const ARTIFACT_MESSAGE_CARD_CASE_IDS = [
  "components.artifacts.message-card.phone",
  "components.artifacts.message-card.phone.dark",
  "components.artifacts.message-card.desktop",
  "components.artifacts.message-card.desktop.dark",
] as const;

export const ARTIFACT_MESSAGE_CARD_LOADING_CASE_IDS = [
  "components.artifacts.message-card.loading.phone",
  "components.artifacts.message-card.loading.desktop",
] as const;

const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
/** Who reads: the assistant's cards say "for you". */
const READER = { id: "visual-reader", name: "lee", displayName: "Lee Park" };
const OTTIE = { type: "agent" as const, id: "a-ottie", name: "ottie", displayName: "Ottie", avatarUrl: null, onBehalfOf: READER };
const span = (text: string) => [{ text }];
const HERE: ArtifactCard["home"] = { kind: "conversation", conversation: { id: "visual-channel-wg-live", name: "wg-live", type: "channel" } };
const ELSEWHERE: ArtifactCard["home"] = { kind: "conversation", conversation: { id: "visual-channel-growth", name: "growth", type: "channel" } };
const UPDATED_AT = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

function card(id: string, title: string, preview: ArtifactCard["preview"], extra: Partial<ArtifactCard> = {}): ArtifactCard {
  return {
    id: asArtifactId(id), url: `https://app.raft.build/artifacts/${id}`, title, description: null, kind: "markdown",
    facts: { sizeBytes: 18_400, fileCount: 1, pages: 3 }, preview, version: 3, pinned: false, latestVersion: 3,
    author: REMY, createdAt: UPDATED_AT, updatedAt: UPDATED_AT, commentCount: 0,
    home: HERE, settled: null, reopened: null, ...extra,
  };
}

const TITLE = "Raft mobile: compact message cards";
const MARKDOWN = card("visual-msg-md", TITLE, {
  kind: "excerpt",
  text: `${TITLE}\nA card in a conversation exists to help decide whether to open it; everything else is read after opening.\nRules\nThe title appears once, at the top.\nThe preview never repeats the title.\nOne meta line at the bottom.`,
  blocks: [
    { type: "heading", level: 1, spans: span(TITLE) },
    { type: "paragraph", spans: span("A card in a conversation exists to help decide whether to open it; everything else is read after opening.") },
    { type: "heading", level: 2, spans: span("Rules") },
    { type: "list", items: [
      { level: 0, spans: span("The title appears once, at the top.") },
      { level: 0, spans: span("The preview never repeats the title.") },
      { level: 0, spans: span("One meta line at the bottom: author, time, comments.") },
      { level: 0, spans: span("The version only when the card points at an older one.") },
    ] },
  ],
}, { commentCount: 5, unseen: { newerVersion: true, newComments: 2 } } as Partial<ArtifactCard>);

const SCREENSHOT = card("visual-msg-shot", "Pricing page draft", {
  kind: "screenshot", desktop: asObjectFileId("visual-msg-shot-desktop"), phone: null,
}, { kind: "html", home: ELSEWHERE, commentCount: 3, unseen: { newerVersion: false, newComments: 1 }, facts: { sizeBytes: 52_000, fileCount: 4 } } as Partial<ArtifactCard>);

/** The same kind of card, its screenshot not read yet (the read below never answers): the card keeps its picture's empty box. */
const PENDING = card("visual-msg-pending", "Pricing page draft", {
  kind: "screenshot", desktop: asObjectFileId("visual-msg-pending-desktop"), phone: null,
}, { kind: "html", home: ELSEWHERE, commentCount: 3, facts: { sizeBytes: 52_000, fileCount: 4 } } as Partial<ArtifactCard>);

const TABLE = card("visual-msg-csv", "Q4 signups by region", { kind: "none" } as ArtifactCard["preview"], {
  kind: "csv", description: "Weekly signups for each region since October, with the trial-to-paid rate.",
  facts: { sizeBytes: 3_200, fileCount: 1, rows: 48, columns: 6 }, version: 2, pinned: true, latestVersion: 4,
});

const NEWER = card("visual-msg-ottie-new", "Trip plan for the offsite", { kind: "none" } as ArtifactCard["preview"], {
  author: OTTIE, description: "Flights, the hotel and a day-by-day plan for the team offsite.",
  commentCount: 12, version: 4, latestVersion: 4, unseen: { newerVersion: true, newComments: 0 },
} as Partial<ArtifactCard>);

const PINNED_NEWS = card("visual-msg-ottie-pinned", "Offsite budget", { kind: "none" } as ArtifactCard["preview"], {
  kind: "csv", author: OTTIE, description: "What each part of the offsite costs, per person and in total.",
  facts: { sizeBytes: 2_100, fileCount: 1, rows: 24, columns: 5 }, version: 2, pinned: true, latestVersion: 4,
  commentCount: 12, unseen: { newerVersion: true, newComments: 3 },
} as Partial<ArtifactCard>);

/** A light page as a publish check shoots one: a header bar, a heading, lines of text. */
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
  useAuthStore.setState({ user: READER } as never);
  const route = artifactScreenshotRoute(SCREENSHOT, asObjectFileId("visual-msg-shot-desktop"));
  const pendingRoute = artifactScreenshotRoute(PENDING, asObjectFileId("visual-msg-pending-desktop"));
  const get = api.get.bind(api);
  api.get = (async (url: string, config?: unknown) => {
    if (url === route) return { data: await screenshotPng() };
    if (url === pendingRoute) return new Promise(() => {});
    return get(url, config as never);
  }) as typeof api.get;
}

const okReference = (each: ArtifactCard): ArtifactReference => ({ status: "ok", card: each });
const MESSAGES = [
  { id: "rules", sender: "Remy", text: "The rules for compact cards, written up:", references: [okReference(MARKDOWN)] },
  { id: "pricing", sender: "Remy", text: "The pricing page from #growth, and the numbers behind it:", references: [okReference(SCREENSHOT), okReference(TABLE)] },
  { id: "offsite", sender: "Ottie", text: "The offsite plan is updated; the budget sheet is the one we agreed on:", references: [okReference(NEWER), okReference(PINNED_NEWS)] },
];

/** A message row's sender line and words, then its cards, in the message column's width. */
function Message({ sender, text, references }: { sender: string; text: string; references: readonly ArtifactReference[] }) {
  return (
    <div className="flex min-w-0 flex-col">
      <p className="m-0 font-sans text-callout font-semibold text-foreground">{sender}</p>
      <p className="m-0 font-sans text-callout text-foreground">{text}</p>
      <div className="mt-2 flex min-w-0 flex-col gap-2">
        {references.map((reference) => <ArtifactMessageCard key={reference.status === "ok" ? reference.card.id : ""} reference={reference} />)}
      </div>
    </div>
  );
}

export function ArtifactMessageCardCase({ caseId }: { caseId: string }) {
  installScreenshotStub();
  const phone = caseId.includes(".phone");
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className={`flex flex-col gap-5 ${phone ? "px-4" : "ps-[60px] pe-6"} py-4`} style={{ width: phone ? 390 : 960 }}>
        {MESSAGES.map((message) => <Message key={message.id} sender={message.sender} text={message.text} references={message.references} />)}
      </div>
    </main>
  );
}

/**
 * The loading placeholder above a loaded card whose screenshot is still being read: both show the picture's empty box
 * between the title row and the meta line, so they are as tall (the card doesn't move when it loads). Each is
 * measured, so the two heights are in the shot.
 */
export function ArtifactMessageCardLoadingCase({ caseId }: { caseId: string }) {
  installScreenshotStub();
  const phone = caseId.includes(".phone");
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className={`flex flex-col gap-5 ${phone ? "px-4" : "ps-[60px] pe-6"} py-4`} style={{ width: phone ? 390 : 960 }}>
        <div className="flex min-w-0 flex-col gap-2">
          <p className="m-0 font-sans text-callout font-semibold text-foreground">Loading placeholder</p>
          <ArtifactMessageCardLoading />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <p className="m-0 font-sans text-callout font-semibold text-foreground">Loaded card, screenshot pending</p>
          <ArtifactMessageCard reference={okReference(PENDING)} />
        </div>
      </div>
    </main>
  );
}
