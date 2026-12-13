import { MessageEmbed, MessageEmbedHeader } from "@botiverse/raft-ui";
import type { ArtifactKind } from "@botiverse/raft-shared";

import { ARTIFACT_TITLE_CLASS } from "./artifactCardClasses";
import { ArtifactTitleLine } from "./ArtifactTitleLine";

/**
 * What "Send to conversation" on the public page is about to send
 * (#proj-workspace:#128): the Artifact's type and title as the card says them
 * (ArtifactTitleLine), and the link that is the message's text (the
 * conversation draws it as the Artifact's card). No version: the link is to
 * the latest, which says nothing about its version (#proj-mobile:#440). The
 * public page has the public view only, not a card, so this is the card's
 * frame (raft-ui MessageEmbed) with what it has. Not a way in: nothing on it
 * opens or takes focus, as the Forward dialog's preview of a card.
 */
export function PublicArtifactSendPreview({ title, kind, link }: { title: string; kind: ArtifactKind; link: string }) {
  return (
    <MessageEmbed size="item" data-testid="public-artifact-send-preview">
      <MessageEmbedHeader className="grid min-w-0 gap-1">
        <ArtifactTitleLine kind={kind} title={<p className={ARTIFACT_TITLE_CLASS}>{title}</p>} />
        <p className="truncate font-mono text-mono-meta text-foreground-hint" data-testid="public-artifact-send-link">{link}</p>
      </MessageEmbedHeader>
    </MessageEmbed>
  );
}
