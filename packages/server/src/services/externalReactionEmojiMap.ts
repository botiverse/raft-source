import { slackEmojiByName, slackEmojiByUnicode, type SlackEmoji } from "./slackEmojiCatalog";

export const EXTERNAL_REACTION_MAPPING_REVISION = 2;

export type ExternalReactionMapping = Readonly<{
  canonicalEmoji: string;
  providerReactionKey: string;
  mappingRevision: typeof EXTERNAL_REACTION_MAPPING_REVISION;
}>;

function asReaction(entry: SlackEmoji | undefined): ExternalReactionMapping | null {
  return entry ? {
    canonicalEmoji: entry.emoji,
    providerReactionKey: entry.slackName,
    mappingRevision: EXTERNAL_REACTION_MAPPING_REVISION,
  } : null;
}

export function externalReactionToSlack(canonicalEmoji: string): ExternalReactionMapping | null {
  return asReaction(slackEmojiByUnicode(canonicalEmoji));
}

export function externalReactionFromSlack(providerReactionKey: string): ExternalReactionMapping | null {
  return asReaction(slackEmojiByName(providerReactionKey));
}
