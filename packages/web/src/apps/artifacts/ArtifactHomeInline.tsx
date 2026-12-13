import { useIntl } from "react-intl";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { artifactHomeIcon, artifactScopeText } from "./artifactHomePresentation";
import { useLoungeNamedHome } from "./artifactHomeWords";
import { useArtifactServerName } from "./artifactServerName";

/**
 * Where an Artifact lives (info kind 6, raft-design products/raft-chat/artifact-in-lists.md): its home's icon and
 * name, `[#] growth`, `[lock] design`, `[globe] Anyone with the link`. Another server's public Artifact read as an
 * outsider says "From another server", naming no server. ArtifactMetaLine's `location` draws it, only in lists that
 * mix places (the home page, search, Linked from). `className` sets how narrow it may get (default `min-w-0`).
 */
export function ArtifactHomeInline({ card, className = "min-w-0", testId }: {
  card: Pick<ArtifactCard, "home" | "fromAnotherServer">;
  className?: string;
  testId?: string;
}) {
  const { formatMessage } = useIntl();
  const server = useArtifactServerName();
  // A Lounge by its agent's name, never its reserved slug.
  const home = useLoungeNamedHome(card.home);
  const label = home.kind === "public" && card.fromAnotherServer
    ? formatMessage({ id: "artifacts.scope.publicFromAnotherServer" })
    : artifactScopeText(formatMessage, home, server);
  return (
    <span
      className={`inline-flex items-center gap-1 [&_svg]:size-3 [&_svg]:shrink-0 ${className}`.trim()}
      data-testid={testId}
    >
      {artifactHomeIcon(home)}
      <span className="truncate">{label}</span>
    </span>
  );
}
