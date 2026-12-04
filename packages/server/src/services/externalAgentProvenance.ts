import {
  formatAgentExternalSenderName,
  toAgentExternalSender,
  type AgentExternalSender,
  type AgentVisibleExternalMessageProvenance,
} from "@botiverse/raft-shared";

/** Old agent clients strictly validate this optional object and require actor_id. */
export function legacyAgentProvenance(
  provenance: AgentVisibleExternalMessageProvenance,
  identityKind: "provider_actor" | "anonymous" | null | undefined,
): AgentVisibleExternalMessageProvenance | undefined {
  if (identityKind === "anonymous") return undefined;
  if (!provenance.actor_id.trim()) throw new Error("External provider actor is missing its identity");
  return provenance;
}

/**
 * Who an agent reads as the author of a message that is not a Raft account's
 * (docs/development/third-party-rendering.md, "An author that is not a Raft
 * account"): `name` is `+<source>:<display name>` (`+slack:Cindy Z`), which no
 * Raft handle can equal (`+` cannot start one), and `external_sender` is the
 * structured form renderers print as `slack:"Cindy Z"`. The display name is the
 * other service's free text, so it never reaches an agent as a sender name on
 * its own. People still read the stored display name (the enriched row).
 */
export function toAgentVisibleExternalSender(author: { provider: string; displayName: string }): {
  name: string;
  external_sender: AgentExternalSender;
} {
  const externalSender = toAgentExternalSender(author.provider, author.displayName);
  return { name: formatAgentExternalSenderName(externalSender), external_sender: externalSender };
}
