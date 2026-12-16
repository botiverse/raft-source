import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { CommentIcon } from "@botiverse/ricons";
import type { ArtifactCard } from "@botiverse/raft-shared";
import { messageCard } from "@botiverse/raft-ui";

import { formatRelativeTime } from "../../utils/relativeTime";
import { artifactAuthorText, useArtifactReaderId } from "./artifactAuthorText";
import { ArtifactActorInlineLink } from "./ArtifactActorLink";
import { ArtifactHomeInline } from "./ArtifactHomeInline";
import { formatArtifactVersionBehind } from "./artifactFacts";
import { ArtifactCombinedCommentBadge, ArtifactNewsPills } from "./ArtifactCardBadges";

/** A newer version alone, for ArtifactNewsPills: its "Updated". */
const NEWER_VERSION_NEWS = { mentioned: false, newerVersion: true, newComments: 0 } as const;

/** The dot between two parts of an Artifact's details, hidden from assistive technology. */
function MetaDot() {
  return <span aria-hidden className="shrink-0">·</span>;
}

/**
 * An Artifact's one line of details (#proj-mobile:#440), the same part wherever an Artifact is a card or a row
 * (raft-design products/raft-chat/artifact-in-lists.md): who (info kind 3: the author, the reader's own as "You", a
 * personal assistant's "Ottie for you"), where it lives (kind 6, `location`: only a list that mixes places), when
 * (kind 3, `time`), the comment count (`comments`), then the version only when what is shown is behind (kind 7,
 * formatArtifactVersionBehind: "v2 · latest v4"; the latest says nothing about its version). Each place turns off what
 * doesn't answer its question; what is left is drawn alike everywhere. The place gives way first, then the author; the
 * rest keep their words. The comment count opens the comments (`onOpenComments`; without it, as on a preview, it does
 * nothing).
 *
 * `news`: what is new to the reader (kind 4), drawn here as the Artifacts home page draws it (ArtifactCardBadges), not
 * beside the title, where it took a line of its own and made a card with news taller (artin, 2026-11-28): new comments
 * turn the plain gray count into the accent "💬 5 · 2 new" (ArtifactCombinedCommentBadge), still the button that opens
 * them, and a newer version is the accent "Updated" (ArtifactNewsPills) right after the time. Neither is taller than the
 * line (a 20px badge on a 16px line: -my-0.5), so a card with news is as tall as one without.
 *
 * `time`: when, if not the last change (the home page's list sorted by when the reader opened it); `false`: no time
 * (a home tile, whose date group says it).
 */
export function ArtifactMetaLine({ card, readerId, location = false, time, comments = true, version = true, news, onOpenComments, interactive = true, className, testId = "artifact-card-meta" }: {
  card: ArtifactCard;
  /** What is new to the reader (the message card's unseenMarks); nothing when absent. */
  news?: { newerVersion: boolean; newComments: number };
  /** Who reads, for "You" (default: who is signed in). */
  readerId?: string | null;
  location?: boolean;
  time?: string | null | false;
  comments?: boolean;
  version?: boolean;
  onOpenComments?: (event: MouseEvent<HTMLButtonElement>) => void;
  /** False on non-interactive previews (Forward dialog) or inside an outer link/button row. */
  interactive?: boolean;
  className?: string;
  testId?: string;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const signedIn = useArtifactReaderId();
  const author = artifactAuthorText(card.author, readerId === undefined ? signedIn : readerId, formatMessage);
  const when = time === false ? null : formatRelativeTime(time ?? card.updatedAt, intl.locale);
  const behind = version ? formatArtifactVersionBehind(card, formatMessage) : null;
  // A deleted conversation's home has no name: no place rather than an icon alone.
  const place = location && !(card.home.kind === "conversation" && !card.home.conversation.name);
  const newerVersion = news?.newerVersion === true;
  const newComments = news?.newComments ?? 0;
  // One run of text, so a cut name ends at the ellipsis: a separate inline box for "for you" left the ellipsis after
  // "Ottie" and the rest of the room empty before the dot.
  const authorNode = (
    <>
      <ArtifactActorInlineLink
        actor={card.author}
        disabled={!interactive}
        className="relative z-raised"
        testId="artifact-meta-author-link"
      >
        {author.name}
      </ArtifactActorInlineLink>
      {author.behalf ? ` ${author.behalf}` : null}
    </>
  );
  return (
    <div className={messageCard().metaLine({ className })} data-testid={testId}>
      {place ? (
        // The place gives way first, down to its icon and an ellipsis (min-w-8); only then the author's name. The
        // author never shrinks (one sliver of shrinking already cuts a name to "Re…"); it is held instead to what
        // leaves the place that room beside it with the dot: this pair's width less 3rem. The pair alone gives way
        // on the line: the time and the counts keep their words.
        <span className="flex min-w-0 items-center gap-1.5" data-testid="artifact-meta-author-place">
          <span className="max-w-[calc(100%-3rem)] shrink-0 truncate" data-testid="artifact-meta-author">{authorNode}</span>
          <MetaDot />
          <ArtifactHomeInline card={card} className="min-w-8" testId="artifact-meta-location" />
        </span>
      ) : (
        <span className="min-w-0 truncate" data-testid="artifact-meta-author">{authorNode}</span>
      )}
      {when ? <><MetaDot /><span className="shrink-0" data-testid="artifact-meta-time">{when}</span></> : null}
      {newerVersion ? (
        <span className="-my-0.5 flex shrink-0" data-testid="artifact-meta-news-version">
          <ArtifactNewsPills news={NEWER_VERSION_NEWS} />
        </span>
      ) : null}
      {comments && card.commentCount > 0 ? (
        <>
          <MetaDot />
          {/* Over a card's stretched link: the count opens the Artifact on its comments; its focus ring is the app's fallback one (index.css). */}
          <button
            type="button"
            onClick={onOpenComments}
            className={`relative z-raised flex shrink-0 items-center gap-1 ${newComments > 0 ? "-my-0.5 rounded-chip" : "rounded-control"} [&_svg]:size-3.5`}
            aria-label={newComments > 0
              ? formatMessage({ id: "artifacts.dashboard.commentBadgeNewLabel" }, { total: card.commentCount, newCount: newComments })
              : formatMessage({ id: "artifacts.card.comments" }, { count: card.commentCount })}
            data-testid="artifact-card-comments"
            data-new-comments={newComments > 0 ? newComments : undefined}
          >
            {newComments > 0 ? (
              <ArtifactCombinedCommentBadge commentCount={card.commentCount} newComments={newComments} surface="inline" />
            ) : (
              <>
                <CommentIcon aria-hidden />
                {card.commentCount}
              </>
            )}
          </button>
        </>
      ) : null}
      {behind ? <><MetaDot /><span className="shrink-0" data-testid="artifact-card-version">{behind}</span></> : null}
    </div>
  );
}
