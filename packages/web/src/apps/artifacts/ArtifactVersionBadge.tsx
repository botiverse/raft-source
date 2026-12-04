import { useIntl } from "react-intl";
import { Badge } from "@botiverse/raft-ui";

/**
 * The version tag: "v3". Given the latest of a card pinned to an older one, it says both, "v3 · latest v5"
 * (#proj-workspace:#250: the tag, not a sentence in the fact line, says the card isn't the latest).
 */
export function ArtifactVersionBadge({ version, latest }: { version: number; latest?: number }) {
  const { formatMessage } = useIntl();
  return (
    <Badge appearance="outline" variant="muted" className="shrink-0" data-testid="artifact-version-badge">
      {latest !== undefined && latest > version
        ? formatMessage({ id: "artifacts.card.versionBehind" }, { version, latest })
        : formatMessage({ id: "artifacts.card.version" }, { version })}
    </Badge>
  );
}
