import type { ReactNode } from "react";
import { FilePreviewBadge, messageCard } from "@botiverse/raft-ui";
import { ArtifactIcon } from "@botiverse/ricons";
import type { ArtifactKind } from "@botiverse/raft-shared";

import { ARTIFACT_KIND_BADGE } from "./artifactFacts";

/**
 * An Artifact's identity, said once (#proj-mobile:#440; info kind 1, kind and title): its type, then its title, then
 * what the place adds after the title (`children` beyond the title: the Settled tag; what is new to the reader is not
 * here but in the meta line, ArtifactMetaLine), and `end` at the row's end (the message card's ↗).
 *
 * The type is the chip for a type in a line of text (FilePreviewBadge `inline`) with the label the 40px tile had
 * (ARTIFACT_KIND_BADGE: MD, HTML, CSV, ...): it helps decide whether to open it (artin, 2026-11-28). A kind without a
 * label, and an Artifact whose kind isn't known (`kind` null: a deleted one), keep the 16px Artifact icon. Either is
 * centred on the title's first line, so the row is no taller than the title.
 *
 * The title itself is the caller's (`title`): a link, or text where nothing opens, with ARTIFACT_TITLE_CLASS.
 * What follows the title wraps under it before the title gets narrower than 8rem (Kirby, #12873).
 */
export function ArtifactTitleLine({ kind, title, children, end, className }: {
  kind: ArtifactKind | null;
  title: ReactNode;
  children?: ReactNode;
  end?: ReactNode;
  className?: string;
}) {
  const { heading } = messageCard();
  const badge = kind ? ARTIFACT_KIND_BADGE[kind] : null;
  return (
    <div className={`flex min-w-0 items-start gap-2 ${className ?? ""}`}>
      <span className={heading({ className: "flex h-[1lh] shrink-0 items-center" })}>
        {badge ? (
          <FilePreviewBadge placement="inline" data-testid="artifact-card-type">{badge}</FilePreviewBadge>
        ) : (
          <ArtifactIcon aria-hidden className="size-4 shrink-0" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-1.5 gap-y-1">
        {title}
        {children}
      </div>
      {end}
    </div>
  );
}

