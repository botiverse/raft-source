/**
 * Feishu (飞书) → Raft message body (design "飞书 bridge MVP" v5, 4.3). Pure;
 * the inbound worker that calls it (and the shared renderer hook it plugs
 * into) is F4.
 *
 * Received message content formats:
 * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
 * - text: `{"text": "@_user_1 hi"}`; each @ is a placeholder `@_user_N`
 *   (`@_all` for @所有人) resolved through the event's `mentions[]`.
 * - post: `{"title", "content": [[node, …], …]}` (a received post is not
 *   keyed by language; one keyed by language is read from its first locale).
 *   `content` is read, not `content_v2`: its `at` nodes carry placeholders that
 *   resolve through `mentions[]`, the same as text.
 *
 * The renderer only produces text and @ candidates. Which candidates become
 * mention facts, which plain `@Agent名` wakes an agent, storage, ordering and
 * thread waits are the shared inbound worker's (4.1, peng's split). How a
 * Feishu member's label is written (`+feishu:"名字"`) is injected as
 * `outsideLabel`, so it is decided with the capability row in F4.
 */
import { type FeishuMessageMention, type FeishuReceivedMessage, isFeishuOpenId } from "./feishuBridgeEvents";
import { type FeishuResourceType, validFeishuResourcePathId } from "./feishuBridgeOpenApi";

/** 4.3: inbound body cap for the Feishu capability row (set there in F4). */
export const FEISHU_MAX_INBOUND_CONTENT_BYTES = 128_000;

export const FEISHU_MENTION_ALL_TEXT = "@所有人";
/**
 * ② inbound: the body of a message that is only files, the same as a Slack file share without text. A file that
 * became a Raft attachment has no placeholder of its own.
 */
export const FEISHU_ATTACHMENT_ONLY_TEXT = "[Attachment]";
/** ② inbound: at most this many files of one message become Raft attachments; the rest keep their placeholders. */
export const FEISHU_MAX_INBOUND_ATTACHMENTS = 10;
/** The longest provider file id the shared inbound payload takes. */
const PROVIDER_FILE_ID_MAX_CHARS = 320;
const TRUNCATION_MARK = "…";
const PLACEHOLDER = /@_user_\d+|@_all/gu;
const HTTP_URL = /^https?:\/\/[^\s]+$/iu;

/** A Feishu member the author picked: a candidate for an external mention fact (F4 decides). */
export interface FeishuInboundMentionCandidate {
  openId: string;
  name: string;
  /** The label written into `text` at [start, end). */
  label: string;
  start: number;
  end: number;
}

export interface FeishuInboundRender {
  /** The Raft message body (Markdown). */
  text: string;
  candidates: FeishuInboundMentionCandidate[];
  /**
   * `text` with every span that came from a Feishu @ (member labels,
   * @所有人, @机器人) replaced by one space: the text in which the shared
   * worker looks for a plain-text `@Agent名`, so an @ of the app's bot whose
   * name matches an Agent is not also read as a typed `@Agent名` (4.3).
   */
  mentionScanText: string;
  /** `root_id` when the message is a reply (4.3); null for a top-level message. */
  providerThreadId: string | null;
  /** The message type was not text or post: `text` is the one-line notice. */
  unsupportedType: boolean;
  truncated: boolean;
  /**
   * Whether `text` holds an @ of the app's bot: a placeholder or `at` node of the body actually rendered (a post's
   * selected locale, never another translation's mentions), and still there after truncation (an @ cut off by the
   * byte cap is not in the stored message, so it addresses nobody). The bot-@ wake rule reads this (peng #17974).
   */
  botMentioned: boolean;
  /**
   * The text right after each @ of the app's bot in `text`, up to the next Feishu @ or the end, in order: where the
   * author may name the one Agent the @ is for (`@机器人 Kirby 帮我看下`, botMentionAgentNaming.ts, #81). Empty when
   * `botMentioned` is false.
   */
  textsAfterBotMention: string[];
  /** Where each of `textsAfterBotMention` starts in `mentionScanText` (same order). */
  botMentionScanStarts: number[];
}

/**
 * ② inbound: one file of a received message that can become a Raft attachment.
 * - `image` message: its image_key (type=image);
 * - `file` message: its file_key and file_name (type=file);
 * - `media` (video) message: its file_key and file_name (type=file); its image_key is the cover and is ignored;
 * - `audio` message: its file_key (type=file);
 * - `post`: each `img` node's image_key (type=image), in the locale the renderer keeps (postBody).
 * A sticker is never downloaded. A key appearing twice is one file.
 */
export interface FeishuInboundAttachmentRef {
  key: string;
  resourceType: FeishuResourceType;
  kind: "image" | "file" | "media" | "audio" | "post_img";
  /** The event's file_name (file, media); null when Feishu sends none (image, audio, post img). */
  fileName: string | null;
}

/** `<message_id>:<image|file>:<key>`: the provider file id of one received file (validated on parse). */
export function feishuInboundProviderFileId(messageId: string, ref: Pick<FeishuInboundAttachmentRef, "resourceType" | "key">): string {
  return `${messageId}:${ref.resourceType}:${ref.key}`;
}

export interface FeishuInboundProviderFileReference {
  messageId: string;
  resourceType: FeishuResourceType;
  key: string;
}

/** A provider file id this bridge wrote, or null: three plain opaque ids, no dot segment, at most 320 characters. */
export function parseFeishuInboundProviderFileId(value: unknown): FeishuInboundProviderFileReference | null {
  if (typeof value !== "string" || value.length === 0 || value.length > PROVIDER_FILE_ID_MAX_CHARS) return null;
  const parts = value.split(":");
  if (parts.length !== 3) return null;
  const [messageId, resourceType, key] = parts as [string, string, string];
  if (resourceType !== "image" && resourceType !== "file") return null;
  if (!validFeishuResourcePathId(messageId) || !validFeishuResourcePathId(key, PROVIDER_FILE_ID_MAX_CHARS)) return null;
  return { messageId, resourceType, key };
}

function stringOf(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  return typeof value === "string" ? value : null;
}

/**
 * ② inbound: the files of a received message that become Raft attachments, in message order: at most
 * FEISHU_MAX_INBOUND_ATTACHMENTS, each key once, only keys that can name a resource path. Pure: the hand-off lists
 * them and the renderer drops exactly their placeholders, from the same body.
 */
export function feishuInboundAttachmentRefs(
  message: Pick<FeishuReceivedMessage, "messageType" | "content">,
  options: { messageId?: string } = {},
): FeishuInboundAttachmentRef[] {
  // A message id that cannot name a resource path brings in no file (its placeholders stay).
  if (options.messageId !== undefined && !validFeishuResourcePathId(options.messageId)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  const candidates: FeishuInboundAttachmentRef[] = [];
  switch (message.messageType) {
    case "image": {
      const key = stringOf(record, "image_key");
      if (key) candidates.push({ key, resourceType: "image", kind: "image", fileName: null });
      break;
    }
    case "file":
    case "media": {
      const key = stringOf(record, "file_key");
      if (key) candidates.push({ key, resourceType: "file", kind: message.messageType, fileName: stringOf(record, "file_name") });
      break;
    }
    case "audio": {
      const key = stringOf(record, "file_key");
      if (key) candidates.push({ key, resourceType: "file", kind: "audio", fileName: null });
      break;
    }
    case "post":
      for (const paragraph of postBody(record).paragraphs) {
        for (const node of paragraph) {
          const key = node.tag === "img" ? stringField(node, "image_key") : "";
          if (key) candidates.push({ key, resourceType: "image", kind: "post_img", fileName: null });
        }
      }
      break;
    default:
      break;
  }
  const refs: FeishuInboundAttachmentRef[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (refs.length >= FEISHU_MAX_INBOUND_ATTACHMENTS) break;
    if (seen.has(candidate.key) || !validFeishuResourcePathId(candidate.key, PROVIDER_FILE_ID_MAX_CHARS)) continue;
    if (options.messageId !== undefined
      && feishuInboundProviderFileId(options.messageId, candidate).length > PROVIDER_FILE_ID_MAX_CHARS) continue;
    seen.add(candidate.key);
    refs.push(candidate);
  }
  return refs;
}

export interface FeishuInboundRenderContext {
  /** The app bot's open_id: an @ of it is written as `@名字` and is never a candidate. */
  botOpenId: string;
  /** How a Feishu member's name is written in the body (F4: `+feishu:"名字"`), already Markdown-safe. */
  outsideLabel(name: string): string;
  maxContentBytes?: number;
}

export type FeishuInboundSenderDecision =
  | { accept: true }
  | { accept: false; reason: "sender_not_user" | "sender_other_tenant" | "sender_unattributable" | "sender_is_own_bot" };

/**
 * 4.3 先过滤: only a user of the install's own tenant is bridged; the app's
 * own bot is dropped too (Feishu does not push it, this is the extra guard).
 * The sender must carry a valid open_id (6.1: the external actor id); a
 * message that cannot be attributed to one user is never committed.
 */
export function decideFeishuInboundSender(
  message: Pick<FeishuReceivedMessage, "sender">,
  install: { tenantKey: string; botOpenId: string },
): FeishuInboundSenderDecision {
  if (message.sender.senderType !== "user") return { accept: false, reason: "sender_not_user" };
  if (message.sender.tenantKey !== install.tenantKey) return { accept: false, reason: "sender_other_tenant" };
  if (!isFeishuOpenId(message.sender.openId)) return { accept: false, reason: "sender_unattributable" };
  if (message.sender.openId === install.botOpenId) {
    return { accept: false, reason: "sender_is_own_bot" };
  }
  return { accept: true };
}

class BodyBuilder {
  text = "";
  readonly candidates: FeishuInboundMentionCandidate[] = [];
  /** [start, end) of every Feishu @ span in `text`, for truncation. */
  readonly spans: Array<{ start: number; end: number }> = [];
  /** [start, end) of each @ of the app's bot in `text`. */
  readonly botSpans: Array<{ start: number; end: number }> = [];

  plain(value: string): void {
    this.text += value;
  }

  mention(value: string, candidate?: { openId: string; name: string }, options: { bot?: boolean } = {}): void {
    const start = this.text.length;
    this.text += value;
    const end = this.text.length;
    this.spans.push({ start, end });
    if (options.bot) this.botSpans.push({ start, end });
    if (candidate) this.candidates.push({ ...candidate, label: value, start, end });
  }
}

function writeMention(
  builder: BodyBuilder,
  mention: FeishuMessageMention | undefined,
  fallbackName: string,
  context: FeishuInboundRenderContext,
): void {
  if (!mention) {
    // An `at` node whose placeholder is not in mentions[]: its own user_name, never a candidate.
    builder.mention(context.outsideLabel(fallbackName));
    return;
  }
  if (mention.key === "@_all" || mention.openId === "all") {
    builder.mention(FEISHU_MENTION_ALL_TEXT);
    return;
  }
  if (mention.openId !== null && mention.openId === context.botOpenId) {
    builder.mention(`@${mention.name}`, undefined, { bot: true });
    return;
  }
  const label = context.outsideLabel(mention.name);
  builder.mention(label, mention.openId ? { openId: mention.openId, name: mention.name } : undefined);
}

function writeTextWithPlaceholders(
  builder: BodyBuilder,
  text: string,
  mentionsByKey: Map<string, FeishuMessageMention>,
  context: FeishuInboundRenderContext,
): void {
  let cursor = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const key = match[0];
    const mention = mentionsByKey.get(key);
    if (!mention && key !== "@_all") continue; // Not a known placeholder: keep it as the author's text.
    builder.plain(text.slice(cursor, match.index));
    writeMention(builder, mention ?? { key, openId: null, name: "", tenantKey: null }, "", context);
    cursor = match.index + key.length;
  }
  builder.plain(text.slice(cursor));
}

function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/gu, "\\$&");
}

/**
 * A destination Raft's Markdown parser reads back as exactly `href`: `&` as
 * `&amp;` (the parser decodes references in a destination), `\\`, `(`, `)`
 * backslash-escaped, unsafe characters percent-encoded.
 */
function escapeLinkDestination(href: string): string {
  return href
    .replace(/&/gu, "&amp;")
    .replace(/[\\()]/gu, "\\$&")
    .replace(/[\s<>\u0000-\u001f\u007f]/gu, (char) => encodeURIComponent(char));
}

function codeFence(text: string): string {
  const longestRun = Math.max(2, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  return "`".repeat(longestRun + 1);
}

type PostNode = Record<string, unknown>;

function stringField(node: PostNode, field: string): string {
  const value = node[field];
  return typeof value === "string" ? value : "";
}

/** A received post's paragraphs: top-level `content`, or the first locale's when keyed by language. */
function postBody(parsed: Record<string, unknown>): { title: string; paragraphs: PostNode[][] } {
  const pick = (record: Record<string, unknown>) => ({
    title: typeof record.title === "string" ? record.title : "",
    paragraphs: Array.isArray(record.content)
      ? record.content.filter(Array.isArray).map((paragraph: unknown[]) => paragraph.filter(
        (node): node is PostNode => !!node && typeof node === "object" && !Array.isArray(node),
      ))
      : [],
  });
  if (Array.isArray(parsed.content)) return pick(parsed);
  const firstLocale = Object.values(parsed).find((value) => value && typeof value === "object" && !Array.isArray(value));
  return firstLocale ? pick(firstLocale as Record<string, unknown>) : { title: "", paragraphs: [] };
}

function writePost(
  builder: BodyBuilder,
  parsed: Record<string, unknown>,
  mentionsByKey: Map<string, FeishuMessageMention>,
  context: FeishuInboundRenderContext,
  attached: ReadonlySet<string>,
): void {
  const { title, paragraphs } = postBody(parsed);
  const lines: Array<() => void> = [];
  if (title.trim()) lines.push(() => builder.plain(`**${title.replace(/[\\*]/gu, "\\$&").replace(/\s*\n\s*/gu, " ")}**`));
  for (const paragraph of paragraphs) {
    lines.push(() => {
      for (const node of paragraph) {
        switch (node.tag) {
          case "text":
            builder.plain(stringField(node, "text"));
            break;
          case "a": {
            const text = stringField(node, "text");
            const href = stringField(node, "href");
            if (HTTP_URL.test(href)) builder.plain(`[${escapeLinkText(text || href)}](${escapeLinkDestination(href)})`);
            else builder.plain(text || href);
            break;
          }
          case "at": {
            const userId = stringField(node, "user_id");
            const mention = userId === "all" || userId === "@_all"
              ? { key: "@_all", openId: "all", name: "", tenantKey: null }
              : mentionsByKey.get(userId);
            writeMention(builder, mention, stringField(node, "user_name"), context);
            break;
          }
          case "code_block": {
            const code = stringField(node, "text").replace(/\n$/u, "");
            const language = stringField(node, "language").replace(/[^A-Za-z0-9_+.-]/gu, "").toLowerCase();
            const fence = codeFence(code);
            builder.plain(`\n${fence}${language}\n${code}\n${fence}\n`);
            break;
          }
          case "emotion":
            builder.plain("[表情]");
            break;
          case "img":
            // ② inbound: an image that became a Raft attachment has no placeholder.
            if (!attached.has(stringField(node, "image_key"))) builder.plain("[图片]");
            break;
          case "media":
            builder.plain("[视频]");
            break;
          case "hr":
            builder.plain("\n\n---\n");
            break;
          case "md":
            writeTextWithPlaceholders(builder, stringField(node, "text"), mentionsByKey, context);
            break;
          default:
            builder.plain(stringField(node, "text"));
        }
      }
    });
  }
  lines.forEach((write, index) => {
    if (index > 0) builder.plain("\n");
    write();
  });
}

/** `[飞书图片消息，暂不支持同步]` and friends (4.3: never dropped silently). */
export function feishuUnsupportedMessageNotice(messageType: string): string {
  const names: Record<string, string> = {
    image: "图片",
    file: "文件",
    audio: "语音",
    media: "视频",
    sticker: "表情包",
    interactive: "卡片",
    share_chat: "群名片",
    share_user: "个人名片",
    merge_forward: "合并转发",
    location: "位置",
  };
  const name = names[messageType] ?? messageType.replace(/[^A-Za-z0-9_]/gu, "").slice(0, 32);
  return `[飞书${name}消息，暂不支持同步]`;
}

function truncateToBytes(builder: BodyBuilder, maxBytes: number): boolean {
  if (Buffer.byteLength(builder.text, "utf8") <= maxBytes) return false;
  const budget = maxBytes - Buffer.byteLength(TRUNCATION_MARK, "utf8");
  let cut = 0;
  let bytes = 0;
  for (const char of builder.text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    cut += char.length;
  }
  // Never cut through a Feishu @ span: end before it.
  for (const span of builder.spans) {
    if (span.start < cut && cut < span.end) cut = span.start;
  }
  const kept = builder.text.slice(0, cut);
  builder.text = kept + TRUNCATION_MARK;
  const spans = builder.spans.filter((span) => span.end <= cut);
  builder.spans.splice(0, builder.spans.length, ...spans);
  const remaining = builder.candidates.filter((candidate) => candidate.end <= cut);
  builder.candidates.splice(0, builder.candidates.length, ...remaining);
  const botSpans = builder.botSpans.filter((span) => span.end <= cut);
  builder.botSpans.splice(0, builder.botSpans.length, ...botSpans);
  return true;
}

/** For each bot @ still in the body: the text after it, up to the next Feishu @ span or the end of the body. */
function textsAfterBotMention(builder: BodyBuilder): string[] {
  return builder.botSpans.map((bot) => {
    const next = builder.spans.filter((span) => span.start >= bot.end).reduce((min, span) => Math.min(min, span.start), builder.text.length);
    return builder.text.slice(bot.end, next);
  });
}

/** Where the text after each bot @ starts in mentionScanText (each Feishu @ span there is one space). */
function botMentionScanStarts(builder: BodyBuilder): number[] {
  return builder.botSpans.map((bot) => bot.end - builder.spans
    .filter((span) => span.end <= bot.end)
    .reduce((shrunk, span) => shrunk + (span.end - span.start - 1), 0));
}

function mentionScanText(builder: BodyBuilder): string {
  let scan = "";
  let cursor = 0;
  for (const span of builder.spans) {
    scan += `${builder.text.slice(cursor, span.start)} `;
    cursor = span.end;
  }
  return scan + builder.text.slice(cursor);
}

/** 4.3: render one received message (already past decideFeishuInboundSender). */
export function renderFeishuInboundMessage(
  message: Pick<FeishuReceivedMessage, "messageType" | "content" | "mentions" | "rootId"> & {
    /**
     * ② inbound: the keys the hand-off listed as Raft attachments (the normalized body's `attachmentKeys`). Their
     * placeholders are dropped; a message that is only such files reads FEISHU_ATTACHMENT_ONLY_TEXT. Absent (a
     * body handed off before files were brought in): every file keeps its placeholder.
     */
    attachmentKeys?: readonly string[];
  },
  context: FeishuInboundRenderContext,
): FeishuInboundRender {
  const attached = new Set(message.attachmentKeys ?? []);
  const builder = new BodyBuilder();
  const mentionsByKey = new Map(message.mentions.map((mention) => [mention.key, mention]));
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    parsed = null;
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  let unsupportedType = false;
  if (message.messageType === "text" && record && typeof record.text === "string") {
    writeTextWithPlaceholders(builder, record.text, mentionsByKey, context);
  } else if (message.messageType === "post" && record) {
    writePost(builder, record, mentionsByKey, context, attached);
    // A post that was only images: the body of a file-only message.
    if (attached.size > 0 && builder.text.trim() === "" && builder.spans.length === 0) builder.text = FEISHU_ATTACHMENT_ONLY_TEXT;
  } else if (
    attached.size > 0
    && feishuInboundAttachmentRefs({ messageType: message.messageType, content: message.content })
      .some((ref) => ref.kind !== "post_img" && attached.has(ref.key))
  ) {
    // An image, file, video or voice message whose file became a Raft attachment.
    builder.plain(FEISHU_ATTACHMENT_ONLY_TEXT);
  } else {
    unsupportedType = true;
    builder.plain(feishuUnsupportedMessageNotice(message.messageType));
  }
  const truncated = truncateToBytes(builder, context.maxContentBytes ?? FEISHU_MAX_INBOUND_CONTENT_BYTES);
  return {
    text: builder.text,
    candidates: builder.candidates,
    mentionScanText: mentionScanText(builder),
    providerThreadId: message.rootId,
    unsupportedType,
    truncated,
    botMentioned: builder.botSpans.length > 0,
    textsAfterBotMention: textsAfterBotMention(builder),
    botMentionScanStarts: botMentionScanStarts(builder),
  };
}
