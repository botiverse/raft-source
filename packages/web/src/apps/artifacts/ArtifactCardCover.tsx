import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { MessageEmbedCover } from "@botiverse/raft-ui";

import { ARTIFACT_CARD_COVER_BOX_CLASS } from "./artifactCardClasses";

/**
 * The picture's place in a message Artifact card, said once so the loaded card and its loading placeholder
 * (ArtifactMessageCardLoading) can't drift apart: a frame that runs to the card's sides with no top or bottom
 * hairlines, around the picture's box (ARTIFACT_CARD_COVER_BOX_CLASS). The picture is the page's first screen cut
 * across its height, so its foot fades out over the short edge length (DS Spacing, Edges fade: a mask, so the card's own
 * colour shows through in either theme), as the text excerpt's foot does; its top is the page's top, not a cut.
 * The mask starts a stacking context, which would paint the picture over the title link's card-wide hit area
 * (`after:inset-0`) and swallow a click on the cover: the picture takes no pointer, so the click opens the card.
 * It is the card's cover (raft-ui MessageEmbedCover): opaque, it would hide the card's hover and press tier, so the
 * card lays the same tier over it (#proj-raft-ui:#348); inside the mask, the tier fades with the picture.
 */
export function ArtifactCardCoverFrame({ children }: { children: ReactNode }) {
  return <MessageEmbedCover className="pointer-events-none mt-2 mask-fade-b-edge">{children}</MessageEmbedCover>;
}

/** The empty box that keeps the picture's place: in the card until its picture is read, and in the loading placeholder. */
export function ArtifactCardCoverPending(props: Omit<ComponentPropsWithoutRef<"div">, "className">) {
  return <ArtifactCardCoverFrame><div {...props} className={`${ARTIFACT_CARD_COVER_BOX_CLASS} bg-fill-muted`} /></ArtifactCardCoverFrame>;
}
