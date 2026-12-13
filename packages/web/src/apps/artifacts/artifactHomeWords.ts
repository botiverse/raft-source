import { useMemo } from "react";
import type { IntlShape } from "react-intl";
import type { ArtifactHome } from "@botiverse/raft-shared";

import { useHostLoungeTitle } from "./artifactShareHost";
import type { ArtifactServerName } from "./artifactServerName";

type HomeConversation = Extract<ArtifactHome, { kind: "conversation" }>["conversation"];

/**
 * An agent's Lounge is named after its agent ("Kirby's Lounge"): `name` is
 * then that title, said as it is (no `#`). The server's name for a Lounge is
 * its reserved slug, never shown.
 */
type NamedConversation = { name: string; type: string; peerDisplayName?: string; lounge?: true };

/** The conversation a home may be a Lounge of: a channel's id; null for a DM or a home that is no conversation. */
export function homeConversationId(home: ArtifactHome): string | null {
  return home.kind === "conversation" && home.conversation.type !== "dm" ? home.conversation.id : null;
}

/** The home with a Lounge named by its title (`loungeTitle`, "{Name}'s Lounge"); any other home as it is. */
export function loungeNamedHome(home: ArtifactHome, loungeTitle: string | null): ArtifactHome {
  if (!loungeTitle || home.kind !== "conversation") return home;
  const conversation: HomeConversation & { lounge: true } = { ...home.conversation, name: loungeTitle, lounge: true };
  return { ...home, conversation };
}

/** Whether a home is an agent's Lounge (loungeNamedHome marked it). */
export function isLoungeHome(home: ArtifactHome): boolean {
  return home.kind === "conversation" && (home.conversation as NamedConversation).lounge === true;
}

/**
 * One home with a Lounge named after its agent, for a place that shows one
 * (a card's chip, a row, a hit). It reads only that conversation's title (a
 * string), so a store change elsewhere doesn't re-render every card.
 */
export function useLoungeNamedHome(home: ArtifactHome): ArtifactHome {
  const conversation = home.kind === "conversation" ? home.conversation : null;
  const loungeTitle = useHostLoungeTitle(homeConversationId(home), conversation?.name ?? null, conversation?.loungeAgent);
  return useMemo(() => loungeNamedHome(home, loungeTitle), [home, loungeTitle]);
}

/** Where an Artifact lives, in words: what its scope chip, the lists of cards and its links say of a home. */

/** "#proj-daemon-size", a DM by its peer ("Judith"), or the conversation's own name. */
export function conversationLabel(conversation: NamedConversation): string {
  if (conversation.type === "dm" || conversation.lounge) return conversationName(conversation);
  if (conversation.type === "channel" || conversation.type === "private") return `#${conversation.name}`;
  return conversation.name;
}

/**
 * conversationLabel where words can be localized: a joint the reader's server
 * has no copy of comes with no name (the server never names the joint's own
 * storage), and reads "Shared channel".
 */
export function homeConversationLabel(formatMessage: IntlShape["formatMessage"], conversation: HomeConversation): string {
  if (conversation.type === "joint" && conversation.name === "") return formatMessage({ id: "artifacts.scope.sharedChannel" });
  return conversationLabel(conversation);
}

/** A conversation by the name the sidebar shows: a DM by its peer's display name, else the handle; any other by its name. */
export function conversationName(conversation: NamedConversation): string {
  return conversation.peerDisplayName || conversation.name;
}

/**
 * Where it lives, in words: "#proj-daemon-size", "Direct message with cindyz",
 * "Everyone in Northwind Labs", "Anyone with the link". A bare "@cindyz" here
 * would read as the author. Another server's public Artifact read as an
 * outsider (the card's `fromAnotherServer`): "From another server", as its
 * chip says, naming no server (the chip's tooltip says who can see it). The lists' words (useArtifactHomeText)
 * and an icon-only chip's name.
 */
export function artifactHomeWords(formatMessage: IntlShape["formatMessage"], home: ArtifactHome, server: ArtifactServerName, fromAnotherServer = false): string {
  if (home.kind === "public" && fromAnotherServer) return formatMessage({ id: "artifacts.scope.publicFromAnotherServer" });
  if (home.kind !== "conversation") return formatMessage({ id: home.kind === "server" ? "artifacts.scope.server" : "artifacts.scope.public" }, server);
  if (home.conversation.type === "dm") return formatMessage({ id: "artifacts.dashboard.inDm" }, { name: conversationName(home.conversation) });
  return homeConversationLabel(formatMessage, home.conversation);
}
