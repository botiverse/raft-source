import { useCallback } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { Globe } from "lucide-react";
import { Badge, Button, MessageAttachmentCommentSummary, MessageAttachmentSummary } from "@botiverse/raft-ui";
import { CommentIcon, OpenInNewWindowIcon } from "@botiverse/ricons";
import type { ArtifactCard } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { ArtifactCardExcerpt } from "./ArtifactCardExcerpt";
import { useArtifactCardPicture } from "./artifactCardPicture";
import { KindGlyph } from "./ArtifactMessageCard";
import type { ArtifactNews } from "./artifactNews";
import { artifactHomeIcon, artifactScopeText } from "./artifactHomePresentation";
import { useLoungeNamedHome } from "./artifactHomeWords";
import { rememberArtifactCard } from "./artifactOpenIntent";
import { useArtifactServerName } from "./artifactServerName";
import { ArtifactSettledTag } from "./ArtifactSettledParts";
import { openArtifactInWindow, useArtifactMiniWindows } from "./artifactWindowOpening";

/**
 * Shared cover/thumbnail and badge parts for the Artifacts home grid tiles and
 * thumbnail list rows (#362).
 */

/**
 * Cover or thumbnail visual: publish-check screenshot, publisher cover image,
 * Markdown excerpt, or kind-glyph placeholder inside a 16:10 frame.
 *
 * A tile's `corner` (its top-right group, ArtifactTile) is laid over a picture
 * or the placeholder, 6px from the top and right edges. On a Markdown excerpt
 * it floats at the start of the words instead (ArtifactCardExcerpt `corner`,
 * #proj-workspace:#424): the words wrap around it rather than run under it, at
 * the same place. `cornerHoverOnly`: what it holds shows only on hover or focus
 * (the open-in-new-window button alone), so it stays laid over the excerpt too:
 * room made for it on hover would move the words.
 */
export function ArtifactCoverPicture({ card, variant, corner, cornerHoverOnly = false, overlay }: {
  card: ArtifactCard;
  variant: "tile" | "thumbnail";
  corner?: ReactNode;
  cornerHoverOnly?: boolean;
  overlay?: ReactNode;
}) {
  const [picture, pictureRef] = useArtifactCardPicture(card);
  if (variant === "thumbnail") {
    return (
      <div
        ref={pictureRef}
        className="relative aspect-[16/10] w-[76px] shrink-0 overflow-hidden rounded-chip border border-line-hairline bg-fill-muted"
      >
        {picture?.src ? (
          <img
            src={picture.src}
            alt=""
            loading="lazy"
            decoding="async"
            className="block size-full object-cover object-top"
            data-testid="artifacts-row-cover"
            data-cover={picture.screenshot ? "screenshot" : "publisher"}
          />
        ) : picture?.excerpt ? (
          <div aria-hidden className="pointer-events-none h-[123px] w-[196px] origin-top-left scale-[0.3878]">
            <ArtifactCardExcerpt
              text={picture.excerpt}
              blocks={picture.excerptBlocks}
              fit="frame"
              testId="artifacts-row-excerpt"
            />
          </div>
        ) : (
          <div className="flex size-full items-center justify-center bg-fill-muted" data-testid="artifacts-row-placeholder">
            <span className="scale-75" aria-hidden><KindGlyph card={card} /></span>
          </div>
        )}
      </div>
    );
  }

  const cornerInWords = Boolean(picture?.excerpt) && !picture?.src && !cornerHoverOnly;
  return (
    <div ref={pictureRef} className="relative overflow-hidden">
      {picture?.src ? (
        <img
          src={picture.src}
          alt=""
          loading="lazy"
          decoding="async"
          className="block aspect-[16/10] w-full border-b border-line-hairline object-cover object-top"
          data-testid="artifacts-tile-cover"
          data-cover={picture.screenshot ? "screenshot" : "publisher"}
        />
      ) : picture?.excerpt ? (
        <ArtifactCardExcerpt
          text={picture.excerpt}
          blocks={picture.excerptBlocks}
          fit="frame"
          corner={cornerInWords ? corner : undefined}
          testId="artifacts-tile-excerpt"
        />
      ) : (
        <div
          className="flex aspect-[16/10] w-full items-center justify-center border-b border-line-hairline bg-fill-muted"
          data-testid="artifacts-tile-placeholder"
        >
          <span className="scale-150" aria-hidden><KindGlyph card={card} /></span>
        </div>
      )}
      {corner && !cornerInWords ? (
        <div className="pointer-events-none absolute top-1.5 right-1.5 z-raised" data-testid="artifacts-tile-corner">{corner}</div>
      ) : null}
      {overlay}
    </div>
  );
}

/**
 * Pink status pills for unread mentions and newer versions (comment counts live
 * in ArtifactCombinedCommentBadge instead).
 */
export function ArtifactNewsPills({ news }: { news: ArtifactNews }) {
  const { formatMessage } = useIntl();
  if (!news.mentioned && !news.newerVersion) return null;
  return (
    <>
      {news.mentioned ? (
        <Badge variant="accent" className="min-w-0 max-w-full" data-testid="artifact-card-mentioned">
          <span className="min-w-0 truncate">{formatMessage({ id: "artifacts.card.mentioned" })}</span>
        </Badge>
      ) : null}
      {news.newerVersion ? (
        <Badge variant="accent" className="min-w-0 max-w-full" data-testid="artifact-card-new-version">
          <span className="min-w-0 truncate">{formatMessage({ id: "artifacts.card.newVersion" })}</span>
        </Badge>
      ) : null}
    </>
  );
}

/**
 * Public-link badge shown ONLY when `card.home.kind === "public"`.
 * `onCover` backs the soft tint with `bg-layer-card` so dark mode stays opaque
 * over light page screenshots.
 */
export function ArtifactPublicBadge({ onCover = false }: { onCover?: boolean }) {
  const { formatMessage } = useIntl();
  const badge = (
    <Badge
      appearance="soft"
      variant="warning"
      className="shrink-0 text-warning-strong inset-ring inset-ring-warning-muted"
      data-testid="artifacts-public-badge"
    >
      <Globe aria-hidden />
      {formatMessage({ id: "artifacts.dashboard.publicBadge" })}
    </Badge>
  );
  return onCover ? (
    <span className="inline-flex rounded-chip bg-layer-card md:pointer-fine:rounded-sticker">{badge}</span>
  ) : badge;
}

/** Settled badge wrapper with opaque backing when placed over a cover image. */
export function ArtifactCoverSettledBadge({ card }: { card: ArtifactCard }) {
  if (!card.settled) return null;
  return (
    <span className="pointer-events-auto inline-flex rounded-chip bg-layer-card md:pointer-fine:rounded-sticker">
      <ArtifactSettledTag settled={card.settled} />
    </span>
  );
}

/**
 * In-place "Unfollowed" badge shown on a tile or row in "Relevant to me" (#386)
 * after the reader unfollows it, until the list reloads.
 */
export function ArtifactUnfollowedBadge({ onCover = false }: { onCover?: boolean }) {
  const { formatMessage } = useIntl();
  const badge = (
    <Badge
      appearance="outline"
      variant="muted"
      className="shrink-0"
      data-testid="artifact-unfollowed-tag"
    >
      {formatMessage({ id: "artifacts.follow.unfollowed" })}
    </Badge>
  );
  return onCover ? (
    <span className="inline-flex rounded-chip bg-layer-card md:pointer-fine:rounded-sticker">{badge}</span>
  ) : badge;
}

/**
 * Combined comment badge:
 * - muted `💬 N` when `commentCount > 0` and no new comments (`news.newComments === 0`)
 * - pink accent `💬 N · M new` when `news.newComments > 0`
 * - omitted when both are 0
 */
export function ArtifactCombinedCommentBadge({ commentCount, newComments, surface }: {
  commentCount: number;
  newComments: number;
  surface: "cover" | "inline";
}) {
  const { formatMessage } = useIntl();
  const total = Math.max(commentCount, newComments);
  if (total === 0) return null;

  if (newComments > 0) {
    return (
      <Badge
        variant="accent"
        aria-label={formatMessage({ id: "artifacts.dashboard.commentBadgeNewLabel" }, { total, newCount: newComments })}
        data-testid="artifacts-comment-count"
        data-new-comments={newComments}
      >
        <CommentIcon aria-hidden />
        {formatMessage({ id: "artifacts.dashboard.commentBadgeNew" }, { total, newCount: newComments })}
      </Badge>
    );
  }

  if (surface === "cover") {
    return (
      <span
        className="inline-flex h-5 items-center gap-1 rounded-sticker bg-layer-hud/80 px-1.5 font-mono text-mono-meta text-foreground-on-hud tabular-nums [&_svg]:size-3"
        aria-label={formatMessage({ id: "artifacts.card.comments" }, { count: total })}
        data-testid="artifacts-comment-count"
      >
        <CommentIcon aria-hidden />
        {total}
      </span>
    );
  }

  return (
    <MessageAttachmentSummary
      render={<MessageAttachmentCommentSummary />}
      className="mt-0 shrink-0 pr-0"
      aria-label={formatMessage({ id: "artifacts.card.comments" }, { count: total })}
      data-testid="artifacts-comment-count"
    >
      <CommentIcon aria-hidden />
      {total}
    </MessageAttachmentSummary>
  );
}

/** Inline `[Home icon] Home name` segment for tile and row meta lines. */
export function ArtifactHomeInline({ card, className = "", testId }: {
  card: ArtifactCard;
  className?: string;
  testId?: string;
}) {
  const { formatMessage } = useIntl();
  const server = useArtifactServerName();
  // A Lounge by its agent's name, never its reserved slug.
  const home = useLoungeNamedHome(card.home);
  const label = artifactScopeText(formatMessage, home, server);
  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1 text-foreground-muted [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-foreground-hint ${className}`.trim()}
      data-testid={testId}
    >
      {artifactHomeIcon(home)}
      <span className="truncate">{label}</span>
    </span>
  );
}

/**
 * Explicit "Open in new window" action shown on hover and `:focus-within` on Home
 * grid tiles and list rows ONLY when Desktop Artifact mini windows are enabled (#394).
 */
export function ArtifactOpenInNewWindowButton({ card, className = "" }: {
  card: ArtifactCard;
  className?: string;
}) {
  const { formatMessage } = useIntl();
  const miniWindows = useArtifactMiniWindows();
  const label = formatMessage({ id: "artifacts.card.openInNewWindow" });
  const handleClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    rememberArtifactCard(card);
    openArtifactInWindow(
      { id: card.id, version: null },
      { enabled: miniWindows, source: "all", from: event.currentTarget, title: card.title },
    );
  }, [card, miniWindows]);
  if (!miniWindows) return null;
  return (
    <span className={className || undefined}>
      <Tooltip content={label}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          onClick={handleClick}
          data-testid="artifacts-open-in-new-window"
        >
          <OpenInNewWindowIcon aria-hidden />
        </Button>
      </Tooltip>
    </span>
  );
}
