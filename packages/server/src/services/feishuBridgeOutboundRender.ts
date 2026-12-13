/**
 * Raft message → Feishu (飞书) message content (design "飞书 bridge MVP" v5,
 * 5.3). Pure; the send adapter that calls it is F5.
 *
 * Feishu formats (发送消息内容结构,
 * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json):
 * - post: `{"zh_cn": {"title": …, "content": [[{"tag": "md", "text": …}]]}}`;
 *   the `md` node is CommonMark + GFM and treats `<at user_id="ou_…"></at>`
 *   as a real @. A post request body is at most 30 KB.
 * - Renderer v2 names the author in the post's title (#botiverse-raft-IM-bridge,
 *   yezizp: Feishu sets no per-message bot name or avatar); v1 writes a bold
 *   `**name**：` first line (`postAuthor: "prefix"`). `title` is a plain string
 *   ("富文本消息的标题", optional, default empty). create_json says nothing of
 *   markup, tags or character references in it, so the one-line name is
 *   written as the text fallback writes it (renderFeishuTextLiteral: a
 *   character reference would show as typed, and `<` as `＜` lets no tag form
 *   whatever Feishu parses there). A post with no body has no md node
 *   (`content: []`, Lark's documented default), only its title.
 * - text: `{"text": …}`, at most 150 KB; `<at user_id="ou_…"></at>` is a
 *   real @ there too.
 * (发送消息 https://open.feishu.cn/document/server-docs/im-v1/message/create)
 *
 * The body is rendered from Raft's own Markdown parse (parseRaftMarkdown,
 * the parser the web renders with), node by node, so what is code, a link or
 * an image is what Raft shows, not what a regex guesses.
 *
 * Injection rules (5.3, Tenny's review):
 * - Post (`md`): Raft-originated prose (text nodes, raw HTML, link text,
 *   the permalink) has `&`, `<`, `>`, `[` and `]` written
 *   as character references, so a literal `<at …>` and the entity forms
 *   `&lt;at …&gt;` / `&#60;at …` show as text; `&` is escaped so an entity the
 *   author wrote is never decoded into a tag.
 * - Text: Feishu's `text` format decodes no character reference (staging,
 *   #botiverse-raft-IM-bridge:#81 11:04Z: `&lt;b&gt;` shows as `&lt;b&gt;`),
 *   so the text fallback is the author's own source, made literal by
 *   renderFeishuTextLiteral (`<` as full-width `＜`; a zero-width space
 *   between `**` and between `](`), with real `<at>` tags only for the
 *   mentions the post makes real.
 * - Code (inline, fenced, math) keeps the author's characters: Markdown
 *   shows them literally and copies them exactly. Only what could still
 *   become a Feishu @ is neutralized there: a `<` that opens an `at` tag and
 *   an `&` that starts `&lt` or `&#…` (escapeFeishuCode).
 * - The only `<at>` tags in the output are the ones built here from frozen,
 *   currently addressable `ou_…` open_ids found in prose; `user_id="all"` is
 *   never written.
 * - Links: a parsed link, reference link or image whose destination is
 *   http(s) becomes an inline link with the same text and destination (an
 *   image never becomes an img node, so Feishu fetches nothing; a title is
 *   dropped). Any other destination is plain text. Definitions are not
 *   written (Raft does not show them; their links are written where used).
 *   Brackets in prose are escaped, so no link can form that the parser did
 *   not see: the output, parsed again, holds no link but these http(s) ones
 *   and GFM's email autolinks, which Feishu's `md` does not render as links.
 */
import { parseRaftMarkdown, type RaftMarkdownNode } from "@botiverse/raft-shared";

import { isFeishuOpenId } from "./feishuBridgeEvents";

/** 5.3: serialized post content above this falls back to text (limit 30 KB, kept with margin). */
export const FEISHU_POST_CONTENT_MAX_BYTES = 28 * 1024;
/** 5.3: serialized text content above this is truncated (limit 150 KB, kept with margin). */
export const FEISHU_TEXT_CONTENT_MAX_BYTES = 140 * 1024;

const HTTP_URL = /^https?:\/\//iu;

/** A Feishu member the Raft author picked, as frozen in the render snapshot (5.2 `feishuMentions`). */
export interface FeishuFrozenMention {
  /** The member's open_id. */
  externalActorId: string;
  /** The label at [start, end) of the source text. */
  handle: string;
  start: number;
  end: number;
}

export interface FeishuOutboundRenderInput {
  authorName: string;
  authorIsAgent: boolean;
  /** The frozen `sanitizedText` (Markdown). */
  text: string;
  mentions: readonly FeishuFrozenMention[];
  /** open_ids that are still addressable in this binding at send time; any other mention is plain text. */
  addressableOpenIds: ReadonlySet<string>;
  /** 5.2: attachments on the source message (not synced in the MVP). */
  unsyncedAttachmentCount: number;
  sourcePermalink: string;
  /**
   * Where a post names its author: `title` (the post's title line, renderer `feishu-outbound-render.v2`), or
   * `prefix`, the bold `**name**：` first line of the md body (renderer `feishu-outbound-render.v1`). Both stay so a
   * resend rebuilds exactly the bytes its record's renderer sent. Default `title`.
   */
  postAuthor?: "title" | "prefix";
}

export interface FeishuOutboundRender {
  msgType: "post" | "text";
  /** The `content` request field: a JSON string. */
  content: string;
  /** open_ids written as real `<at>` tags. */
  mentionedOpenIds: string[];
  truncated: boolean;
}

/** `&`, `<`, `>` as character references: the one escape for Raft-originated text (see the module comment). */
export function escapeFeishuText(text: string): string {
  return text.replace(/[&<>]/gu, (char) => (char === "&" ? "&amp;" : char === "<" ? "&lt;" : "&gt;"));
}

const REFERENCE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "[": "&#91;", "]": "&#93;" };

/**
 * Raw Markdown source as Feishu `md`, character by character: each of
 * `chars` among `&`, `<`, `>` becomes a reference, and each `[` `]` becomes
 * `&#91;` / `&#93;`, so no link or reference forms that the parser did not
 * see. Not a backslash: Feishu's `md` drops a backslash-escaped bracket
 * together with its backslash (#botiverse-raft-IM-bridge:#81 A4: `\[a\]`
 * shows `a`, `&#91;a&#93;` shows `[a]` and never forms a link). An author's
 * own backslash before any of these is dropped, since the reference already
 * shows the character.
 */
function escapeSource(raw: string, chars: RegExp): string {
  return raw.replace(/(\\*)([&<>[\]])/gu, (match, slashes: string, char: string) => {
    const authorEscaped = slashes.length % 2 === 1;
    if (char !== "[" && char !== "]" && !chars.test(char)) return match;
    return `${authorEscaped ? slashes.slice(1) : slashes}${REFERENCE[char]}`;
  });
}

/**
 * Prose source: escapeSource with `&`, `<` and `>`, except a quote's `>`
 * markers at the start of a continuation line, which are markup (a text
 * node inside a block quote spans its later lines' markers). An email
 * address stays plain text: Feishu's `md` does not autolink email addresses
 * (create_json lists GFM email autolinks as unsupported).
 */
function escapeProse(raw: string): string {
  return raw
    .split("\n")
    .map((line, index) => {
      const marker = index === 0 ? "" : /^[ \t]*(?:>[ \t]?)*/u.exec(line)![0];
      return marker + escapeSource(line.slice(marker.length), /[&<>]/u);
    })
    .join("\n");
}

/**
 * Markup between parsed nodes (list and task markers, a quote's `>`,
 * emphasis delimiters, table pipes): `&` and `<` as references; `>` stays,
 * so a quote stays a quote (no tag can open without `<`).
 */
function escapeMarkup(raw: string): string {
  // Brackets here are a task list's `[ ]` / `[x]` (links and references are nodes), so they stay.
  return raw.replace(/(\\*)([&<])/gu, (match, slashes: string, char: string) => (
    `${slashes.length % 2 === 1 ? slashes.slice(1) : slashes}${REFERENCE[char]}`
  ));
}

/** Code keeps its characters; only a `<` opening an `at` tag and an `&` starting `&lt` / `&#…` are neutralized. */
export function escapeFeishuCode(raw: string): string {
  return raw.replace(/&(?=lt|#)/giu, "&amp;").replace(/<(?=\s*\/?\s*at\b)/giu, "&lt;");
}

/** A link destination that the parser reads back as `url`: backslash-escaped parentheses, `&` as a reference, unsafe characters percent-encoded. */
function linkDestination(url: string): string {
  return url
    .replace(/&/gu, "&amp;")
    .replace(/[\\()]/gu, "\\$&")
    .replace(/[\s<>\u0000-\u001f\u007f]/gu, (char) => encodeURIComponent(char));
}

type Piece = { kind: "text"; value: string } | { kind: "at"; openId: string; value: string; start?: number };

function offsets(node: RaftMarkdownNode): { start: number; end: number } | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
}

function childrenOf(node: RaftMarkdownNode): RaftMarkdownNode[] | null {
  const children = (node as { children?: unknown }).children;
  return Array.isArray(children) ? children as RaftMarkdownNode[] : null;
}

/**
 * Raft Markdown as Feishu `md` pieces, walking parseRaftMarkdown's tree.
 * `mentions` (sorted, non-overlapping) become `<at>` tags where a mention
 * lies inside one prose text node outside any link; anywhere else it stays
 * the author's text.
 */
function renderMarkdownPieces(source: string, mentions: readonly FeishuFrozenMention[]): Piece[] {
  const pieces: Piece[] = [];
  const push = (value: string) => {
    if (!value) return;
    const last = pieces[pieces.length - 1];
    if (last?.kind === "text") last.value += value;
    else pieces.push({ kind: "text", value });
  };
  const raw = (start: number, end: number) => source.slice(start, end);
  const tree = parseRaftMarkdown(source);

  // Reference links resolve through their definitions (the parser only makes a reference where one exists).
  const definitions = new Map<string, string>();
  const collect = (node: RaftMarkdownNode) => {
    // The first definition of a label wins (CommonMark example 544), as Raft shows it.
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    for (const child of childrenOf(node) ?? []) collect(child);
  };
  collect(tree);

  /** prose: ordinary text, where mentions become `<at>`; label: the text of a link, where they do not. */
  type Mode = "prose" | "label";

  const text = (start: number, end: number, mode: Mode) => {
    let cursor = start;
    if (mode === "prose") {
      for (const mention of mentions) {
        if (mention.start < cursor || mention.end > end) continue;
        push(escapeProse(raw(cursor, mention.start)));
        pieces.push({ kind: "at", openId: mention.externalActorId, value: `<at user_id="${mention.externalActorId}"></at>`, start: mention.start });
        cursor = mention.end;
      }
    }
    push(escapeProse(raw(cursor, end)));
  };

  const visitChildren = (children: RaftMarkdownNode[], from: number, to: number, mode: Mode) => {
    let cursor = from;
    for (const child of children) {
      const range = offsets(child);
      if (!range || range.start < cursor) continue;
      push(escapeMarkup(raw(cursor, range.start)));
      visit(child, mode);
      cursor = range.end;
    }
    push(escapeMarkup(raw(cursor, to)));
  };

  /** A link's text: its children (or `fallback`), never itself a link. */
  const label = (node: RaftMarkdownNode, mode: Mode, fallback: string) => {
    const children = childrenOf(node) ?? [];
    const first = children[0] ? offsets(children[0]) : null;
    const last = children.length ? offsets(children[children.length - 1]!) : null;
    if (first && last) visitChildren(children, first.start, last.end, mode);
    else push(escapeProse(fallback));
  };

  /** A link (inline, reference or autolink) at the top level of the text. */
  const link = (node: RaftMarkdownNode, url: string | null, writtenOut: boolean) => {
    if (url !== null && HTTP_URL.test(url)) {
      push("[");
      label(node, "label", url);
      push(`](${linkDestination(url)})`);
      return;
    }
    label(node, "label", url ?? "");
    // `[text](dest)` and `[text][ref]`: the destination after the text, as plain text. An autolink is its text.
    if (writtenOut && url) push(` (${escapeProse(url)})`);
  };

  /** An image: an http(s) one becomes a link to it with its alt text; any other is its alt text and destination. */
  const image = (alt: string, url: string | null) => {
    if (url !== null && HTTP_URL.test(url)) {
      push(`[${escapeProse(alt || url)}](${linkDestination(url)})`);
      return;
    }
    push(escapeProse(alt));
    if (url) push(`${alt ? " " : ""}(${escapeProse(url)})`);
  };

  const visit = (node: RaftMarkdownNode, mode: Mode): void => {
    const range = offsets(node);
    if (!range) return;
    const inLabel = mode !== "prose";
    switch (node.type) {
      case "text":
        return text(range.start, range.end, mode);
      case "code":
      case "inlineCode":
      case "math":
      case "inlineMath":
        return push(escapeFeishuCode(raw(range.start, range.end)));
      case "definition":
        // Not shown by Raft: its links are written where they are used.
        return;
      case "html":
      case "footnoteReference":
      case "footnoteDefinition":
        return push(escapeProse(raw(range.start, range.end)));
      case "link":
        if (inLabel) return label(node, mode, node.url);
        return link(node, node.url, raw(range.start, range.start + 1) === "[");
      case "linkReference":
        if (inLabel) return label(node, mode, "");
        return link(node, definitions.get(node.identifier) ?? null, true);
      case "image":
        if (inLabel) return push(escapeProse(node.alt ?? ""));
        return image(node.alt ?? "", node.url);
      case "imageReference":
        if (inLabel) return push(escapeProse(node.alt ?? ""));
        return image(node.alt ?? "", definitions.get(node.identifier) ?? null);
      default: {
        const children = childrenOf(node);
        if (children) return visitChildren(children, range.start, range.end, mode);
        return push(escapeMarkup(raw(range.start, range.end)));
      }
    }
  };

  visitChildren(childrenOf(tree) ?? [], 0, source.length, "prose");
  return pieces;
}

/** Raft Markdown (no mentions) as Feishu `md` text; see the module comment for the rules. */
export function renderFeishuMarkdownRun(text: string): string {
  return renderMarkdownPieces(text, []).map((piece) => piece.value).join("");
}

/** The author's name, one line, with ` (Agent)` for an Agent. */
function authorName(name: string, isAgent: boolean): string {
  const oneLine = name.replace(/[\r\n\u2028\u2029]+/gu, " ").trim();
  return isAgent ? `${oneLine} (Agent)` : oneLine;
}

/**
 * Free text shown as itself in a Feishu `text` message. That format has no
 * escape syntax and decodes no character reference, but reads `**bold**`,
 * `<i>` `<u>` `<s>`, `<at>` and `[text](url)` (create_json): each `<` becomes
 * the full-width `＜` (U+FF1C), so no tag can form whatever Feishu's parser
 * does (Tenny, cross #81: not a zero-width space, whose handling is
 * Feishu's), and a zero-width space (U+200B) goes between `**` and between
 * `](`, which at most could form a style or a link. Everything else (`&`,
 * `>`, addresses, underscores) is written as is.
 */
export function renderFeishuTextLiteral(text: string): string {
  return text.replace(/</gu, "\uff1c").replace(/\*(?=\*)/gu, "*\u200b").replace(/\](?=\()/gu, "]\u200b");
}

/** The author's name for a v1 post's `**name**：` prefix: escapeFeishuText, then Markdown punctuation escaped. */
export function renderFeishuAuthorName(name: string, isAgent: boolean): string {
  // Brackets as references (A4: Feishu drops a backslash-escaped bracket); the rest keep their backslash, which
  // Feishu's `md` honours (`a\*b` shows `a*b`).
  return escapeFeishuText(authorName(name, isAgent)).replace(/[\\`*_~|#!]/gu, "\\$&").replace(/[[\]]/gu, (char) => REFERENCE[char]!);
}

/** Mentions that may become real `<at>` tags: in bounds, matching the text, not overlapping, unambiguous, addressable. */
function usableMentions(input: FeishuOutboundRenderInput): FeishuFrozenMention[] {
  const targetsByHandle = new Map<string, Set<string>>();
  for (const mention of input.mentions) {
    const targets = targetsByHandle.get(mention.handle) ?? new Set<string>();
    targets.add(mention.externalActorId);
    targetsByHandle.set(mention.handle, targets);
  }
  const sorted = [...input.mentions].sort((left, right) => left.start - right.start);
  const usable: FeishuFrozenMention[] = [];
  let lastEnd = 0;
  for (const mention of sorted) {
    const inBounds = Number.isInteger(mention.start) && Number.isInteger(mention.end)
      && mention.start >= lastEnd && mention.end > mention.start && mention.end <= input.text.length;
    if (!inBounds || input.text.slice(mention.start, mention.end) !== mention.handle) continue;
    // Same handle, several targets: keep it literal (as ambiguousSlackMentionHandles).
    if ((targetsByHandle.get(mention.handle)?.size ?? 0) > 1) continue;
    if (!isFeishuOpenId(mention.externalActorId)) continue;
    if (!input.addressableOpenIds.has(mention.externalActorId)) continue;
    usable.push(mention);
    lastEnd = mention.end;
  }
  return usable;
}

function bodyPieces(input: FeishuOutboundRenderInput): Piece[] {
  return renderMarkdownPieces(input.text, usableMentions(input));
}

/**
 * The text fallback's body: the author's source as literal text, and a real `<at>` for exactly the mentions the
 * post would make one of (prose, not code or a link's text: `posted`, the starts of the post body's `<at>`s).
 */
function textBodyPieces(input: FeishuOutboundRenderInput, posted: ReadonlySet<number>): Piece[] {
  const pieces: Piece[] = [];
  let cursor = 0;
  for (const mention of usableMentions(input)) {
    if (!posted.has(mention.start)) continue;
    if (mention.start > cursor) pieces.push({ kind: "text", value: renderFeishuTextLiteral(input.text.slice(cursor, mention.start)) });
    pieces.push({ kind: "at", openId: mention.externalActorId, value: `<at user_id="${mention.externalActorId}"></at>` });
    cursor = mention.end;
  }
  if (cursor < input.text.length) pieces.push({ kind: "text", value: renderFeishuTextLiteral(input.text.slice(cursor)) });
  return pieces;
}

function attachmentNotice(count: number, permalink: string): string {
  return `（另有 ${count} 个附件未同步，请在 Raft 查看：${permalink}）`;
}

/** Bytes a string adds inside a JSON string literal. */
function jsonStringBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8") - 2;
}

/**
 * Cut pieces so their JSON-escaped size is at most `budget` bytes, never
 * inside a code point, an `<at>` tag or a character reference.
 */
function truncatePieces(pieces: Piece[], budget: number): Piece[] {
  const kept: Piece[] = [];
  let used = 0;
  for (const piece of pieces) {
    const size = jsonStringBytes(piece.value);
    if (used + size <= budget) {
      kept.push(piece);
      used += size;
      continue;
    }
    if (piece.kind === "text") {
      let cut = 0;
      for (const char of piece.value) {
        const charBytes = jsonStringBytes(char);
        if (used + charBytes > budget) break;
        used += charBytes;
        cut += char.length;
      }
      // Back off only from a reference this renderer wrote (`&amp;` `&lt;` `&gt;`) that the cut splits;
      // any other `&` (`a && b` in code) is the author's character and stays.
      for (let index = cut - 1; index >= Math.max(0, cut - 4); index -= 1) {
        if (piece.value[index] !== "&") continue;
        const reference = /^&(?:amp|lt|gt);/u.exec(piece.value.slice(index, index + 5));
        if (reference && index + reference[0].length > cut) cut = index;
        break;
      }
      let value = piece.value.slice(0, cut);
      // A trailing lone backslash would escape the truncation suffix.
      if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(value)) value = value.slice(0, -1);
      kept.push({ kind: "text", value });
    }
    break;
  }
  return kept;
}

/**
 * 5.3: the content for one Raft message: a post titled with the author's name, with one md node (none when there is
 * no text and no notice), or text when the post is too large.
 */
export function renderFeishuOutboundMessage(input: FeishuOutboundRenderInput): FeishuOutboundRender {
  const body = bodyPieces(input);
  const hasText = input.text.trim().length > 0;
  const noticeIn = (literal: (value: string) => string) => (
    input.unsyncedAttachmentCount > 0 ? attachmentNotice(input.unsyncedAttachmentCount, literal(input.sourcePermalink)) : ""
  );
  const tailOf = (notice: string) => (notice ? (hasText ? `\n\n${notice}` : notice) : "");
  let tail = tailOf(noticeIn(escapeFeishuText));
  const join = (prefix: string, pieces: Piece[]) => (
    prefix + (hasText ? pieces.map((piece) => piece.value).join("") : "") + tail
  );
  const mentioned = (pieces: Piece[]) => (hasText ? pieces.flatMap((piece) => (piece.kind === "at" ? [piece.openId] : [])) : []);

  let postContent: string;
  if (input.postAuthor === "prefix") {
    const postText = join(`**${renderFeishuAuthorName(input.authorName, input.authorIsAgent)}**：\n`, body);
    postContent = JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: postText }]] } });
  } else {
    // The title is the one-line name as literal text (see the module comment); the 30 KB check below counts it.
    const title = renderFeishuTextLiteral(authorName(input.authorName, input.authorIsAgent));
    const postText = join("", body);
    postContent = JSON.stringify({ zh_cn: { title, content: postText ? [[{ tag: "md", text: postText }]] : [] } });
  }
  if (Buffer.byteLength(postContent, "utf8") <= FEISHU_POST_CONTENT_MAX_BYTES) {
    return { msgType: "post", content: postContent, mentionedOpenIds: mentioned(body), truncated: false };
  }

  // A text message has no title: the author is a plain `name：` first line; name, body and permalink are literal
  // text in that format (renderFeishuTextLiteral), since it decodes no character reference.
  const textPrefix = `${renderFeishuTextLiteral(authorName(input.authorName, input.authorIsAgent))}：\n`;
  const textBody = textBodyPieces(input, new Set(body.flatMap((piece) => (piece.kind === "at" && piece.start !== undefined ? [piece.start] : []))));
  tail = tailOf(noticeIn(renderFeishuTextLiteral));
  const fullText = join(textPrefix, textBody);
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ text: "" }), "utf8");
  if (envelopeBytes + jsonStringBytes(fullText) <= FEISHU_TEXT_CONTENT_MAX_BYTES) {
    return { msgType: "text", content: JSON.stringify({ text: fullText }), mentionedOpenIds: mentioned(textBody), truncated: false };
  }
  // The suffix and the attachment notice are reserved first, so neither is ever cut away.
  const suffix = `…（全文见 Raft：${renderFeishuTextLiteral(input.sourcePermalink)}）`;
  const budget = FEISHU_TEXT_CONTENT_MAX_BYTES - envelopeBytes - jsonStringBytes(textPrefix) - jsonStringBytes(suffix) - jsonStringBytes(tail);
  const kept = truncatePieces(textBody, budget);
  const truncatedText = textPrefix + kept.map((piece) => piece.value).join("") + suffix + tail;
  return { msgType: "text", content: JSON.stringify({ text: truncatedText }), mentionedOpenIds: mentioned(kept), truncated: true };
}
