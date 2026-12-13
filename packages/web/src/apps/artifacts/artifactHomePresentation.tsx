import type { ReactNode } from "react";
import type { IntlShape } from "react-intl";
import { Globe, Hash, Users } from "lucide-react";
import { DirectMessageIcon, PrivateIcon } from "@botiverse/ricons";
import type { ArtifactHome } from "@botiverse/raft-shared";

import AvatarSlot from "../../components/ui/AvatarSlot";
import { useServerStore } from "../../store/serverStore";
import { conversationName, homeConversationLabel, isLoungeHome } from "./artifactHomeWords";
import type { ArtifactServerName } from "./artifactServerName";
import { HostLoungeIcon, renderHostConversationIcon } from "./artifactShareHost";

function ServerHomeIcon({ size = "inline" }: { size?: "inline" | "item" }) {
  const server = useServerStore((s) => s.current);
  if (!server) return <Users aria-hidden />;
  const initial = (server.name ?? "").trim().slice(0, 1).toUpperCase() || "S";
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 items-center">
      <AvatarSlot
        context={size === "item" ? "choice-row" : "picker-trigger"}
        type="server"
        serverAvatarUrl={server.avatarUrl}
        serverInitial={initial}
      />
    </span>
  );
}

/** Crisp 12px-friendly SVG glyph representing an Artifact's home scope on chips and badges. */
export function artifactHomeIcon(home: ArtifactHome): ReactNode {
  if (home.kind === "server") return <Users aria-hidden />;
  if (home.kind === "public") return <Globe aria-hidden />;
  // A Lounge (loungeNamedHome) by the Lounge's glyph, not a #.
  if (isLoungeHome(home)) return <HostLoungeIcon aria-hidden />;
  const type = home.conversation.type;
  if (type === "private") return <PrivateIcon aria-hidden />;
  if (type === "dm") return <DirectMessageIcon aria-hidden />;
  return <Hash aria-hidden />;
}

/**
 * Identity-aware scope icon used exclusively inside the Share button and Share menu (`Who can open` Select and
 * read-only row, #proj-workspace:#375): server avatar, public globe, Lounge glyph, channel kind, or DM peer avatar.
 */
export function artifactShareScopeIcon(home: ArtifactHome, size: "inline" | "item" = "inline"): ReactNode {
  if (home.kind === "server") return <ServerHomeIcon size={size} />;
  if (home.kind === "public") return <Globe aria-hidden />;
  if (isLoungeHome(home)) return <HostLoungeIcon aria-hidden />;
  return renderHostConversationIcon({
    conversationId: home.conversation.id,
    type: home.conversation.type,
    size,
  });
}

/** The home label words: the server, "Anyone with the link", or the conversation's bare name. */
export function artifactScopeText(formatMessage: IntlShape["formatMessage"], home: ArtifactHome, server: ArtifactServerName): string {
  return home.kind === "server"
    ? formatMessage({ id: "artifacts.scope.server" }, server)
    : home.kind === "public"
      ? formatMessage({ id: "artifacts.scope.public" })
      : home.conversation.type === "joint" && home.conversation.name === ""
        ? homeConversationLabel(formatMessage, home.conversation)
        : conversationName(home.conversation);
}
