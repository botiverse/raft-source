import { useEffect, useMemo, useState } from "react";
import type { ArtifactCard, ArtifactExcerptBlock, ArtifactId } from "@botiverse/raft-shared";

import { useMediaQuery } from "../../hooks/effectPrimitives";
import { timersOf, useOwnerDocument } from "../../utils/ownerDocument";
import { useArtifactImageSrc } from "./artifactImageSrc";
import { rereadLatestArtifactCard } from "./artifactSource";
import { PHONE_QUERY } from "./artifactPhoneHistory";
import { artifactScreenshotFile, useArtifactScreenshotSrc } from "./artifactScreenshot";

/**
 * A publisher cover is a file of the Artifact (`{ kind: "image", path }`):
 * its bytes come from Raft's API at an address built from the card's id,
 * version and that path, shown only as an inline image type.
 */
function coverPathOf(card: ArtifactCard): string | null {
  return card.preview.kind === "image" && card.preview.path ? card.preview.path : null;
}

/**
 * What useArtifactCardPicture draws: a `blob:` URL (null with `loading`, while a
 * screenshot's place is kept), or the text of an `excerpt` and the blocks it has
 * (src null; drawn by ArtifactCardExcerpt, as text nodes and nothing else).
 */
export interface ArtifactCardPicture {
  src: string | null;
  screenshot: boolean;
  loading?: boolean;
  /** The card said it has a picture that couldn't be read: its place stays (an empty box), so nothing moves. */
  unreadable?: boolean;
  /** A message card's box kept after its picture went (useArtifactMessageCardPicture): an empty box, so nothing moves. */
  held?: boolean;
  excerpt?: string;
  excerptBlocks?: readonly ArtifactExcerptBlock[] | undefined;
}

/**
 * The picture a card shows, on the home page's tile (ArtifactTile) and in a
 * message (ArtifactMessageCard) alike (design D4, D13): the publish check's
 * screenshot of the version it shows (the phone shot on a phone when there is
 * one; artifactScreenshot.ts), else a publisher's cover, read only without a
 * screenshot, else a Markdown version's excerpt, which reads nothing. Null
 * without any of them and when it can't be read: no spinner, no error. Until a screenshot or a cover is read, `src` is null and `loading` true;
 * one that can't be read is `unreadable`. Either way the card keeps the
 * picture's place (a message card growing or shrinking as it arrives would
 * move the conversation; #proj-uiux:#1311).
 *
 * With the picture, the ref of the element that stands for the card on screen
 * (the card itself, the tile's cover): its screenshot is read only once that
 * comes near the screen (useArtifactScreenshotSrc, #proj-workspace:#182).
 */
export function useArtifactCardPicture(card: ArtifactCard): [picture: ArtifactCardPicture | null, ref: (element: HTMLElement | null) => void] {
  const phone = useMediaQuery(PHONE_QUERY);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const { src: screenshot, loading } = useArtifactScreenshotSrc(card, phone, target);
  const coverPath = artifactScreenshotFile(card, phone) === null ? coverPathOf(card) : null;
  const cover = useArtifactImageSrc(useMemo(
    () => (coverPath ? { id: card.id, version: card.version, path: coverPath } : null),
    [card.id, card.version, coverPath],
  ));
  if (screenshot) return [{ src: screenshot, screenshot: true }, setTarget];
  if (loading) return [{ src: null, screenshot: true, loading: true }, setTarget];
  // A screenshot the card names that couldn't be read keeps its place, as one still loading does (#proj-uiux:#1311).
  if (artifactScreenshotFile(card, phone) !== null) return [{ src: null, screenshot: true, unreadable: true }, setTarget];
  if (cover) return [{ src: cover, screenshot: false }, setTarget];
  // A publisher's cover keeps its place while it is read and when it can't be (#proj-uiux:#1311).
  if (coverPath) return [{ src: null, screenshot: false, ...(cover === null ? { loading: true } : { unreadable: true }) }, setTarget];
  // One kind at a time from the server, so an excerpt never waits for or replaces a picture.
  return [card.preview.kind === "excerpt" && card.preview.text ? { src: null, screenshot: false, excerpt: card.preview.text, excerptBlocks: card.preview.blocks } : null, setTarget];
}

/** Whether the card draws the picture's 16:10 box: a picture, or its place while it is read or when it can't be. */
function drawsPictureBox(picture: ArtifactCardPicture | null): boolean {
  return picture !== null && (picture.src !== null || picture.loading === true || picture.unreadable === true);
}

/** While a message card holds its box, its latest card is read again this often (while its page is visible). */
export const HELD_PICTURE_REREAD_MS = 15_000;
/**
 * And at most this long: the server's ARTIFACT_CHECK_RUN_WINDOW_MS (checkTask.ts), within which of its push a
 * version's publish check runs or never does. Past it the card drops the box: no screenshot is coming.
 */
export const HELD_PICTURE_MAX_MS = 10 * 60 * 1000;

/**
 * A message card's picture (ArtifactMessageCard): useArtifactCardPicture's, and once the card has drawn the
 * picture's box for an Artifact, the box stays, empty (`held`), while the card is mounted and a new read of that
 * Artifact's card has no picture (#triage:#642). A new version's card has no screenshot until its publish check is
 * done (server cardCheckShots), so the card kept from before (the last version's, with its screenshot) would drop to
 * the small card as the new version's comes, and the conversation would move. Nothing tells the page when the check
 * is done, so while it holds the box the card's latest card is read again every HELD_PICTURE_REREAD_MS
 * (rereadLatestArtifactCard), and the new screenshot fills the box; after HELD_PICTURE_MAX_MS it lets go.
 *
 * Kept by the Artifact alone, so any picture that goes from its card is held the same way (a cover a new version
 * dropped, too). A Markdown excerpt that takes the picture's place is drawn as it is: it is the card's own content.
 */
export function useArtifactMessageCardPicture(card: ArtifactCard): [picture: ArtifactCardPicture | null, ref: (element: HTMLElement | null) => void] {
  const [picture, ref] = useArtifactCardPicture(card);
  const { id } = card;
  const [boxFor, setBoxFor] = useState<ArtifactId | null>(null);
  const [lapsedFor, setLapsedFor] = useState<ArtifactId | null>(null);
  if (drawsPictureBox(picture)) {
    if (boxFor !== id) setBoxFor(id);
    if (lapsedFor === id) setLapsedFor(null);
  }
  const held = picture === null && boxFor === id && lapsedFor !== id;
  const doc = useOwnerDocument();
  useEffect(() => {
    if (!held) return;
    const timers = timersOf(doc);
    const reread = timers.setInterval(() => {
      if (doc.visibilityState !== "hidden") rereadLatestArtifactCard(id);
    }, HELD_PICTURE_REREAD_MS);
    const lapse = timers.setTimeout(() => setLapsedFor(id), HELD_PICTURE_MAX_MS);
    return () => {
      timers.clearInterval(reread);
      timers.clearTimeout(lapse);
    };
  }, [held, id, doc]);
  return [held ? { src: null, screenshot: false, held: true } : picture, ref];
}
