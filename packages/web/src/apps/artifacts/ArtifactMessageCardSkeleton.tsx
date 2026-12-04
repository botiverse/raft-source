import { useIntl } from "react-intl";
import { MessageEmbed, MessageEmbedHeader, Skeleton } from "@botiverse/raft-ui";

/** While a reference resolves: a Skeleton in the card's shape. */
export function ArtifactMessageCardLoading() {
  const { formatMessage } = useIntl();
  return (
    <MessageEmbed size="item" aria-busy="true" aria-label={formatMessage({ id: "artifacts.card.loading" })}>
      <MessageEmbedHeader className="flex items-start gap-2.5">
        <Skeleton className="size-8 rounded-control" />
        <div className="grid flex-1 gap-2 pt-1">
          <Skeleton variant="line" className="w-3/5" />
          <Skeleton variant="line" className="w-4/5" />
        </div>
      </MessageEmbedHeader>
    </MessageEmbed>
  );
}
