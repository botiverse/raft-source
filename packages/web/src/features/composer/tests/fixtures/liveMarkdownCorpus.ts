/**
 * The shared sample corpus for the live Markdown editor (#triage:#671, Tenny's
 * condition 3 in #triage:#668): Markdown a composer can hold, each sample run
 * through both the editor's drawing (liveMarkdownSpans) and the message
 * renderer (MarkdownContent with the message plugins), in
 * ../liveMarkdownCorpus.behavior.test.tsx.
 *
 * `draws`:
 *  - "same": the editor draws every format the message shows, and nothing else.
 *  - "less": the editor leaves some of it as source (it can't be sure, or it
 *    doesn't draw that kind); it still draws nothing the message doesn't.
 * The test fails if the editor draws anything the message does not, on any
 * sample, and if a "same" sample is drawn less.
 *
 * Add a sample for every new divergence found: the case that looked wrong,
 * what the message shows, and which of the two it is.
 */
export interface CorpusSample {
  name: string;
  source: string;
  draws: "same" | "less";
  /** Why the editor draws less, or what the sample is there to catch. */
  note?: string;
}

export const LIVE_MARKDOWN_CORPUS: readonly CorpusSample[] = [
  // Inline formats
  { name: "bold", source: "a **bold** word", draws: "same" },
  { name: "bold with underscores", source: "a __bold__ word", draws: "same" },
  { name: "italic, both marks", source: "_one_ and *two*", draws: "same" },
  { name: "strikethrough", source: "~~gone~~ and ~one~", draws: "same" },
  { name: "inline code", source: "run `pnpm test` now", draws: "same" },
  { name: "code with a backtick inside", source: "`` a ` b ``", draws: "same" },
  { name: "nested bold and italic", source: "**bold _and italic_ text**", draws: "same" },
  { name: "bold inside a link", source: "[**go** here](https://example.com)", draws: "same" },
  { name: "intraword underscores are not italic", source: "snake_case_name and foo_bar", draws: "same", note: "CommonMark: _ inside a word does not emphasize" },
  { name: "intraword stars are italic", source: "un*frigging*believable", draws: "same" },
  { name: "unclosed bold stays text", source: "**not closed", draws: "same" },
  { name: "escaped marks stay text", source: "\\*\\*not bold\\*\\*", draws: "less", note: "not bold in either; the editor keeps the backslashes visible, as they are in the source" },
  { name: "bold with a space before the close", source: "**Registration: **203 users", draws: "less", note: "the message repairs this into bold (repairGeneratedMarkdown); the marks are not plain `**`, so the editor leaves it as source" },
  // CJK punctuation next to marks (remark-cjk-friendly)
  { name: "CJK: bold around quoted text", source: "中文**“重点”**中文", draws: "same", note: "strict CommonMark refuses this; messages draw it bold" },
  { name: "CJK: bold before a full stop", source: "这是**重点**。下一句", draws: "same" },
  { name: "CJK: bold after a comma", source: "首先，**注意**这个", draws: "same" },
  { name: "CJK: italic in Japanese", source: "これは*強調*です", draws: "same" },
  { name: "CJK: bold around brackets", source: "**（注）**说明", draws: "same" },
  // Links
  { name: "link", source: "see [the docs](https://example.com/docs)", draws: "same" },
  { name: "parens in a link's URL", source: "[wiki](https://en.wikipedia.org/wiki/Markdown_(disambiguation))", draws: "same" },
  { name: "parens in a link's text", source: "[a (b) c](https://example.com)", draws: "same" },
  { name: "link with a title", source: "[t](https://example.com \"Title\")", draws: "same" },
  { name: "angle-bracket autolink", source: "<https://example.com>", draws: "less", note: "an autolink has no text marks to hide: left as source" },
  { name: "bare URL", source: "go to https://example.com now", draws: "less", note: "messages link bare URLs (remarkAutolinkBareUrls); the editor leaves them as source" },
  { name: "reference link", source: "[ref][1]\n\n[1]: https://example.com", draws: "less", note: "reference links are left as source" },
  // Headings
  { name: "headings", source: "# One\n## Two\n### Three", draws: "same" },
  { name: "heading with bold", source: "## A **big** deal", draws: "same" },
  { name: "not a heading without the space", source: "#hashtag", draws: "same" },
  { name: "setext heading", source: "Title\n=====", draws: "less", note: "setext headings are left as source" },
  // Quotes
  { name: "quote", source: "> quoted line\n> second", draws: "same" },
  { name: "nested quote", source: "> outer\n> > inner", draws: "same" },
  { name: "quote with a list", source: "> - a\n> - b", draws: "same" },
  // Lists
  { name: "bullet list", source: "- one\n- two\n- three", draws: "same" },
  { name: "star and plus bullets", source: "* one\n\n+ two", draws: "same" },
  { name: "ordered list", source: "1. one\n2. two", draws: "same" },
  { name: "ordered list numbered by the renderer", source: "1. one\n1. two\n1. three", draws: "same", note: "the message numbers 1, 2, 3; so does the editor" },
  { name: "ordered list from 3", source: "3. three\n4. four", draws: "same" },
  { name: "ordered list with parens", source: "1) one\n2) two", draws: "same" },
  { name: "nested lists", source: "- a\n  - b\n    - c\n- d", draws: "same" },
  { name: "ordered inside bullet", source: "- a\n  1. b\n  2. c", draws: "same" },
  { name: "list item with bold", source: "- **important** item", draws: "same" },
  { name: "task list", source: "- [ ] todo\n- [x] done", draws: "less", note: "a task item's box is left as source" },
  { name: "a dash in text is not a list", source: "a - b - c", draws: "same" },
  // Code
  { name: "fenced code", source: "```js\nconst a = 1;\n```", draws: "same" },
  { name: "marks inside code stay text", source: "```\n**not bold**\n```", draws: "same" },
  { name: "unclosed fence", source: "```\ncode to the end", draws: "same" },
  { name: "indented text is not code in messages", source: "    four spaces", draws: "same", note: "messages turn indented code off (remarkDisableIndentedCode)" },
  { name: "tilde fence", source: "~~~\ntext\n~~~", draws: "same" },
  // Mixed and other
  { name: "math is left as source", source: "inline $x^2$ math", draws: "less", note: "math is drawn by the message, left as source in the editor" },
  { name: "table is left as source", source: "| a | b |\n|---|---|\n| 1 | 2 |", draws: "less", note: "tables are left as source" },
  { name: "raw HTML is text", source: "<b>not bold</b>", draws: "same", note: "messages show typed HTML as the text typed" },
  { name: "mention and channel", source: "@alice see #general", draws: "same" },
  { name: "line breaks", source: "one\ntwo\n\nthree", draws: "same" },
  { name: "emoji and bold", source: "🎉 **party** 🎉", draws: "same" },
  { name: "RTL text with bold", source: "שלום **עולם**", draws: "same" },
  // Tenny's additions (#triage:#671 msg 620032a6)
  { name: "Raft refs: channel task, thread, message", source: "see #general:#7, #general:b885b5ae and #general msg=c1d2e3f4", draws: "same" },
  { name: "Raft refs: dm peer", source: "ask dm:@alice", draws: "same" },
  { name: "a #7 at a line start is no heading", source: "#7 is the task", draws: "same" },
  { name: "mention and channel in inline code", source: "`@alice` and `#general`", draws: "same" },
  { name: "mention and channel in bold", source: "**@alice** and **#general**", draws: "same" },
  { name: "unsafe link: javascript:", source: "[x](javascript:alert(1))", draws: "less", note: "no link in the message; the editor draws none and keeps the source" },
  { name: "unsafe link: data:", source: "[x](data:text/html,<b>hi</b>)", draws: "less", note: "as javascript:" },
  { name: "dash line under text", source: "Title\n---", draws: "less", note: "a setext heading in the message; source in the editor" },
  { name: "dash line alone is a divider", source: "above\n\n---\n\nbelow", draws: "less", note: "the divider stays source" },
  { name: "a year starting a line is a list", source: "2026. was a long year", draws: "same", note: "Markdown reads it as an ordered list from 2026; so do both" },
  { name: "an escaped year is not a list", source: "1986\\. A great year", draws: "less", note: "the backslash stays visible in the source" },
  { name: "while typing: link without a URL", source: "[text](", draws: "same" },
  { name: "while typing: half a URL", source: "[text](https://exa", draws: "less", note: "the message links the bare URL; the editor leaves it as source" },
  { name: "while typing: unbalanced emphasis", source: "**a*", draws: "same" },
  { name: "while typing: a lone fence with a language", source: "```ts", draws: "same" },
  { name: "image syntax", source: "![alt](https://example.com/a.png)", draws: "less", note: "images are left as source" },
  { name: "code fence in a list item", source: "- item\n\n  ```\n  code\n  ```", draws: "same" },
  { name: "code fence in a quote", source: "> ```\n> code\n> ```", draws: "less", note: "a fence inside a quote is left as source" },
  { name: "entities", source: "&amp; and &lt;b&gt;", draws: "less", note: "the message shows the characters; the editor the entities as typed" },
  { name: "two trailing spaces break", source: "one  \ntwo", draws: "same" },
  { name: "trailing backslash break", source: "one\\\ntwo", draws: "less", note: "the backslash stays visible in the source" },
  { name: "CJK: underscore emphasis is not italic", source: "中文_强调_中文", draws: "same" },
  { name: "CJK: double underscore", source: "中文__重点__中文", draws: "same" },
  { name: "family emoji in bold", source: "**👨‍👩‍👧‍👦 family**", draws: "same" },
  { name: "combining accent in bold", source: "**café**", draws: "same" },
];
