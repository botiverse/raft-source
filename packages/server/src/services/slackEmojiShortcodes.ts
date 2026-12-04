import { slackEmojiByName } from "./slackEmojiCatalog";

// Code, URLs and Slack angle-bracket tokens are literal contexts. Only the
// shortcode alternative captures; unknown/custom names retain their source.
// Scheme matching ignores case; map lookup keeps emoji names case-sensitive.
// Consume a complete tone chain so an unsupported/escaped chain stays literal.
const TOKENS = /```[\s\S]*?(?:```|$)|`[^`\r\n]*(?:`|(?=\r?\n)|$)|<[^>\r\n]*>|https?:\/\/[^\s<>`]+|\\:[a-zA-Z0-9_+\-]+:(?::skin-tone-\d+:)*|(:[a-zA-Z0-9_+\-]+:(?::skin-tone-\d+:)*)/giu;

export function renderSlackEmojiShortcodes(content: string): string {
  const rendered = content.replace(TOKENS, (token: string, shortcode: string | undefined) =>
    shortcode ? slackEmojiByName(shortcode.slice(1, -1))?.emoji ?? token : token);
  // Short aliases for flags can expand UTF-8 bytes. Keep the original body if
  // conversion would exceed the existing message bound, never lose a message.
  return Buffer.byteLength(rendered, "utf8") <= 40_000 ? rendered : content;
}
