import { useCallback } from "react";
import type { ReactNode } from "react";

import { ArtifactBacklinksChip } from "./ArtifactBacklinks";
import { ArtifactMetaRow } from "./ArtifactMetaRow";
import ArtifactOriginLink from "./ArtifactOriginLink";
import { ArtifactPresence } from "./ArtifactPresence";
import { useArtifactSurface } from "./ArtifactSurface";
import { ArtifactVersionTag } from "./ArtifactVersionHistory";
import { ArtifactSettledTag } from "./ArtifactSettledParts";
import { useArtifactBacklinksHere } from "./useArtifactBacklinks";

/**
 * Shared header status and legacy host-shell toolbar parts (ArtifactSurface):
 * - `ArtifactSurfaceVersionTag`: the version tag beside the one-line head's title (`ArtifactDetailsTitle`), followed by
 *   Settled (#334) and, on desktop or `hostHead` split-pane, "Linked from N" (#336 step 2).
 * - `ArtifactSurfaceMeta`: used by legacy `hostShell` embeds without `hostMenu` (`!ownBar`), where the native shell
 *   draws the title bar above and the web toolbar row shows the original message and presence.
 */
export function ArtifactSurfaceVersionTag({ tag: ownTag, oneLineHead = false }: {
  /** In place of the version tag (an object window's, which opens the details: ArtifactDetailsVersion). */
  tag?: ReactNode;
  /** One-line host-shell head (`hostHead=<px>`): show backlinks beside the tag while sheets stay phone-style. */
  oneLineHead?: boolean;
} = {}) {
  const { data, phone, talkBar, pickVersion, setVersionsOpen } = useArtifactSurface();
  const openVersions = useCallback(() => setVersionsOpen(true), [setVersionsOpen]);
  const tag = ownTag ?? <ArtifactVersionTag data={data} phone={phone} onPick={pickVersion} onOpenSheet={openVersions} />;
  // On phone talk-bar layout (#proj-mobile:#366), head stays at 5 controls: Settled and Linked from live in Details.
  const linked = useArtifactBacklinksHere() !== null && (!talkBar && (!phone || oneLineHead));
  const settled = talkBar && !oneLineHead ? null : data.card.settled;
  if (!settled && !linked) return tag;
  return (
    <span className="flex min-w-0 items-center gap-1" data-testid="artifact-head-status">
      {tag}
      {settled ? <ArtifactSettledTag settled={settled} /> : null}
      {linked ? <ArtifactBacklinksChip /> : null}
    </span>
  );
}

/**
 * Legacy `hostShell` toolbar meta row (`!ownBar`): original message link and presence beside the actions.
 */
export function ArtifactSurfaceMeta({ replace = false, onOpened, testId }: {
  /** Opening the original message replaces this history entry. */
  replace?: boolean;
  /** After the original message opened (the side card closes where it covers its channel). */
  onOpened?: () => void;
  testId?: string;
}) {
  const { data, presence, phone } = useArtifactSurface();
  return (
    <ArtifactMetaRow
      testId={testId}
      text={<ArtifactOriginLink origin={data.origin} replace={replace} onOpened={onOpened} />}
      readers={<ArtifactPresence presence={presence} facesOnly={phone} />}
    />
  );
}
