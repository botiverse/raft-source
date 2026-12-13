import { useIntl } from "react-intl";
import { FileText } from "lucide-react";
import { PreviewCardTitle, Text } from "@botiverse/raft-ui";
import { PreviewCardBody, PreviewCardMeta } from "@botiverse/raft-ui/wip";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { ARTIFACT_KIND_BADGE, formatArtifactFacts, formatArtifactUpdated, formatArtifactVersionBehind } from "./artifactFacts";
import { excerptWithoutTitle } from "./artifactExcerptTitle";

/**
 * What an Artifact link in a message's text shows inside core's link chip
 * (components/message/AppLinkChip.tsx, ObjectLinkChip: the same chip, hover
 * card and footer as an App link, the footer naming the app alone), from the
 * message's one link-card read: the app's name for the footer and the hover
 * card's body (the chip's mark is `artifactKindIcon`, ArtifactCardParts), drawn with raft-ui's item card parts as
 * an App's card is (DS PreviewCard › Item card).
 */

/** The app's name, as the hover card's footer names whose link it is. */
export function useArtifactsAppName(): string {
  return useIntl().formatMessage({ id: "artifacts.dashboard.title" });
}

/**
 * The hover card's body, in an App item card's order: the title; the details
 * row (PreviewCardMeta, which wraps when out of room): the file type the
 * card's glyph names, the version only when the link is to an older one
 * ("v3 · latest v5", formatArtifactVersionBehind, as every Artifact's details
 * say it: the latest says nothing, #proj-mobile:#440), the card's own fact line
 * (formatArtifactFacts, as the card under the message says it, which
 * never names the kind: F37), each its own segment; not where it lives, as
 * the card under a message doesn't say it (the message around the link says
 * why it is there; raft-design artifact-in-lists.md); then who updated it
 * and when; then the card's description, or the start of its text without a
 * leading title heading (excerptWithoutTitle: the title is just above). No
 * state Badge: an Artifact has no state, and the card's parts stay neutral.
 *
 * Grey only where it is the card's own: the details and the time are
 * secondary data, so they take PreviewCardMeta's ink (the time in the mono
 * notes size); the description is the item's own words, so it reads in ink.
 * No `Text variant="muted"`: that is for helper text, and this card has none.
 */
export function ArtifactLinkPreview({ card }: { card: ArtifactCard }) {
  const intl = useIntl();
  const segments = [
    { part: "type", text: ARTIFACT_KIND_BADGE[card.kind] },
    { part: "version", text: formatArtifactVersionBehind(card, intl.formatMessage) },
    { part: "facts", text: formatArtifactFacts(card.kind, card.facts, intl) },
  ].filter((segment): segment is { part: string; text: string } => !!segment.text);
  const description = card.description
    ?? (card.preview.kind === "excerpt" ? excerptWithoutTitle(card.preview.text, card.preview.blocks, card.title)?.text.trim() || null : null);
  return (
    <PreviewCardBody>
      <PreviewCardTitle>{card.title}</PreviewCardTitle>
      <PreviewCardMeta data-artifact-link-meta="">
        <p className={`m-0 ${WRAP}`} data-artifact-link-details="">
          {segments.map((segment, index) => (
            <span key={segment.part}>
              {index > 0 ? " · " : null}
              <span {...{ [`data-artifact-link-${segment.part}`]: "" }}>{segment.text}</span>
            </span>
          ))}
        </p>
        <Text.Mono size="meta" className={WRAP} data-artifact-link-updated="">{formatArtifactUpdated(card, intl)}</Text.Mono>
      </PreviewCardMeta>
      {description ? (
        <Text.Sans size="small" variant="default" className={`line-clamp-2 whitespace-pre-wrap ${WRAP}`} data-artifact-link-description="">
          {description}
        </Text.Sans>
      ) : null}
    </PreviewCardBody>
  );
}

/**
 * The hover card's body for an Artifact link this viewer can't read (a
 * profile description's chip: unavailable, or its read failed): the card's
 * place and the Artifact's mark, and what to do. Never its title, or anything
 * else of the Artifact the viewer may not read; the address is the
 * description's own public text, left out only to keep the card to the hint.
 * The step is asking whoever shared it: the viewer's own "can't open" state
 * doesn't say why, so the hint doesn't send the reader there for a reason.
 */
export function ArtifactUnavailableLinkPreview() {
  const { formatMessage } = useIntl();
  return (
    <PreviewCardBody>
      <div className="flex min-w-0 items-start gap-2" data-artifact-link-unavailable="">
        <FileText aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground-muted" />
        <Text.Sans size="small" variant="default" className={WRAP}>
          {formatMessage({ id: "artifacts.chip.descriptionUnavailableHint" })}
        </Text.Sans>
      </div>
    </PreviewCardBody>
  );
}

// The details row wraps (DS PreviewCardMeta); a long channel name breaks rather than overflow.
const WRAP = "min-w-0 break-words [overflow-wrap:anywhere]";
