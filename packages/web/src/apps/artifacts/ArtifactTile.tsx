import { useCallback, useMemo } from "react";
import type { MouseEvent } from "react";
import {
  MessageEmbed,
  MessageEmbedContent,
  MessageEmbedFooter,
  MessageEmbedHeader,
} from "@botiverse/raft-ui";
import type { ArtifactCard, ArtifactShownActor } from "@botiverse/raft-shared";

import { ArtifactAuthor } from "./ArtifactAuthor";

import {
  ArtifactCombinedCommentBadge,
  ArtifactCoverPicture,
  ArtifactCoverSettledBadge,
  ArtifactHomeInline,
  ArtifactNewsPills,
  ArtifactOpenInNewWindowButton,
  ArtifactPublicBadge,
  ArtifactUnfollowedBadge,
} from "./ArtifactCardBadges";
import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import { artifactShownTitle } from "./artifactFacts";
import { ArtifactHomeMenu } from "./ArtifactHomeMenu";
import { artifactUrl } from "./artifactLinks";
import { useArtifactOpenIntent } from "./artifactOpenIntent";
import { openInAnotherWindow, useArtifactMiniWindows } from "./artifactWindowOpening";
import { isPlainPrimaryClick } from "./openArtifactInPlace";

/**
 * One Artifact in the home page's compact grid (#362):
 * - Cover with status overlays: Mentions you / Updated bottom-left, Settled &
 *   Public (only when `card.home.kind === "public"`) top-right, combined comment
 *   badge bottom-right. The top-right group is the cover's `corner`: over a
 *   screenshot it is laid on top; on a Markdown excerpt the words wrap around it
 *   (ArtifactCoverPicture, #proj-workspace:#424). Its open-in-new-window button
 *   keeps its place while hidden (opacity), so nothing moves on hover.
 * - Below cover: 2-line title (`line-clamp-2`, no version badge, no standalone
 *   time line) + single meta line `Avatar + Author name · [Home icon] Home name`.
 * - Settled tiles shown under "All" are visually dimmed (`grayscale opacity-dimmed`).
 */
export function ArtifactTile({ item, readerId, onOpen, current = false, dimmed = false, unfollowed = false }: {
  item: ArtifactDashboardItem;
  readerId: string | null;
  onOpen: (card: ArtifactCard, from: HTMLElement) => void;
  current?: boolean;
  dimmed?: boolean;
  unfollowed?: boolean;
}) {
  const { card, news } = item;
  const url = artifactUrl(card.id, null);
  const target = useMemo(() => ({ id: card.id, version: null }), [card.id]);
  const intent = useArtifactOpenIntent(target, card);
  const miniWindows = useArtifactMiniWindows();
  const open = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    // Cmd/Ctrl-click: another Artifact window where Artifacts open in windows (artifactWindowOpening.ts).
    if (openInAnotherWindow(event, card, miniWindows)) return;
    if (!isPlainPrimaryClick(event)) return;
    event.preventDefault();
    onOpen(card, event.currentTarget);
  }, [card, onOpen, miniWindows]);
  const openFromMenu = useCallback((from: HTMLElement) => onOpen(card, from), [card, onOpen]);

  const hasCornerBadges = unfollowed || card.settled != null || card.home.kind === "public";
  const hasTopRight = hasCornerBadges || miniWindows;
  const hasBottomLeft = news.mentioned || news.newerVersion;
  const hasBottomRight = card.commentCount > 0 || news.newComments > 0;

  return (
    <ArtifactHomeMenu
      card={card}
      onOpen={openFromMenu}
      render={(
        <MessageEmbed
          interactive
          className={`group/tile relative flex h-full min-w-0 flex-col ${current ? "bg-fill-cell-selected border-line-strong" : ""} ${dimmed ? "grayscale opacity-dimmed" : ""}`.trim()}
          data-testid="artifacts-dashboard-row"
          data-view="tile"
          data-artifact-id={card.id}
          data-current={current ? "" : undefined}
          data-settled={card.settled ? "" : undefined}
          data-dimmed={dimmed ? "" : undefined}
          data-unfollowed={unfollowed ? "" : undefined}
        />
      )}
    >
      <MessageEmbedContent>
        <ArtifactCoverPicture
          card={card}
          variant="tile"
          corner={hasTopRight ? (
            <div className="pointer-events-none flex flex-wrap items-center justify-end gap-1">
              {unfollowed ? <ArtifactUnfollowedBadge onCover /> : null}
              <ArtifactCoverSettledBadge card={card} />
              {card.home.kind === "public" ? <ArtifactPublicBadge onCover /> : null}
              <ArtifactOpenInNewWindowButton
                card={card}
                className="pointer-events-none inline-flex rounded-control bg-layer-card/92 shadow-xs opacity-0 transition-opacity group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100"
              />
            </div>
          ) : null}
          cornerHoverOnly={!hasCornerBadges}
          overlay={(
            <>
              {hasBottomLeft || hasBottomRight ? (
                <div className="pointer-events-none absolute inset-x-1.5 bottom-1.5 z-base flex items-end gap-1">
                  {hasBottomLeft ? (
                    <div className="flex min-w-0 flex-1 flex-wrap gap-1">
                      <ArtifactNewsPills news={news} />
                    </div>
                  ) : null}
                  {hasBottomRight ? (
                    <div className="ml-auto shrink-0">
                      <ArtifactCombinedCommentBadge
                        commentCount={card.commentCount}
                        newComments={news.newComments}
                        surface="cover"
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        />
      </MessageEmbedContent>
      <MessageEmbedHeader className="min-w-0 pb-1">
        <a
          href={url}
          onClick={open}
          {...intent}
          aria-current={current ? "true" : undefined}
          data-artifact-open=""
          data-artifact-title=""
          data-testid="artifacts-tile-title"
          className="line-clamp-2 min-w-0 text-subhead font-bold break-words text-foreground no-underline outline-none after:absolute after:inset-0 after:rounded-container focus-visible:after:shadow-focus"
        >
          {artifactShownTitle(card.title)}
        </a>
      </MessageEmbedHeader>
      <MessageEmbedFooter
        className="mt-auto flex min-w-0 items-center gap-1.5 pt-0.5 text-footnote text-foreground-muted"
        data-testid="artifacts-tile-meta"
      >
        <ArtifactAuthorLink actor={card.author} readerId={readerId} />
        <span aria-hidden className="shrink-0 text-foreground-hint before:content-['·']" />
        <ArtifactHomeInline card={card} className="min-w-0 flex-1" testId="artifacts-tile-home" />
      </MessageEmbedFooter>
    </ArtifactHomeMenu>
  );
}

function ArtifactAuthorLink({ actor, readerId }: { actor: ArtifactShownActor; readerId: string | null }) {
  return <ArtifactAuthor actor={actor} readerId={readerId} className="min-w-0 shrink-0 max-w-[48%]" />;
}
