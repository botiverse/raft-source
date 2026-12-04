import emojiData from "emoji-datasource/emoji.json" with { type: "json" };

interface EmojiDefinition {
  unified: string;
  short_name: string;
  short_names: readonly string[];
  skin_variations?: Record<string, { unified: string }>;
}

export interface SlackEmoji {
  readonly emoji: string;
  readonly slackName: string;
}

const byName = new Map<string, SlackEmoji>();
const byUnicode = new Map<string, SlackEmoji>();
// Revision 1 used these names in persisted reactions and pending Slack commands.
const existingNames: ReadonlyMap<string, string> = new Map([["+1", "thumbsup"], ["-1", "thumbsdown"]]);

function addVariant(definition: EmojiDefinition, unified: string, toneSuffix: string): void {
  const emoji = String.fromCodePoint(...unified.split("-").map((point) => Number.parseInt(point, 16)));
  const name = existingNames.get(definition.short_name) ?? definition.short_name;
  const entry = { emoji, slackName: name + toneSuffix };
  byUnicode.set(emoji, entry);
  for (const alias of definition.short_names) byName.set(alias + toneSuffix, entry);
}

for (const definition of emojiData as readonly EmojiDefinition[]) {
  addVariant(definition, definition.unified, "");
  for (const [tones, variant] of Object.entries(definition.skin_variations ?? {})) {
    const suffix = tones.split("-").map((tone) => `::skin-tone-${Number.parseInt(tone, 16) - 0x1f3fb + 2}`).join("");
    addVariant(definition, variant.unified, suffix);
  }
}

export function slackEmojiByName(name: string): SlackEmoji | undefined {
  return byName.get(name);
}

export function slackEmojiByUnicode(emoji: string): SlackEmoji | undefined {
  return byUnicode.get(emoji);
}
