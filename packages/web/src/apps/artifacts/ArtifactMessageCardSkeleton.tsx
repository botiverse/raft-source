import { useIntl } from "react-intl";
import { MessageEmbed, Skeleton, messageCard } from "@botiverse/raft-ui";

import { ArtifactCardCoverPending } from "./ArtifactCardCover";

/**
 * While a reference resolves: a Skeleton in the card's shape, so the card doesn't move when it loads
 * (#proj-mobile:#440). The title row and the meta line are as tall as the loaded card's (ArtifactTitleLine: the chip's
 * 14px in a line of the title's height; ArtifactMetaLine: one line of the meta line's height), and between them the
 * picture's empty box, the same one the loaded card keeps until its screenshot is read (ArtifactCardCoverPending). A
 * card with no picture is then shorter than its placeholder, once; the likelier card with one doesn't move.
 */
export function ArtifactMessageCardLoading() {
  const { formatMessage } = useIntl();
  const { heading, metaLine } = messageCard();
  return (
    <MessageEmbed size="item" aria-busy="true" aria-label={formatMessage({ id: "artifacts.card.loading" })}>
      <div className="flex items-start gap-2 px-3 pt-3" data-testid="artifact-card-loading-title">
        <span className={heading({ className: "flex h-[1lh] shrink-0 items-center" })}>
          <Skeleton className="h-3.5 w-7 rounded-sticker" />
        </span>
        <span className={heading({ className: "flex h-[1lh] w-3/5 items-center" })}>
          <Skeleton variant="line" className="w-full" />
        </span>
      </div>
      <ArtifactCardCoverPending data-testid="artifact-card-loading-cover" />
      <div className="px-3 pt-2 pb-3" data-testid="artifact-card-loading-meta">
        <div className={metaLine({ className: "h-[1lh]" })}>
          <Skeleton variant="line" className="w-2/5" />
        </div>
      </div>
    </MessageEmbed>
  );
}
