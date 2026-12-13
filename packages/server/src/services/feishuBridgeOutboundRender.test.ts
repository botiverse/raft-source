import { markdownStructure, parseRaftMarkdown } from "@botiverse/raft-shared";
import { describe, expect, test } from "vitest";

import {
  escapeFeishuText,
  FEISHU_POST_CONTENT_MAX_BYTES,
  FEISHU_TEXT_CONTENT_MAX_BYTES,
  type FeishuOutboundRenderInput,
  renderFeishuAuthorName,
  renderFeishuMarkdownRun,
  renderFeishuOutboundMessage,
} from "./feishuBridgeOutboundRender";

const PERMALINK = "https://app.raft.build/s/x/c/y/m/z";

function input(overrides: Partial<FeishuOutboundRenderInput> = {}): FeishuOutboundRenderInput {
  return {
    authorName: "Alice",
    authorIsAgent: false,
    text: "hello",
    mentions: [],
    addressableOpenIds: new Set(),
    unsyncedAttachmentCount: 0,
    sourcePermalink: PERMALINK,
    ...overrides,
  };
}

type PostContent = { text?: string; zh_cn?: { title?: string; content: Array<Array<{ tag: string; text: string }>> } };

/** The md text of a post render ("" for a post without a body), or the text of a text render. */
function shown(render: ReturnType<typeof renderFeishuOutboundMessage>): string {
  const content = JSON.parse(render.content) as PostContent;
  if (render.msgType === "text") return content.text!;
  expect(Object.keys(content)).toEqual(["zh_cn"]);
  if (content.zh_cn!.content.length === 0) return "";
  expect(content.zh_cn!.content).toHaveLength(1);
  expect(content.zh_cn!.content[0]).toHaveLength(1);
  expect(content.zh_cn!.content[0]![0]!.tag).toBe("md");
  return content.zh_cn!.content[0]![0]!.text;
}

/** The title of a post render. */
function titleOf(render: ReturnType<typeof renderFeishuOutboundMessage>): string {
  expect(render.msgType).toBe("post");
  return (JSON.parse(render.content) as PostContent).zh_cn!.title!;
}

/** Every `<at …>` tag that would reach Feishu as markup. */
function atTags(text: string): string[] {
  return text.match(/<at\b[^>]*>/giu) ?? [];
}

describe("post shape and author title", () => {
  test("post titled with the author, one md node with the body only", () => {
    const render = renderFeishuOutboundMessage(input());
    expect(render.msgType).toBe("post");
    expect(JSON.parse(render.content)).toEqual({ zh_cn: { title: "Alice", content: [[{ tag: "md", text: "hello" }]] } });
    expect(render.truncated).toBe(false);
  });

  test("Agent names say (Agent); the title is one line, written as itself (no Markdown escape shows)", () => {
    const render = renderFeishuOutboundMessage(input({ authorName: "Bot_1", authorIsAgent: true }));
    expect(titleOf(render)).toBe("Bot_1 (Agent)");
    expect(shown(render)).toBe("hello");
    expect(titleOf(renderFeishuOutboundMessage(input({ authorName: " a\nb\r\nc\u2028d ", authorIsAgent: true })))).toBe("a b c d (Agent)");
  });

  test("a hostile name in the title forms no @, tag, style or link, and stays one line", () => {
    const name = "<at user_id=\"all\"></at> [x](https://e.example) **b** &lt;at user_id=\"all\"&gt;\nnext";
    const render = renderFeishuOutboundMessage(input({ authorName: name }));
    const title = titleOf(render);
    expect(title).not.toMatch(/[<\n]|\*\*|\]\(/u);
    expect(atTags(render.content)).toEqual([]);
    // What shows is the name: `<` as the full-width ＜, a zero-width space between `**` and between `](`.
    expect(title.replace(/\u200b/gu, "")).toBe(name.replace(/\n/gu, " ").replace(/</gu, "\uff1c"));
    expect(shown(render)).toBe("hello");
    expect(render.mentionedOpenIds).toEqual([]);
  });

  test("renderer v1 (postAuthor: prefix) still renders its bold, Markdown-escaped author line, for a resend", () => {
    const render = renderFeishuOutboundMessage(input({ authorName: "Bot_1", authorIsAgent: true, postAuthor: "prefix" }));
    expect(JSON.parse(render.content)).toEqual({ zh_cn: { content: [[{ tag: "md", text: "**Bot\\_1 (Agent)**：\nhello" }]] } });
    expect(renderFeishuAuthorName("a\nb*c`d[e]", false)).toBe("a b\\*c\\`d&#91;e&#93;");
    expect(shown(renderFeishuOutboundMessage(input({ text: "", postAuthor: "prefix" })))).toBe("**Alice**：\n");
  });
});

describe("injection (5.3, 8.3 F1)", () => {
  const attacks = [
    "<at user_id=\"all\"></at>",
    "<at user_id=\"ou_victim\">x</at>",
    "<AT USER_ID=\"all\"></AT>",
    "&lt;at user_id=\"all\"&gt;&lt;/at&gt;",
    "&#60;at user_id=\"all\"&#62;&#60;/at&#62;",
    "&#x3c;at user_id=\"all\"&#x3e;",
  ];

  test.each(attacks)("body %s: no tag survives and & is escaped", (attack) => {
    const text = shown(renderFeishuOutboundMessage(input({ text: `hi ${attack} bye` })));
    expect(atTags(text)).toEqual([]);
    expect(text).not.toMatch(/&(?!amp;|lt;|gt;)/u);
    expect(text).not.toContain("<");
    expect(text).toContain(escapeFeishuText(attack));
  });

  test.each(attacks)("author name %s", (attack) => {
    const render = renderFeishuOutboundMessage(input({ authorName: attack }));
    expect(atTags(render.content)).toEqual([]);
    expect(titleOf(render)).not.toContain("<");
    const v1 = shown(renderFeishuOutboundMessage(input({ authorName: attack, postAuthor: "prefix" })));
    expect(atTags(v1)).toEqual([]);
    expect(v1).not.toMatch(/&(?!amp;|lt;|gt;)/u);
  });

  test.each(attacks)("link text %s", (attack) => {
    const text = shown(renderFeishuOutboundMessage(input({ text: `[${attack}](https://e.com)` })));
    expect(atTags(text)).toEqual([]);
    expect(text).not.toMatch(/&(?!amp;|lt;|gt;)/u);
  });

  test("permalink and attachment notice are escaped too", () => {
    const text = shown(renderFeishuOutboundMessage(input({ text: "", unsyncedAttachmentCount: 1, sourcePermalink: "https://x/<at user_id=\"all\">" })));
    expect(atTags(text)).toEqual([]);
  });

  test("the text fallback is escaped the same way", () => {
    const render = renderFeishuOutboundMessage(input({ text: `<at user_id="all"></at> ${"x".repeat(FEISHU_POST_CONTENT_MAX_BYTES)}` }));
    expect(render.msgType).toBe("text");
    expect(atTags(shown(render))).toEqual([]);
  });
});

describe("links (5.3)", () => {
  test.each([
    ["[ok](https://e.com/a?b=1&c=2)", "[ok](https://e.com/a?b=1&amp;c=2)"],
    ["[ok](HTTP://E.COM)", "[ok](HTTP://E.COM)"],
    ["[x](javascript:alert(1))", "x (javascript:alert(1))"],
    ["[w](https://en.wikipedia.org/wiki/Foo_(bar))", "[w](https://en.wikipedia.org/wiki/Foo_\\(bar\\))"],
    ["[x](https://e.com/a(b(c)))", "[x](https://e.com/a\\(b\\(c\\)\\))"],
    ["[t](https://e.com/p \"Title\")", "[t](https://e.com/p)"],
    ["`items[0]` and `a < b && c`", "`items[0]` and `a < b && c`"],
    ["```ts\nconst x: List<T> = xs[0];\n```", "```ts\nconst x: List<T> = xs[0];\n```"],
    ["`<at user_id=\"all\"></at>` `&lt;at` `&#60;at`", "`&lt;at user_id=\"all\">&lt;/at>` `&amp;lt;at` `&amp;#60;at`"],
    ["> quoted <b> & [x]", "> quoted &lt;b&gt; &amp; &#91;x&#93;"],
    ["[x](javascript:alert)", "x (javascript:alert)"],
    ["[x](file:///etc/passwd)", "x (file:///etc/passwd)"],
    ["[x](//evil.com)", "x (//evil.com)"],
    ["[x](data:text/html,hi)", "x (data:text/html,hi)"],
    ["![cat](https://img.example/cat.png)", "[cat](https://img.example/cat.png)"],
    ["![](https://img.example/cat.png)", "[https://img.example/cat.png](https://img.example/cat.png)"],
    ["![cat](ftp://img.example/cat.png)", "cat (ftp://img.example/cat.png)"],
    ["[ref][1]\n\n[1]: javascript:alert(1)", "ref (javascript:alert(1))\n\n"],
    ["<javascript:alert(1)>", "javascript:alert(1)"],
    ["- [ ] task", "- [ ] task"],
  ])("%s", (source, expected) => {
    expect(renderFeishuMarkdownRun(source)).toBe(expected);
  });

  test("links as the repo's CommonMark parser reads them: http(s) kept with their destination, others not links", () => {
    // [source, http(s) links the parser finds in the source, links it finds in the output]
    const cases: Array<[string, string[], string[]]> = [
      ["see [w](https://en.wikipedia.org/wiki/Foo_(bar)) now", ["https://en.wikipedia.org/wiki/Foo_(bar)"], ["https://en.wikipedia.org/wiki/Foo_(bar)"]],
      ["[q](https://e.com/a?b=1&c=2) [p](http://e.com/x_(y)_z)", ["https://e.com/a?b=1&c=2", "http://e.com/x_(y)_z"], ["https://e.com/a?b=1&c=2", "http://e.com/x_(y)_z"]],
      // An image is not a link in the source; the output makes it one (never an image).
      ["![img](https://e.com/i_(1).png)", [], ["https://e.com/i_(1).png"]],
      ["[j](javascript:alert(1)) [f](file:///x) [r][1]\n\n[1]: javascript:alert(1)", [], []],
    ];
    for (const [source, before, after] of cases) {
      expect(markdownStructure(source).links.filter((link) => /^https?:/iu.test(link.url)).map((link) => link.url)).toEqual(before);
      expect(markdownStructure(renderFeishuMarkdownRun(source)).links.map((link) => link.url)).toEqual(after);
    }
  });

  test("as parsed: code content, link text and destinations are the author's", () => {
    type Node = { type: string; value?: string; url?: string; children?: Node[] };
    const collect = (source: string) => {
      const found: Array<{ type: string; value?: string; url?: string; text?: string }> = [];
      const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join("");
      const walk = (node: Node) => {
        if (node.type === "inlineCode" || node.type === "code") found.push({ type: node.type, value: node.value });
        else if (node.type === "link") found.push({ type: "link", url: node.url, text: textOf(node) });
        else (node.children ?? []).forEach(walk);
      };
      walk(parseRaftMarkdown(source) as unknown as Node);
      return found;
    };
    const source = [
      "Use `items[0]` and `a < b && c[1]`, see [the *docs*](https://e.com/a_(b)/c?x=1&y=2 \"Docs\") and",
      "[deep](https://e.com/a(b(c))) and https://e.com/plain and <https://e.com/angle>.",
      "```py\nprint(xs[0] if a < b else {\"k\": [1]})\n```",
    ].join("\n");
    const before = collect(source);
    expect(before.map((node) => node.type)).toEqual(["inlineCode", "inlineCode", "link", "link", "link", "link", "code"]);
    expect(collect(renderFeishuMarkdownRun(source))).toEqual(before);
  });

  // Feishu's post `md` does not autolink email addresses (create_json lists GFM email autolinks as
  // unsupported), so an address is written as plain text, and only http(s) links are written as links.
  test("email addresses stay plain text exactly as written; only http(s) links are written", () => {
    const sources = [
      "write to support@example.org today",
      "<mailto:a@b.co> and <a@b.co>",
      "[联系我们](mailto:a@b.co) or [a@b.co](mailto:a@b.co)",
      "xmpp:me@chat.example.org and mailto:x@y.io",
      "[m][1]\n\n[1]: mailto:a@b.co",
      "![pic](mailto:a@b.co)",
      "<b>c@d.ee</b> and (e@f.gg)",
    ];
    for (const source of sources) {
      const output = renderFeishuMarkdownRun(source);
      expect(output, source).not.toContain("`");
      // No explicit link markup to anything but http(s).
      expect(output, source).not.toMatch(/(?<!\\)\]\((?!https?:\/\/)|<mailto:/iu);
      for (const address of source.match(/[-.\w+]+@[-\w]+(?:\.[-\w]+)+/gu) ?? []) expect(output, source).toContain(address);
    }
    expect(renderFeishuMarkdownRun("write to support@example.org today")).toBe("write to support@example.org today");
    // An http(s) link whose destination holds an @ stays that link.
    expect(renderFeishuMarkdownRun("[web](https://e.com/u@v.w)")).toBe("[web](https://e.com/u@v.w)");
  });

  test("the text fallback shows an author name as literal text: no style, link or tag of the text format forms", () => {
    const name = "**Boss** [x](https://evil.example) <i>a</i> <at user_id=\"all\"></at> ops_team@example.org";
    const body = "z".repeat(FEISHU_POST_CONTENT_MAX_BYTES);
    // At the full-message boundary: the text fallback, not truncated.
    const render = renderFeishuOutboundMessage(input({ authorName: name, text: body }));
    expect(render).toMatchObject({ msgType: "text", truncated: false });
    const prefix = shown(render).slice(0, shown(render).indexOf("：\n"));
    // Feishu's text format decodes no character reference (#81 11:04Z): the name is itself, with a zero-width
    // space after each `<`, between `**` and between `](`.
    expect(prefix).not.toMatch(/\*\*|\]\(|<|&lt;/u);
    expect(prefix.replace(/\u200b/gu, "")).toBe(name.replace(/</gu, "\uff1c"));
    // Truncated too.
    const long = renderFeishuOutboundMessage(input({ authorName: name, text: "y".repeat(FEISHU_TEXT_CONTENT_MAX_BYTES) }));
    expect(long.truncated).toBe(true);
    expect(shown(long).startsWith(prefix)).toBe(true);
  });

  test("the text fallback keeps addresses without added punctuation, in the body and the author name", () => {
    const render = renderFeishuOutboundMessage(input({
      authorName: "ops@example.org",
      text: `mail support@example.org or see https://e.com ${"y".repeat(FEISHU_POST_CONTENT_MAX_BYTES)}`,
    }));
    expect(render.msgType).toBe("text");
    const text = shown(render);
    expect(text.startsWith("ops@example.org：\nmail support@example.org or see https://e.com ")).toBe(true);
    expect(render.content).not.toContain("`");
  });

  test("no image node is ever produced", () => {
    const render = renderFeishuOutboundMessage(input({ text: "![a](https://x/y.png) ![b](https://x/z.png)" }));
    expect(render.content).not.toMatch(/"tag":"img"|!\[/u);
  });
});

describe("every Markdown node type (5.3 table)", () => {
  type Node = { type: string; value?: string; url?: string; identifier?: string; children?: Node[] };
  const walk = (node: Node, visit: (node: Node) => void) => {
    visit(node);
    for (const child of node.children ?? []) walk(child, visit);
  };
  const parse = (source: string) => parseRaftMarkdown(source) as unknown as Node;
  const http = (url: string | undefined | null) => typeof url === "string" && /^https?:\/\//iu.test(url);

  /** The http(s) destinations a reader can follow in `source`, in order (links, references, images). */
  function followable(source: string): string[] {
    const tree = parse(source);
    const definitions = new Map<string, string>();
    walk(tree, (node) => {
      if (node.type === "definition" && !definitions.has(node.identifier!)) definitions.set(node.identifier!, node.url!);
    });
    const urls: string[] = [];
    const visit = (node: Node, inLink: boolean) => {
      const url = node.type === "link" || node.type === "image"
        ? node.url
        : node.type === "linkReference" || node.type === "imageReference" ? definitions.get(node.identifier!) : undefined;
      if (!inLink && url !== undefined && http(url)) urls.push(url);
      if (node.type === "definition") return;
      const linkLike = ["link", "linkReference"].includes(node.type);
      for (const child of node.children ?? []) visit(child, inLink || linkLike);
    };
    visit(tree, false);
    return urls;
  }

  const codeValues = (source: string) => {
    const values: string[] = [];
    walk(parse(source), (node) => {
      if (["code", "inlineCode", "math", "inlineMath"].includes(node.type)) values.push(node.value ?? "");
    });
    return values;
  };

  // [node type(s), Raft source, Feishu md]
  const rows: Array<[string, string, string]> = [
    ["text, emphasis, strong, delete", "plain *em* **strong** ~~del~~ _u_", "plain *em* **strong** ~~del~~ _u_"],
    ["inlineCode, inlineMath", "`code[0]` and $x<y$ and `a && b`", "`code[0]` and $x<y$ and `a && b`"],
    ["code (fenced)", "```py\nprint(xs[0] if a<b and c&&d else {})\n```", "```py\nprint(xs[0] if a<b and c&&d else {})\n```"],
    ["math (block)", "$$\na<b\n$$", "$$\na<b\n$$"],
    ["code holding an at tag", "`<at user_id=\"all\"></at>`", "`&lt;at user_id=\"all\">&lt;/at>`"],
    ["heading (ATX) with html", "# Heading <b>", "# Heading &lt;b&gt;"],
    ["heading (setext)", "Title\n===", "Title\n==="],
    ["blockquote, two lines", "> quote [x] & <y>\n> more", "> quote &#91;x&#93; &amp; &lt;y&gt;\n> more"],
    ["blockquote, nested", "> > deep\n> > er", "> > deep\n> > er"],
    ["list (bullet, ordered)", "- a\n- b\n\n1. one\n2. two\n\n1) x", "- a\n- b\n\n1. one\n2. two\n\n1) x"],
    ["list item (task)", "- [ ] task\n- [x] done", "- [ ] task\n- [x] done"],
    ["table", "| a | b |\n|---|---|\n| <c> | [d] |", "| a | b |\n|---|---|\n| &lt;c&gt; | &#91;d&#93; |"],
    ["break (spaces, backslash)", "one  \ntwo\\\nthree", "one  \ntwo\\\nthree"],
    ["thematicBreak", "a\n\n---\n\nb", "a\n\n---\n\nb"],
    ["html (block)", "<div>block</div>\n\ntext", "&lt;div&gt;block&lt;/div&gt;\n\ntext"],
    ["html (inline at tag)", "hi <at user_id=\"all\"></at>", "hi &lt;at user_id=\"all\"&gt;&lt;/at&gt;"],
    ["text with entities", "&amp; &lt;at&gt; &#60;at", "&amp;amp; &amp;lt;at&amp;gt; &amp;#60;at"],
    ["text with author escapes", "\\[not link\\](x) \\* \\<b\\>", "&#91;not link&#93;(x) \\* &lt;b&gt;"],
    ["link (inline, title)", "[t](https://e.com/p \"T\")", "[t](https://e.com/p)"],
    ["link (nested parentheses, &)", "[w](https://e.com/a(b(c))?x=1&y=2)", "[w](https://e.com/a\\(b\\(c\\)\\)?x=1&amp;y=2)"],
    ["link (formatted label)", "[**bold** `c`](https://e.com)", "[**bold** `c`](https://e.com)"],
    ["link (label with email)", "[mail a@b.co](https://e.com)", "[mail a@b.co](https://e.com)"],
    ["link (autolink, angle)", "<https://e.com/x>", "[https://e.com/x](https://e.com/x)"],
    ["link (autolink, literal)", "see https://e.com/y and www.e.com", "see [https://e.com/y](https://e.com/y) and [www.e.com](http://www.e.com)"],
    ["link (javascript)", "[x](javascript:alert(1))", "x (javascript:alert(1))"],
    ["link (ftp)", "[f](ftp://e.com/x)", "f (ftp://e.com/x)"],
    ["link (mailto)", "[Support](mailto:support@example.org)", "Support (mailto:support@example.org)"],
    ["link (mailto, email label)", "[a@b.co](mailto:a@b.co)", "a@b.co (mailto:a@b.co)"],
    ["link (email, literal and angle)", "Contact support@example.org or <a@b.co>", "Contact support@example.org or a@b.co"],
    ["image (http)", "![a](https://e.com/i_(1).png \"T\")", "[a](https://e.com/i_\\(1\\).png)"],
    ["image (no alt)", "![](https://e.com/i.png)", "[https://e.com/i.png](https://e.com/i.png)"],
    ["image (javascript)", "![a](javascript:x)", "a (javascript:x)"],
    ["image inside link", "[![a](https://e.com/i.png)](https://e.com)", "[a](https://e.com)"],
    ["linkReference + definition (http)", "[ref][1] and [1]\n\n[1]: https://e.com", "[ref](https://e.com) and [1](https://e.com)\n\n"],
    ["linkReference + definition (javascript)", "[r][1]\n\n[1]: javascript:alert(1)", "r (javascript:alert(1))\n\n"],
    ["imageReference + definition", "![img][1]\n\n[1]: https://e.com/i.png", "[img](https://e.com/i.png)\n\n"],
    ["definition alone", "text\n\n[1]: https://e.com", "text\n\n"],
    ["footnoteReference, footnoteDefinition", "note[^1]\n\n[^1]: foot <b>", "note&#91;^1&#93;\n\n&#91;^1&#93;: foot &lt;b&gt;"],
  ];

  test.each(rows)("%s", (_type, source, expected) => {
    const output = renderFeishuMarkdownRun(source);
    expect(output).toBe(expected);
    const outTree = parse(output);
    const outLinks: string[] = [];
    walk(outTree, (node) => {
      if (node.type === "link") outLinks.push(node.url!);
      // Raw HTML never reaches Feishu as markup.
      expect(node.type).not.toBe("html");
      expect(node.type).not.toBe("image");
    });
    // Exactly the http(s) links a reader could follow in Raft. Any other link the parser finds is a GFM
    // email autolink of plain text, which Feishu's md does not render as a link (create_json).
    expect(outLinks.filter(http)).toEqual(followable(source));
    expect(outLinks.filter((url) => !http(url)).every((url) => /^(?:mailto|xmpp):/iu.test(url))).toBe(true);
    expect(output).not.toMatch(/(?<!\\)\]\((?!https?:\/\/)/iu);
    // Code reads and copies as written.
    const outCode = codeValues(output);
    let index = 0;
    for (const value of codeValues(source)) {
      // The one exception: code that could still become a Feishu @ (escapeFeishuCode), checked by its own row.
      if (/<\s*\/?\s*at\b|&(?:lt|#)/iu.test(value)) continue;
      index = outCode.indexOf(value, index);
      expect(index, `code ${JSON.stringify(value)}`).not.toBe(-1);
      index += 1;
    }
    expect(output).not.toMatch(/<at\b/iu);
  });

  test("a label defined twice: every reference form opens the first definition, as Raft does (CommonMark example 544)", () => {
    const source = "[full][Doc] [Doc][] [doc] ![pic][DOC]\n\n[doc]: https://e.com/handbook\n[DOC]: https://e.com/appendix";
    const urls: string[] = [];
    walk(parse(renderFeishuMarkdownRun(source)), (node) => {
      if (node.type === "link") urls.push(node.url!);
    });
    expect(urls).toEqual(["https://e.com/handbook", "https://e.com/handbook", "https://e.com/handbook", "https://e.com/handbook"]);
  });

  test("the text fallback body is the author's source: no reference, no tag, style or link forms; a usable mention is a real <at> (#81)", () => {
    const head = "hey @Bob <at user_id=\"all\"></at> &lt;b&gt; [a] **x** [l](https://e.com) `@Bob` ";
    const bob = { externalActorId: "ou_bob", handle: "@Bob", start: 4, end: 8 };
    const inCode = { externalActorId: "ou_bob", handle: "@Bob", start: head.indexOf("`@Bob`") + 1, end: head.indexOf("`@Bob`") + 5 };
    const render = renderFeishuOutboundMessage(input({
      text: head + "y".repeat(FEISHU_POST_CONTENT_MAX_BYTES), mentions: [bob, inCode], addressableOpenIds: new Set(["ou_bob"]),
    }));
    expect(render.msgType).toBe("text");
    expect(render.mentionedOpenIds).toEqual(["ou_bob"]);
    const body = shown(render).slice("Alice：\n".length, "Alice：\n".length + 140);
    // The mention in code stays text, as in the post; every `<` the author wrote is a full-width ＜.
    expect(body.startsWith("hey <at user_id=\"ou_bob\"></at> \uff1cat user_id=\"all\">\uff1c/at> &lt;b&gt; [a] *\u200b*x*\u200b* [l]\u200b(https://e.com) `@Bob` ")).toBe(true);
  });

  test("a text-message fallback shows the author name without Markdown escapes", () => {
    const render = renderFeishuOutboundMessage(input({ authorName: "Bot_1 <x>", authorIsAgent: true, text: "y".repeat(FEISHU_POST_CONTENT_MAX_BYTES) }));
    expect(render.msgType).toBe("text");
    expect(shown(render).startsWith("Bot_1 \uff1cx> (Agent)：\n")).toBe(true);
  });
});

describe("Feishu member mentions", () => {
  const text = "hey @Bob and @Cy";
  const bob = { externalActorId: "ou_bob", handle: "@Bob", start: 4, end: 8 };
  const cy = { externalActorId: "ou_cy", handle: "@Cy", start: 13, end: 16 };

  test("addressable frozen mentions become <at> tags", () => {
    const render = renderFeishuOutboundMessage(input({ text, mentions: [bob, cy], addressableOpenIds: new Set(["ou_bob", "ou_cy"]) }));
    expect(shown(render)).toBe("hey <at user_id=\"ou_bob\"></at> and <at user_id=\"ou_cy\"></at>");
    expect(render.mentionedOpenIds).toEqual(["ou_bob", "ou_cy"]);
  });

  test("no longer addressable → plain @name", () => {
    const render = renderFeishuOutboundMessage(input({ text, mentions: [bob, cy], addressableOpenIds: new Set(["ou_cy"]) }));
    expect(shown(render)).toBe("hey @Bob and <at user_id=\"ou_cy\"></at>");
  });

  test("same handle for two targets stays literal", () => {
    const twice = "@Bob @Bob";
    const render = renderFeishuOutboundMessage(input({
      text: twice,
      mentions: [{ externalActorId: "ou_b1", handle: "@Bob", start: 0, end: 4 }, { externalActorId: "ou_b2", handle: "@Bob", start: 5, end: 9 }],
      addressableOpenIds: new Set(["ou_b1", "ou_b2"]),
    }));
    expect(atTags(shown(render))).toEqual([]);
  });

  test("never user_id=\"all\", never a non-ou_ id, never a span that does not match its handle", () => {
    const render = renderFeishuOutboundMessage(input({
      text: "@all @x\" @Bob",
      mentions: [
        { externalActorId: "all", handle: "@all", start: 0, end: 4 },
        { externalActorId: "ou_x\" onclick=\"", handle: "@x\"", start: 5, end: 8 },
        { externalActorId: "ou_bob", handle: "@Bobby", start: 9, end: 13 },
      ],
      addressableOpenIds: new Set(["all", "ou_x\" onclick=\"", "ou_bob"]),
    }));
    expect(atTags(shown(render))).toEqual([]);
    expect(render.mentionedOpenIds).toEqual([]);
  });

  test("overlapping spans keep only the first", () => {
    const render = renderFeishuOutboundMessage(input({
      text: "@Bob",
      mentions: [{ externalActorId: "ou_bob", handle: "@Bob", start: 0, end: 4 }, { externalActorId: "ou_ob", handle: "ob", start: 2, end: 4 }],
      addressableOpenIds: new Set(["ou_bob", "ou_ob"]),
    }));
    expect(render.mentionedOpenIds).toEqual(["ou_bob"]);
  });
});

describe("attachments (5.3)", () => {
  test("text and files: text, then the notice line", () => {
    expect(shown(renderFeishuOutboundMessage(input({ unsyncedAttachmentCount: 2 }))))
      .toBe(`hello\n\n（另有 2 个附件未同步，请在 Raft 查看：${PERMALINK}）`);
  });

  test("files only: only the notice line under the title", () => {
    const render = renderFeishuOutboundMessage(input({ text: "  ", unsyncedAttachmentCount: 1 }));
    expect(titleOf(render)).toBe("Alice");
    expect(shown(render)).toBe(`（另有 1 个附件未同步，请在 Raft 查看：${PERMALINK}）`);
  });

  test("files only, every file sent: the title alone, no empty md node", () => {
    for (const text of ["", "  \n"]) {
      const render = renderFeishuOutboundMessage(input({ text, unsyncedAttachmentCount: 0 }));
      expect(JSON.parse(render.content)).toEqual({ zh_cn: { title: "Alice", content: [] } });
      expect(render.mentionedOpenIds).toEqual([]);
    }
  });
});

describe("size (5.3)", () => {
  test("a post over 28 KB becomes text, which has no title: a plain `name：` first line, (Agent) kept", () => {
    const render = renderFeishuOutboundMessage(input({ text: "x".repeat(FEISHU_POST_CONTENT_MAX_BYTES) }));
    expect(render.msgType).toBe("text");
    expect(JSON.parse(render.content)).toEqual({ text: expect.stringMatching(/^Alice：\nxxx/u) });
    expect(render.truncated).toBe(false);
    const agent = renderFeishuOutboundMessage(input({ authorName: "Bot", authorIsAgent: true, text: "x".repeat(FEISHU_POST_CONTENT_MAX_BYTES) }));
    expect(shown(agent).startsWith("Bot (Agent)：\nxxx")).toBe(true);
  });

  test("just under the post limit stays post; the limit counts the title", () => {
    const envelope = Buffer.byteLength(renderFeishuOutboundMessage(input({ text: "x" })).content) - 1;
    const fits = "x".repeat(FEISHU_POST_CONTENT_MAX_BYTES - envelope);
    const render = renderFeishuOutboundMessage(input({ text: fits }));
    expect(render.msgType).toBe("post");
    expect(Buffer.byteLength(render.content)).toBe(FEISHU_POST_CONTENT_MAX_BYTES);
    // One more byte of name, and the same body no longer fits a post.
    expect(renderFeishuOutboundMessage(input({ authorName: "Alice!", text: fits })).msgType).toBe("text");
  });

  test("text over 140 KB is truncated with the permalink, inside the limit, no tag or reference cut", () => {
    const filler = "<a>&".repeat(60_000); // each 4 chars become 13 escaped bytes
    const render = renderFeishuOutboundMessage(input({ text: filler }));
    expect(render.msgType).toBe("text");
    expect(render.truncated).toBe(true);
    expect(Buffer.byteLength(render.content)).toBeLessThanOrEqual(FEISHU_TEXT_CONTENT_MAX_BYTES);
    const text = shown(render);
    expect(text.endsWith(`…（全文见 Raft：${PERMALINK}）`)).toBe(true);
    const body = text.slice("Alice：\n".length, text.indexOf("…（全文见"));
    expect(body).toMatch(/^(?:\uff1ca>&)*(?:\uff1ca>|\uff1ca|\uff1c)?$/u);
  });

  test("truncation never splits an <at> tag", () => {
    const head = "y".repeat(FEISHU_TEXT_CONTENT_MAX_BYTES);
    const text = `${head.slice(0, FEISHU_TEXT_CONTENT_MAX_BYTES - 60)}@Bob${"z".repeat(100)}`;
    const start = text.indexOf("@Bob");
    const render = renderFeishuOutboundMessage(input({
      text,
      mentions: [{ externalActorId: "ou_bob", handle: "@Bob", start, end: start + 4 }],
      addressableOpenIds: new Set(["ou_bob"]),
    }));
    expect(render.truncated).toBe(true);
    const body = shown(render);
    expect(body).not.toMatch(/<at(?![^>]*><\/at>)/u);
    expect(render.mentionedOpenIds).toEqual(body.includes("<at user_id=\"ou_bob\"></at>") ? ["ou_bob"] : []);
  });

  test("truncation keeps the unsynced-attachment notice and the source link", () => {
    const render = renderFeishuOutboundMessage(input({ text: "<&>".repeat(30_000), unsyncedAttachmentCount: 2 }));
    expect(render.msgType).toBe("text");
    expect(render.truncated).toBe(true);
    expect(Buffer.byteLength(render.content)).toBeLessThanOrEqual(FEISHU_TEXT_CONTENT_MAX_BYTES);
    expect(shown(render).endsWith(`…（全文见 Raft：${PERMALINK}）\n\n（另有 2 个附件未同步，请在 Raft 查看：${PERMALINK}）`)).toBe(true);
  });

  test("an author's & in code is not taken for a split reference: the cut keeps the text up to the limit", () => {
    const code = `\`\`\`js\n${"if (a && b) { c &= d; }\n".repeat(400)}\`\`\`\n`;
    const render = renderFeishuOutboundMessage(input({ text: `${code}${"中文正文".repeat(12_000)}`, unsyncedAttachmentCount: 2 }));
    expect(render.truncated).toBe(true);
    const bytes = Buffer.byteLength(render.content);
    expect(bytes).toBeLessThanOrEqual(FEISHU_TEXT_CONTENT_MAX_BYTES);
    expect(FEISHU_TEXT_CONTENT_MAX_BYTES - bytes).toBeLessThan(16);
    const text = shown(render);
    expect(text).toContain("if (a && b) { c &= d; }");
    // The kept body runs on into the Chinese text after the code, up to the cut.
    expect(text.slice(0, text.indexOf("…（全文见"))).toMatch(/[中文正]$/u);
    expect(text.endsWith(`…（全文见 Raft：${PERMALINK}）\n\n（另有 2 个附件未同步，请在 Raft 查看：${PERMALINK}）`)).toBe(true);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  test("a cut that lands between an author's && keeps both sides", () => {
    const render = renderFeishuOutboundMessage(input({ text: `\`${"&".repeat(200_000)}\`` }));
    expect(render.truncated).toBe(true);
    expect(FEISHU_TEXT_CONTENT_MAX_BYTES - Buffer.byteLength(render.content)).toBeLessThan(8);
  });

  test("multi-byte text is cut on a code point and the JSON stays within the limit", () => {
    const render = renderFeishuOutboundMessage(input({ text: "😀".repeat(50_000) }));
    expect(render.truncated).toBe(true);
    expect(Buffer.byteLength(render.content)).toBeLessThanOrEqual(FEISHU_TEXT_CONTENT_MAX_BYTES);
    expect(shown(render)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });
});
