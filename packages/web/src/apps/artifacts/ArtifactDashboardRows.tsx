import { useCallback, useMemo } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ListRow } from "@botiverse/raft-ui";

import { formatRelativeTime } from "../../utils/relativeTime";
import { ArtifactAuthor } from "./ArtifactAuthor";
import {
  ArtifactCombinedCommentBadge,
  ArtifactCoverPicture,
  ArtifactHomeInline,
  ArtifactNewsPills,
  ArtifactOpenInNewWindowButton,
  ArtifactPublicBadge,
  ArtifactUnfollowedBadge,
} from "./ArtifactCardBadges";
import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import type { OpenRow } from "./artifactDashboardParts";
import { artifactShownTitle } from "./artifactFacts";
import { artifactDateTimestamp } from "./artifactHomeDateGroups";
import { ArtifactHomeMenu } from "./ArtifactHomeMenu";
import { artifactUrl } from "./artifactLinks";
import { useArtifactOpenIntent } from "./artifactOpenIntent";
import { ArtifactSettledTag } from "./ArtifactSettledParts";
import { openInAnotherWindow, useArtifactMiniWindows } from "./artifactWindowOpening";
import { isPlainPrimaryClick } from "./openArtifactInPlace";

/**
 * One Artifact row in the home page's thumbnail list view (#362):
 * - 76px 16:10 thumbnail (cover image, excerpt, or kind placeholder)
 * - Single-line truncated title + single meta line `Avatar + Author · [Home icon] Home · Relative time`
 * - Right-aligned badges (Mentions you / Updated, combined comment badge, Settled, Public when `home.kind === "public"`)
 * - Preserves `ArtifactHomeMenu`, `openInAnotherWindow`, `[data-artifact-open]`, `data-artifact-id`.
 */
export function ArtifactListRow({ item, index, onOpen, readerId, current = false, dimmed = false, unfollowed = false, byOpened = false }: {
  item: ArtifactDashboardItem;
  index: number;
  onOpen: OpenRow;
  readerId: string | null;
  current?: boolean;
  dimmed?: boolean;
  unfollowed?: boolean;
  byOpened?: boolean;
}) {
  const intl = useIntl();
  const { card, news } = item;
  const url = artifactUrl(card.id, null);
  const target = useMemo(() => ({ id: card.id, version: null }), [card.id]);
  const intent = useArtifactOpenIntent(target, card);
  const miniWindows = useArtifactMiniWindows();
  const open = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (openInAnotherWindow(event, card, miniWindows)) return;
    if (!isPlainPrimaryClick(event)) return;
    event.preventDefault();
    onOpen(card, event.currentTarget, index);
  }, [card, onOpen, index, miniWindows]);
  const openFromMenu = useCallback((from: HTMLElement) => onOpen(card, from, index), [card, onOpen, index]);
  const relativeTime = formatRelativeTime(artifactDateTimestamp(item, byOpened), intl.locale);
  const hasBadges = unfollowed || news.mentioned || news.newerVersion || card.commentCount > 0 || news.newComments > 0 || card.settled != null || card.home.kind === "public";

  return (
    <ArtifactHomeMenu
      card={card}
      onOpen={openFromMenu}
      render={(
        <ListRow
          cell
          variant="entry"
          selected={current}
          render={<div />}
          className={`py-2 has-[[data-artifact-open]:focus-visible]:keyboard:before:inset-ring-2 has-[[data-artifact-open]:focus-visible]:keyboard:before:inset-ring-foreground ${dimmed ? "grayscale opacity-dimmed" : ""}`.trim()}
          data-testid="artifacts-dashboard-row"
          data-view="list"
          data-artifact-id={card.id}
          data-current={current ? "" : undefined}
          data-settled={card.settled ? "" : undefined}
          data-dimmed={dimmed ? "" : undefined}
          data-unfollowed={unfollowed ? "" : undefined}
        />
      )}
    >
      <ArtifactCoverPicture card={card} variant="thumbnail" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <div className="grid min-w-[160px] flex-1 gap-0.5">
          <a
            href={url}
            onClick={open}
            {...intent}
            aria-current={current ? "true" : undefined}
            data-artifact-open=""
            data-artifact-title=""
            data-testid="artifacts-list-title"
            className="block truncate text-subhead font-bold text-foreground no-underline outline-none after:absolute after:inset-0"
          >
            {artifactShownTitle(card.title)}
          </a>
          <div className="flex min-w-0 items-center gap-1.5 text-footnote text-foreground-muted" data-testid="artifacts-list-meta">
            <ArtifactAuthor actor={card.author} readerId={readerId} className="min-w-0 shrink-0 max-w-[38%]" />
            <span aria-hidden className="shrink-0 text-foreground-hint before:content-['·']" />
            <ArtifactHomeInline card={card} className="min-w-0 shrink" testId="artifacts-list-home" />
            {relativeTime ? (
              <>
                <span aria-hidden className="shrink-0 text-foreground-hint before:content-['·']" />
                <span className="shrink-0 whitespace-nowrap font-mono text-mono-meta text-foreground-hint" data-testid="artifacts-list-time">
                  {relativeTime}
                </span>
              </>
            ) : null}
          </div>
        </div>
        {hasBadges || miniWindows ? (
          <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1.5">
            {hasBadges ? (
              <div className="flex shrink-0 flex-wrap items-center gap-1" data-testid="artifacts-list-badges">
                {unfollowed ? <ArtifactUnfollowedBadge /> : null}
                <ArtifactNewsPills news={news} />
                <ArtifactCombinedCommentBadge
                  commentCount={card.commentCount}
                  newComments={news.newComments}
                  surface="inline"
                />
                {card.settled ? <ArtifactSettledTag settled={card.settled} /> : null}
                {card.home.kind === "public" ? <ArtifactPublicBadge /> : null}
              </div>
            ) : null}
            <ArtifactOpenInNewWindowButton
              card={card}
              className="pointer-events-none relative z-raised shrink-0 opacity-0 transition-opacity group-hover/list-row:pointer-events-auto group-hover/list-row:opacity-100 group-focus-within/list-row:pointer-events-auto group-focus-within/list-row:opacity-100"
            />
          </div>
        ) : null}
      </div>
    </ArtifactHomeMenu>
  );
}
