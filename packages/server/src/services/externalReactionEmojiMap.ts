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

/**
 * #botiverse-raft-IM-bridge:#81 ③: Feishu reactions are a fixed set of named stickers (`emoji_type`, about 180 of
 * them), not Unicode. Only the ones whose picture plainly is one Unicode emoji are listed here, one-to-one (each by its
 * Slack short name, so the Unicode form is the same one the emoji catalog gives Raft reactions). Anything else (most
 * of Feishu's own faces, status stickers, skin tones on the Raft side) is not synced either way.
 */
const FEISHU_EMOJI_TYPES: ReadonlyArray<readonly [feishuEmojiType: string, slackName: string]> = [
  ["THUMBSUP", "+1"], ["ThumbsDown", "-1"], ["OK", "ok_hand"], ["MUSCLE", "muscle"], ["APPLAUSE", "clap"],
  ["WAVE", "wave"], ["Shrug", "shrug"], ["FACEPALM", "face_palm"], ["LIPS", "lips"],
  ["SMILE", "slightly_smiling_face"], ["BeamingFace", "grin"], ["WINK", "wink"], ["TONGUE", "stuck_out_tongue"],
  ["KISS", "kissing_heart"], ["DROOL", "drooling_face"], ["MONEY", "money_mouth_face"], ["HUG", "hugging_face"],
  ["THINKING", "thinking_face"], ["SHHH", "shushing_face"], ["CRY", "cry"], ["SOB", "sob"], ["ANGRY", "angry"],
  ["ColdSweat", "cold_sweat"], ["SLEEP", "sleeping"], ["YAWN", "yawning_face"], ["PUKE", "face_vomiting"],
  ["Partying", "partying_face"], ["ClownFace", "clown_face"], ["FullMoonFace", "full_moon_with_face"],
  ["SKULL", "skull"], ["POOP", "hankey"],
  ["HEART", "heart"], ["HEARTBROKEN", "broken_heart"], ["ROSE", "rose"], ["PARTY", "tada"], ["FIREWORKS", "fireworks"],
  ["FIRECRACKER", "firecracker"], ["REDPACKET", "red_envelope"], ["GIFT", "gift"], ["CAKE", "birthday"],
  ["BEER", "beer"], ["Coffee", "coffee"], ["BubbleTea", "bubble_tea"], ["Lemon", "lemon"], ["Pepper", "hot_pepper"],
  ["CUCUMBER", "cucumber"], ["Drumstick", "poultry_leg"], ["Mooncake", "moon_cake"], ["Pumpkin", "jack_o_lantern"],
  ["XmasTree", "christmas_tree"], ["BEAR", "bear"], ["BULL", "ox"], ["GeneralSun", "sunny"],
  ["Fire", "fire"], ["BOMB", "bomb"], ["Trophy", "trophy"], ["Hundred", "100"], ["CheckMark", "white_check_mark"],
  ["CrossMark", "x"], ["Pin", "pushpin"], ["Alarm", "alarm_clock"], ["Loudspeaker", "loudspeaker"],
  ["Music", "musical_note"], ["HEADSET", "headphones"], ["TV", "tv"], ["Movie", "clapper"], ["Soccer", "soccer"],
  ["Basketball", "basketball"],
];

const feishuByType = new Map<string, ExternalReactionMapping>();
const feishuByUnicode = new Map<string, ExternalReactionMapping>();
for (const [emojiType, slackName] of FEISHU_EMOJI_TYPES) {
  const entry = slackEmojiByName(slackName);
  if (!entry) throw new Error(`Feishu reaction ${emojiType} names no emoji`);
  if (feishuByType.has(emojiType) || feishuByUnicode.has(entry.emoji)) throw new Error(`Feishu reaction ${emojiType} is listed twice`);
  const mapping: ExternalReactionMapping = { canonicalEmoji: entry.emoji, providerReactionKey: emojiType, mappingRevision: EXTERNAL_REACTION_MAPPING_REVISION };
  feishuByType.set(emojiType, mapping);
  feishuByUnicode.set(entry.emoji, mapping);
}

/** The Feishu `emoji_type` a Raft reaction is sent as; null when Feishu has no sticker that is plainly it. */
export function externalReactionToFeishu(canonicalEmoji: string): ExternalReactionMapping | null {
  return feishuByUnicode.get(canonicalEmoji) ?? null;
}

/** The Raft reaction a Feishu `emoji_type` is; null for the stickers that are not synced. */
export function externalReactionFromFeishu(emojiType: string): ExternalReactionMapping | null {
  return feishuByType.get(emojiType) ?? null;
}
