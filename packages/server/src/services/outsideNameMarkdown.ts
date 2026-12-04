/**
 * Markdown and a name from another service (a Slack display name, a Slack
 * group's label): free text its owner chose, written into text a person reads
 * rendered (docs/development/third-party-rendering.md, "An author that is not
 * a Raft account"). The name is already cleaned
 * (normalizeAgentExternalSenderDisplayName: one line, no `@ # : + [ ]`).
 */

/**
 * The name with the characters that would restyle the text around it
 * backslash-escaped: `` ` * _ ~ < > | ``. The base of
 * outsideLabelAsMarkdownText (a bridged Slack body's label) and
 * outsideNameAsMarkdownText.
 */
export function escapeOutsideNameMarkdown(name: string): string {
  return name.replace(/[`*_~<>|]/gu, "\\$&");
}

// What the web's message renderer rewrites on the parsed text, after escapes
// and character references are resolved, so no escape in the name stops it:
// GFM links a bare `www.` + domain (mdast-util-gfm-autolink-literal's
// transform), and a backslash followed by `n` becomes a line break
// (repairGeneratedMarkdown). Neither looks inside code.
const REWRITTEN_AFTER_PARSE = /www\.|\\n/iu;

/**
 * A whole outside-name label a bridged Slack body writes for a name
 * (`+slack:bob`, `+slack:"Bob Smith"`; formatSlackOutsideName), as the body
 * stores it: escapeOutsideNameMarkdown's escapes plus `$` (math) and `&`
 * (character references), so the web shows the label's own characters. A
 * label holding `www.` or a backslash and `n` is written as one code span
 * instead (see REWRITTEN_AFTER_PARSE), with no character added. The label
 * starts with `+slack:`, so it never starts a list or a quote. What this
 * returns is the exact text the body holds, the label a picked member's
 * mention fact stores, and what the web finds at the fact's place.
 */
export function outsideLabelAsMarkdownText(label: string): string {
  if (REWRITTEN_AFTER_PARSE.test(label)) return markdownCodeSpan(label);
  return escapeOutsideNameMarkdown(label.replace(/[$&]/gu, "\\$&"));
}

/**
 * The name as inert text inside a line Raft itself writes for a person (the
 * line to an assistant's owner, assistantLines.fallback): the web's message
 * renderer shows the name's own characters and nothing else. No emphasis,
 * code, strikethrough, HTML, math (`$`), character reference (`&`) or escape
 * (`\`) of the name's making, and no list or quote when the name starts the
 * line (`-`, `1.`, `1)`; `>` is escaped everywhere).
 *
 * A name holding `www.` or a backslash and `n` is written as a code span
 * instead: the one form the renderer leaves as written (see
 * REWRITTEN_AFTER_PARSE), with no character added to the name. A scheme link
 * (`https://`) and an email need `:` or `@`, which the cleaning has removed.
 */
export function outsideNameAsMarkdownText(name: string): string {
  if (REWRITTEN_AFTER_PARSE.test(name)) return markdownCodeSpan(name);
  return escapeOutsideNameMarkdown(name.replace(/[\\$&]/gu, "\\$&"))
    .replace(/^-/u, "\\-")
    .replace(/^(\d+)([.)])/u, "$1\\$2");
}

/** A code span showing exactly `text` (one line): fenced by one backtick more than its longest run of them. */
function markdownCodeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  // Content that starts or ends with a backtick needs the one space of padding Markdown strips.
  const padded = /^`|`$/u.test(text) ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}
