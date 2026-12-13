import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import {
  Badge,
  SearchEntityResult,
  SearchEntityResultContent,
  SearchEntityResultSubtitle,
  SearchEntityResultHeader,
  SearchEntityResultIcon,
  SearchEntityResultLeading,
  SearchEntityResultTitle,
} from "@botiverse/raft-ui";
import type { ArtifactSearchHit as ArtifactSearchHitData } from "@botiverse/raft-shared";

import { artifactKindIcon } from "./ArtifactCardParts";
import { ArtifactHomeInline } from "./ArtifactHomeInline";

export interface ArtifactSearchHitProps {
  hit: ArtifactSearchHitData;
  /** The title with the query's hits marked: core search's marking, the same as every other result's. */
  highlight: (text: string) => ReactNode;
  /** The keyboard highlight (DS Search `selected`). */
  selected: boolean;
  onOpen: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

/**
 * One Artifact in the Artifacts group of core's search (`GET /api/search`):
 * the hit's card as a search row (raft-ui SearchEntityResult, as the places
 * and people above it): the kind's tile, the title with its hits marked, then
 * where it lives (the place part every list that mixes places draws,
 * ArtifactHomeInline): a hit is "the one I mean" by what it says and where it
 * lives, not by who wrote it or when (#proj-mobile:#440, raft-design
 * artifact-in-lists.md). Search reads titles only (server search.ts), so what
 * it says is the marked title; no other text matched to show.
 */
export function ArtifactSearchHit({ hit, highlight, selected, onOpen }: ArtifactSearchHitProps) {
  const intl = useIntl();
  const { card } = hit;
  // Its home conversation is archived (`home.conversation.archived`; absent: not archived, and from older servers).
  const homeArchived = card.home.kind === "conversation" && card.home.conversation.archived === true;
  // A deleted conversation's home has no name: no second line rather than an icon alone.
  const place = !(card.home.kind === "conversation" && !card.home.conversation.name);
  // The row is the button itself, a direct child of the section's list, with
  // the test id and the keyboard marker; a list cell draws no line between
  // rows (raft-design patterns/lists.md).
  return (
    <SearchEntityResult
      type="button"
      onClick={onOpen}
      selected={selected}
      data-testid="search-app-hit"
      data-artifact-id={card.id}
      data-active={selected ? "true" : undefined}
    >
      <SearchEntityResultLeading>
        <SearchEntityResultIcon>{artifactKindIcon(card.kind)}</SearchEntityResultIcon>
      </SearchEntityResultLeading>
      <SearchEntityResultContent>
        <SearchEntityResultHeader>
          <SearchEntityResultTitle className="truncate">{highlight(card.title)}</SearchEntityResultTitle>
          {homeArchived ? (
            <Badge appearance="soft" variant="muted" data-testid="search-app-hit-archived">{intl.formatMessage({ id: "search.archived" })}</Badge>
          ) : null}
        </SearchEntityResultHeader>
        {place ? (
          <SearchEntityResultSubtitle className="flex min-w-0" data-testid="search-app-hit-line">
            <ArtifactHomeInline card={card} className="min-w-0" testId="search-app-hit-place" />
          </SearchEntityResultSubtitle>
        ) : null}
      </SearchEntityResultContent>
    </SearchEntityResult>
  );
}
