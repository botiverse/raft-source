import AvatarSlot from "../ui/AvatarSlot";
import { useQuoteAuthorAvatar, useQuoteChipLeading } from "./quoteChipModel";
import type { QuoteAuthorType } from "./quoteChipModel";

export interface QuoteChipContentProps {
  messageId: string;
  authorName: string;
  authorType: QuoteAuthorType;
  /** The excerpt line, already through `quoteChipExcerpt` ("…" for a passage). */
  excerpt: string;
}

function QuoteChipAuthorAvatar({ messageId, authorName, authorType }: Pick<QuoteChipContentProps, "messageId" | "authorName" | "authorType">) {
  const avatar = useQuoteAuthorAvatar(messageId, authorName, authorType);
  // Not sure who it is (no match, or two with that name): no avatar rather than a guess.
  if (!avatar) return null;
  // preview-mini: raft-ui Avatar `3xs` (14px), its step for inline preview chips; the scale has no 16px.
  return (
    <span aria-hidden="true" className="flex shrink-0" data-quote-chip-avatar="">
      <AvatarSlot
        context="preview-mini"
        type={avatar.type}
        agentAvatarUrl={avatar.url}
        humanAvatarUrl={avatar.url}
        appAvatarUrl={avatar.url}
        appInitials={authorName}
      />
    </span>
  );
}

/**
 * The inside of a quote chip: the author's avatar (when the chip leads with
 * one and the author is certain), the author in semibold, and the one-line
 * excerpt, truncated. The same parts in the composer and in a sent message;
 * the caller owns the control around it and anything trailing.
 */
export function QuoteChipContent({ messageId, authorName, authorType, excerpt }: QuoteChipContentProps) {
  const leading = useQuoteChipLeading();
  return (
    <>
      {leading === "avatar" ? (
        <QuoteChipAuthorAvatar messageId={messageId} authorName={authorName} authorType={authorType} />
      ) : null}
      <span className="max-w-36 shrink-0 truncate font-semibold text-foreground-muted" data-quote-chip-author="">
        {authorName}
      </span>
      <span className="min-w-0 truncate text-foreground-muted" data-quote-chip-excerpt="">
        {excerpt}
      </span>
    </>
  );
}
