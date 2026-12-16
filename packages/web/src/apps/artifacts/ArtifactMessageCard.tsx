import { useCallback, useMemo } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight } from "lucide-react";
import {
  FilePreview,
  FilePreviewCode,
  FilePreviewDocument,
  FilePreviewMedia,
  MarkdownLink,
  MessageEmbed,
  PanelAction,
  messageCard,
} from "@botiverse/raft-ui";
export { ArtifactVersionBadge } from "./ArtifactVersionBadge";
export { ArtifactMessageCardLoading } from "./ArtifactMessageCardSkeleton";
import { OpenInNewWindowIcon } from "@botiverse/ricons";
import { parseArtifactRef } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactReference } from "@botiverse/raft-shared";

import { artifactDeletedOf, formatArtifactDeleted } from "./artifactFacts";
import { ARTIFACT_CARD_COVER_BOX_CLASS, ARTIFACT_TITLE_CLASS } from "./artifactCardClasses";
import { ArtifactCardCoverFrame, ArtifactCardCoverPending } from "./ArtifactCardCover";
import { ArtifactTitleLine } from "./ArtifactTitleLine";
import { ArtifactMetaLine } from "./ArtifactMetaLine";
import type { ArtifactDeletedShown } from "./artifactFacts";
import { artifactUrl } from "./artifactLinks";
import { artifactCardDragSource, openArtifactCardClick, openArtifactCardInPlace } from "./artifactLegacyOpener";
import { useObjectDragSource } from "../../workspace/objectDragSource";
import { rememberArtifactCard, useArtifactOpenIntent } from "./artifactOpenIntent";
import { isNewWindowClick, openArtifactInWindow, useArtifactMiniWindows } from "./artifactWindowOpening";
import { isPlainPrimaryClick } from "./openArtifactInPlace";
import { artifactOpenLabelId, isStandaloneMobileWebApp, openArtifactWindow, opensArtifactWindows } from "./artifactWindow";
import { useArtifactMessageCardPicture } from "./artifactCardPicture";
import { ArtifactCardExcerpt } from "./ArtifactCardExcerpt";
import { excerptWithoutTitle } from "./artifactExcerptTitle";
import { ArtifactSettledTag } from "./ArtifactSettledParts";
import { ArtifactCardMenu } from "./ArtifactCardMenu";
import Tooltip from "../../components/ui/Tooltip";

/**
 * The kind's glyph alone, for a home row's or tile's placeholder picture when the Artifact has no cover or excerpt.
 * The type is said once (#proj-mobile:#440; raft-design products/raft-chat/artifact-in-lists.md): by the type chip
 * before the title (ArtifactTitleLine), so the glyph carries no label of its own.
 */
export function KindGlyph({ card }: { card: ArtifactCard }) {
  return (
    <FilePreview>
      {card.kind === "html" ? (
        <FilePreviewCode />
      ) : card.kind === "image" || card.kind === "video" ? (
        <FilePreviewMedia />
      ) : (
        <FilePreviewDocument />
      )}
    </FilePreview>
  );
}

/**
 * What changed since the reader last looked (ArtifactCard `unseen`, from
 * core's summaries; #proj-workspace:#141), as the card marks it: others'
 * new comments, and a newer version than the one they last saw. Nothing
 * without it (never opened, an older Server, another surface's card) and
 * nothing on a preview (what the recipients will see is theirs). A pinned
 * card names its own version, so a newer one isn't marked beside it (it
 * would read as "this version is new").
 */
function unseenMarks(card: ArtifactCard, preview: boolean): { newerVersion: boolean; newComments: number } {
  const unseen = preview ? null : card.unseen ?? null;
  if (!unseen) return { newerVersion: false, newComments: 0 };
  return {
    newerVersion: unseen.newerVersion === true && !card.pinned,
    newComments: card.commentCount > 0 ? Math.max(0, Math.min(unseen.newComments, card.commentCount)) : 0,
  };
}

/**
 * An Artifact referenced in a message, as this viewer may see it.
 *
 * - ok: the card, compact (#proj-mobile:#440): the title once at the top,
 *   after its type (MD, HTML, ...), a preview that doesn't repeat it, one
 *   meta line (author · time · comments; the version only when the card
 *   points at an older one: "v2 · latest v4"). The
 *   preview (F12) is the publish check's screenshot, else an optional
 *   publisher cover, else the start of the text, else the description
 *   (useArtifactCardPicture); the fact line per kind (F37) is read after
 *   opening. The title is the link and its ::after covers the card, so "open
 *   in a new page" and the comment count stay separate controls.
 * - deleted (only ever sent to a viewer who could see it before it was
 *   deleted): a gray, dimmed card (DS States › Dimmed) with the title and who
 *   deleted it when. Nothing in it opens: no link, preview, comments or viewer.
 * - unavailable: only the id-only link, drawn as the message body draws any
 *   link (F11). No title, preview or home: nothing tells "no access" from
 *   "deleted". A status this client doesn't know (from a newer server) is
 *   drawn as unavailable.
 *
 * A plain click on it opens it in place, wherever the card is drawn
 * (openArtifactInPlace: the opening rule, #proj-workspace:#104); no surface
 * has to say where. Only outside the app shell (a public page) the link is
 * followed; its ↗ and Cmd/Ctrl or middle clicks open its own page.
 *
 * `preview`: the card as what is about to be sent (the Forward dialog), not
 * an entry point: its title is text, there is no ↗, nothing opens or takes
 * focus.
 *
 * What is new to this reader since they last looked (`card.unseen`, unseenMarks) is said in the meta line, as the
 * Artifacts home page says it (ArtifactMetaLine `news`): new comments make the count the accent "💬 5 · 2 new", a newer
 * version is an accent "Updated" after the time. Nothing by the title: a mark there took its own line and made a card
 * with news taller (artin, 2026-11-28).
 *
 * Settled (#334): the Settled tag after the title, while the Artifact is settled now, as the
 * version and the comment count follow it now: an older message's card says so once it is, and stops when a new
 * version takes it back to Working. Nothing where the card says nothing of it (`settled` absent: the flag off).
 *
 * A right-click on the card (or Shift+F10 on its title) opens the Artifact's own menu, as the Artifacts home page's
 * tiles have it, not the message's (ArtifactCardMenu); a long press on a touch screen stays the message's.
 */
export default function ArtifactMessageCard({ reference, preview = false }: { reference: ArtifactReference; preview?: boolean }) {
  if (reference.status === "ok") return preview ? <OkCard card={reference.card} preview /> : <OkCard card={reference.card} />;
  if (reference.status === "deleted") {
    const deleted = artifactDeletedOf(reference);
    return deleted ? <ArtifactDeletedCard deleted={deleted} /> : null;
  }
  // Unavailable, and any status this client doesn't know (typed as
  // unavailable here, so its url is checked). Rebuilt from the id: the
  // canonical id-only address, whatever the payload carried.
  const parsed = typeof reference.url === "string" ? parseArtifactRef(reference.url) : null;
  if (parsed?.kind !== "id") return null;
  const url = artifactUrl(parsed.id, parsed.version ?? null);
  return (
    <MarkdownLink href={url} target="_blank" rel="noopener noreferrer" className="break-all" data-testid="artifact-link-fallback">
      {url}
    </MarkdownLink>
  );
}

/**
 * A deleted Artifact: the card's frame and its title row (the Artifact icon,
 * the title as plain text), gray and dimmed as the DS draws something deleted
 * (`grayscale` with `opacity-dimmed`), and "Deleted by <name> <time>" as its
 * meta line. A `div`, not a link:
 * no hover, no focus, nothing opens. Its words are a step darker than a live
 * card's (`foreground`, `foreground-muted`), so they still read at 60%.
 */
export function ArtifactDeletedCard({ deleted }: { deleted: ArtifactDeletedShown }) {
  const intl = useIntl();
  return (
    <MessageEmbed size="item" className="grayscale opacity-dimmed" data-testid="artifact-card-deleted">
      <ArtifactTitleLine
        kind={null}
        className="px-3 pt-3"
        title={<p className={ARTIFACT_TITLE_CLASS} data-testid="artifact-card-deleted-title">{deleted.title}</p>}
      />
      <p className={messageCard().metaLine({ className: "px-3 pt-2 pb-3 text-foreground" })} data-testid="artifact-card-deleted-meta">
        <span className="min-w-0 truncate">{formatArtifactDeleted(deleted, intl)}</span>
      </p>
    </MessageEmbed>
  );
}

function OkCard({ card, preview = false }: { card: ArtifactCard; preview?: boolean }) {
  const { formatMessage } = useIntl();
  // Raft Desktop with the Artifact mini window (artifactWindowOpening.ts): Open in new page is Open in new window
  // (opening that Artifact's own window or raising it), and a Cmd/Ctrl-click on the title opens its window too. A plain
  // click on the card stays in place.
  const miniWindows = useArtifactMiniWindows();
  const handleOpen = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    openArtifactCardClick(card, event);
  }, [card]);
  const url = artifactUrl(card.id, card.pinned ? card.version : null);
  // The comment count opens the Artifact on its comments; outside the app shell, its page (the title's link).
  const handleOpenComments = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (!openArtifactCardInPlace(card, event.currentTarget, true)) openArtifactWindow(url, card.id);
  }, [card, url]);
  // Installed on a computer, Open in new page is a window of its own (artifactWindow); the href stays for a
  // middle click, Cmd/Ctrl-click and Copy link.
  const handleOpenInNewPage = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (miniWindows && (isPlainPrimaryClick(event) || isNewWindowClick(event))) {
      rememberArtifactCard(card);
      const target = { id: card.id, version: card.pinned ? card.version : null };
      if (openArtifactInWindow(target, { enabled: miniWindows, source: "message_card", additional: isNewWindowClick(event), from: event.currentTarget, title: card.title })) {
        event.preventDefault();
        return;
      }
    }
    if (!isPlainPrimaryClick(event) || !opensArtifactWindows()) return;
    event.preventDefault();
    openArtifactWindow(url, card.id);
  }, [card, url, miniWindows]);
  const target = useMemo(() => ({ id: card.id, version: card.pinned ? card.version : null }), [card.id, card.pinned, card.version]);
  // The title's ::after covers the card: dragging it takes the card's Artifact into a pane (with the workspace tabs shell).
  const dragSource = useObjectDragSource(useMemo(() => artifactCardDragSource(card), [card]));
  // The title's ::after covers the card: pressing, hovering or focusing it is intent to open.
  const intent = useArtifactOpenIntent(target, card);
  const [picture, pictureRef] = useArtifactMessageCardPicture(card);
  const openInNewPage = formatMessage({ id: miniWindows ? "artifacts.card.openInNewWindow" : artifactOpenLabelId("artifacts.card.openInNewPage") });
  const marks = unseenMarks(card, preview);
  const { heading } = messageCard();
  // Open from the card's own menu: in place, as a plain click on its title; outside the app shell its page.
  const openFromMenu = useCallback((from: HTMLElement) => {
    if (!openArtifactCardInPlace(card, from)) window.location.assign(url);
  }, [card, url]);
  const excerpt = picture?.excerpt ? excerptWithoutTitle(picture.excerpt, picture.excerptBlocks, card.title) : null;
  const body = (
    <>
      {/* The title once, at the top (#proj-mobile:#440, artin and sindresorhus): the type chip and the title up to 2
          lines (ArtifactTitleLine), then the Settled tag; ↗ at the end. What is new is in the meta line, not here. The title is
          messageCard's (raft-ui): its link keeps the title's ink and is underlined on hover. */}
      <ArtifactTitleLine
        kind={card.kind}
        className="px-3 pt-3"
        title={preview ? (
          <p data-testid="artifact-card-title" className={ARTIFACT_TITLE_CLASS}>
            {card.title}
          </p>
        ) : (
          <p className={ARTIFACT_TITLE_CLASS}>
            <a
              ref={dragSource}
              href={url}
              onClick={handleOpen}
              {...intent}
              data-artifact-open=""
              data-testid="artifact-card-title"
              className="no-underline after:absolute after:inset-0 after:rounded-container focus-visible:after:shadow-focus"
            >
              {card.title}
            </a>
          </p>
        )}
        end={preview || (!miniWindows && isStandaloneMobileWebApp()) ? null : (
          // Icon only: its name is its tooltip too (DS Button, accessibility). Centred on the title's first line and
          // out of the row's height: a touch screen's 44px target would otherwise push the preview down.
          <span className={heading({ className: "flex h-[1lh] shrink-0 items-center" })}>
            <Tooltip content={openInNewPage}>
              <PanelAction
                className="relative z-raised -me-1"
                nativeButton={false}
                render={<a href={url} target="_blank" rel="noopener noreferrer" onClick={handleOpenInNewPage} aria-label={openInNewPage} />}
                data-testid="artifact-card-open-in-new-page"
              >
                {miniWindows || opensArtifactWindows() ? <OpenInNewWindowIcon aria-hidden /> : <ArrowUpRight aria-hidden />}
              </PanelAction>
            </Tooltip>
          </span>
        )}
      >
        {card.settled ? (
          <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pt-px">
            <ArtifactSettledTag settled={card.settled} />
          </span>
        ) : null}
      </ArtifactTitleLine>
      {/* The preview, under the title and never repeating it. A screenshot or a publisher's cover runs to the frame's
          sides without hairlines: 16:10, at most 192 px tall, 120 px below 768 px (cut from the top: the page's top and
          first screen). A Markdown version's excerpt follows its words, 12px in, without its leading title
          (excerptWithoutTitle), at most four lines below 768 px (ArtifactCardExcerpt). Without either, the description. */}
      {/* Until a screenshot is read (only once the card nears the screen; off screen too, the card says there is one), its place is kept (an empty box), so the conversation doesn't move when it comes; so does a publisher's cover, and one that can't be read keeps it too (#proj-uiux:#1311), and so does a new version's card without its screenshot yet (held: #triage:#642). */}
      {picture?.loading || picture?.unreadable || picture?.held ? (
        <ArtifactCardCoverPending data-testid="artifact-card-cover-pending" data-cover-state={picture.loading ? "loading" : picture.held ? "held" : "unreadable"} />
      ) : picture?.src ? (
        <ArtifactCardCoverFrame>
          <img
            src={picture.src}
            alt=""
            className={`block ${ARTIFACT_CARD_COVER_BOX_CLASS} object-cover object-top`}
            data-testid="artifact-card-cover"
            data-cover={picture.screenshot ? "screenshot" : "publisher"}
          />
        </ArtifactCardCoverFrame>
      ) : excerpt ? (
        <div className="min-w-0 px-3 pt-2">
          <ArtifactCardExcerpt text={excerpt.text} blocks={excerpt.blocks} fit="content" testId="artifact-card-excerpt" />
        </div>
      ) : card.description ? (
        <p className="m-0 line-clamp-2 px-3 pt-2 font-sans text-callout break-words text-foreground-muted" data-testid="artifact-card-description">{card.description}</p>
      ) : null}
      {/* One line of details at the foot (ArtifactMetaLine): author · time · comments, the version only when the card is
          behind; no channel tag, wherever the card is (xxchan). What is new to the reader is drawn in it ("Updated"
          after the time, "💬 5 · 2 new"); a preview has none (unseenMarks), and its comment count opens nothing. */}
      <ArtifactMetaLine card={card} news={marks} onOpenComments={preview ? undefined : handleOpenComments} interactive={!preview} className="px-3 pt-2 pb-3" />
    </>
  );
  // A preview is inert as a whole: it opens nothing, so it shows no hover or press and has no menu.
  if (preview) {
    return <MessageEmbed ref={pictureRef} size="item" className="relative" data-testid="artifact-card" data-artifact-id={card.id} inert>{body}</MessageEmbed>;
  }
  // Pressable as a whole (the title's ::after), so it shows hover and press as a file card does (raft-ui MessageEmbed
  // `interactive`); a right-click on it is the Artifact's own menu.
  return (
    <ArtifactCardMenu card={card} onOpen={openFromMenu} render={<MessageEmbed ref={pictureRef} size="item" interactive className="relative" data-testid="artifact-card" data-artifact-id={card.id} />}>
      {body}
    </ArtifactCardMenu>
  );
}
