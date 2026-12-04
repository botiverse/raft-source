import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { ArtifactCard, ArtifactHome } from "@botiverse/raft-shared";

import { useToast } from "@botiverse/raft-ui";
import { hostMenuItems } from "../../embed";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { useOwnerWindow } from "../../utils/ownerDocument";
import { trackArtifactViewerAction } from "./artifactAnalytics";
import { useLoungeNamedHome } from "./artifactHomeWords";
import { artifactUrl } from "./artifactLinks";
import { requestArtifactHostAction } from "./artifactPageOpening";
import { artifactAudience } from "./ArtifactScopeLabel";
import { useArtifactServerName } from "./artifactServerName";

const PUBLIC_FALLBACK_HOME: ArtifactHome = { kind: "public" };

/**
 * Copies the Artifact's address (this deployment's origin; `/v/<n>` only when pinned) immediately in one click and
 * states who can open it in the toast (#proj-workspace:#375: "Link copied · {audience} can open" when restricted,
 * plain "Link copied." when public). Used by the standalone/mini-window header's Copy link button, ⋯'s Copy link, and
 * home/message card context menus.
 */
export function useCopyArtifactLink(
  card: Pick<ArtifactCard, "id" | "pinned" | "version"> & Partial<Pick<ArtifactCard, "home" | "fromAnotherServer">>,
  surface: "viewer" | "page",
): () => void {
  const { formatMessage } = useIntl();
  const toast = useToast();
  const view = useOwnerWindow();
  const server = useArtifactServerName();
  const namedHome = useLoungeNamedHome(card.home ?? PUBLIC_FALLBACK_HOME);
  const hasRestrictedHome = card.home !== undefined && namedHome.kind !== "public";
  // Built from the id, never taken from the payload.
  const url = artifactUrl(card.id, card.pinned ? card.version : null);
  return useCallback(() => {
    trackArtifactViewerAction("copy_link");
    if (surface === "page" && hostMenuItems().includes("copy-link")) {
      requestArtifactHostAction("copy-link");
      return;
    }
    const message = hasRestrictedHome
      ? formatMessage({ id: "artifacts.menu.linkCopiedAudience" }, { audience: artifactAudience(formatMessage, namedHome, server) })
      : formatMessage({ id: "artifacts.menu.linkCopied" });
    void copyTextToClipboard(url, undefined, { view }).then(
      () => toast.success(message),
      () => toast.warning(formatMessage({ id: "artifacts.frame.copyFailed" })),
    );
  }, [url, surface, hasRestrictedHome, namedHome, server, formatMessage, toast, view]);
}

/**
 * Copies the Artifact's address from inside the Share panel (#proj-workspace:#375): no success toast is shown because
 * the panel stays open and turns its own row into "Copied ✓" for 1.5s. A browser-blocked write still warns.
 */
export function useCopyArtifactLinkInPanel(
  card: Pick<ArtifactCard, "id" | "pinned" | "version">,
  surface: "viewer" | "page",
): () => Promise<boolean> {
  const { formatMessage } = useIntl();
  const toast = useToast();
  const view = useOwnerWindow();
  const url = artifactUrl(card.id, card.pinned ? card.version : null);
  return useCallback(async () => {
    trackArtifactViewerAction("copy_link");
    if (surface === "page" && hostMenuItems().includes("copy-link")) {
      requestArtifactHostAction("copy-link");
      return true;
    }
    try {
      await copyTextToClipboard(url, undefined, { view });
      return true;
    } catch {
      toast.warning(formatMessage({ id: "artifacts.frame.copyFailed" }));
      return false;
    }
  }, [url, surface, formatMessage, toast, view]);
}
