import { useCallback, useMemo } from "react";
import type { MouseEvent } from "react";
import { ListRow } from "@botiverse/raft-ui";

import {
  ArtifactCombinedCommentBadge,
  ArtifactCoverPicture,
  ArtifactNewsPills,
  ArtifactOpenInNewWindowButton,
  ArtifactUnfollowedBadge,
} from "./ArtifactCardBadges";
import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import type { OpenRow } from "./artifactDashboardParts";
import { ARTIFACT_ROW_TITLE_CLASS } from "./artifactCardClasses";
import { artifactShownTitle } from "./artifactFacts";
import { artifactDateTimestamp } from "./artifactHomeDateGroups";
import { ArtifactHomeMenu } from "./ArtifactHomeMenu";
import { artifactUrl } from "./artifactLinks";
import { ArtifactMetaLine } from "./ArtifactMetaLine";
import { useArtifactOpenIntent } from "./artifactOpenIntent";
import { ArtifactSettledTag } from "./ArtifactSettledParts";
import { ArtifactTitleLine } from "./ArtifactTitleLine";
import { useArtifactMiniWindows } from "./artifactWindowOpening";

/**
 * One Artifact row in the home page's thumbnail list view (#362):
 * - 76px 16:10 thumbnail (cover image, excerpt, or kind placeholder)
 * - The type chip and the one-line title (ArtifactTitleLine), then the one meta line (ArtifactMetaLine): the author,
 *   where it lives (the home page mixes places) and when (changed, or opened when sorted so); no version (the home
 *   page lists the latest); the comment count is the badge on the right, with what is new (#proj-mobile:#440)
 * - Right-aligned badges (Mentions you / Updated, combined comment badge, Settled); public is said by the meta line's place
 * - Preserves `ArtifactHomeMenu`, `openObject` Cmd/Ctrl-click window handling, `[data-artifact-open]`, `data-artifact-id`.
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
  const { card, news } = item;
  const url = artifactUrl(card.id, null);
  const target = useMemo(() => ({ id: card.id, version: null }), [card.id]);
  const intent = useArtifactOpenIntent(target, card);
  const miniWindows = useArtifactMiniWindows();
  const open = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    onOpen(card, event.currentTarget, index, event);
  }, [card, onOpen, index]);
  const openFromMenu = useCallback((from: HTMLElement) => onOpen(card, from, index), [card, onOpen, index]);
  const hasBadges = unfollowed || news.mentioned || news.newerVersion || card.commentCount > 0 || news.newComments > 0 || card.settled != null;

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
          <ArtifactTitleLine
            kind={card.kind}
            title={(
              <a
                href={url}
                onClick={open}
                {...intent}
                aria-current={current ? "true" : undefined}
                data-artifact-open=""
                data-artifact-title=""
                data-testid="artifacts-list-title"
                className={`${ARTIFACT_ROW_TITLE_CLASS} no-underline outline-none after:absolute after:inset-0`}
              >
                {artifactShownTitle(card.title)}
              </a>
            )}
          />
          <ArtifactMetaLine card={card} readerId={readerId} location time={artifactDateTimestamp(item, byOpened)} comments={false} version={false} testId="artifacts-list-meta" />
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
