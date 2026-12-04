import type { IntlShape } from "react-intl";
import type { ArtifactCommentAnchor } from "@botiverse/raft-shared";

import { anchorLabel, anchorQuote } from "./ArtifactActorParts";

/** Single-line collapsed text for a phone selection quote strip (#proj-workspace:#460). */
export function selectionQuoteText(anchor: ArtifactCommentAnchor, intl: IntlShape): string | null {
  const raw = anchorQuote(anchor) ?? anchorLabel(anchor, intl);
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}
