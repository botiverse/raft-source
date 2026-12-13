import { parseRaftMarkdown } from "@botiverse/raft-shared";
import { describe, expect, test } from "vitest";

import { type FeishuMessageMention, parseFeishuCallback } from "./feishuBridgeEvents";
import { createFeishuEventSender } from "./feishuBridgeFakeServer.testkit";
import {
  decideFeishuInboundSender,
  FEISHU_ATTACHMENT_ONLY_TEXT,
  FEISHU_MAX_INBOUND_CONTENT_BYTES,
  renderFeishuInboundMessage,
} from "./feishuBridgeInboundRender";
import { parseFeishuNormalizedBody } from "./feishuInboundRenderer";

const BOT = "ou_bot";
const context = { botOpenId: BOT, outsideLabel: (name: string) => `+feishu:"${name}"` };

function mention(key: string, openId: string, name: string): FeishuMessageMention {
  return { key, openId, name, tenantKey: "t" };
}

function render(messageType: string, content: unknown, mentions: FeishuMessageMention[] = [], rootId: string | null = null) {
  return renderFeishuInboundMessage({ messageType, content: JSON.stringify(content), mentions, rootId }, context);
}

describe("sender filter (4.3)", () => {
  const install = { tenantKey: "t", botOpenId: BOT };
  test.each([
    [{ openId: "ou_a", senderType: "user", tenantKey: "t" }, { accept: true }],
    [{ openId: "ou_a", senderType: "app", tenantKey: "t" }, { accept: false, reason: "sender_not_user" }],
    [{ openId: "ou_a", senderType: "user", tenantKey: "other" }, { accept: false, reason: "sender_other_tenant" }],
    [{ openId: "ou_a", senderType: "user", tenantKey: null }, { accept: false, reason: "sender_other_tenant" }],
    [{ openId: BOT, senderType: "user", tenantKey: "t" }, { accept: false, reason: "sender_is_own_bot" }],
    [{ openId: null, senderType: "user", tenantKey: "t" }, { accept: false, reason: "sender_unattributable" }],
    [{ openId: "on_union_not_open", senderType: "user", tenantKey: "t" }, { accept: false, reason: "sender_unattributable" }],
    [{ openId: "ou_", senderType: "user", tenantKey: "t" }, { accept: false, reason: "sender_unattributable" }],
  ])("%j", (sender, decision) => {
    expect(decideFeishuInboundSender({ sender }, install)).toEqual(decision);
  });

  test("parse → decision: a same-tenant user without sender_id is not committable; with an open_id it is", () => {
    const sender = createFeishuEventSender({ encryptKey: "k", verificationToken: "v", appId: "cli_a", tenantKey: "t" });
    const event = sender.messageReceived({ messageId: "om_1", chatId: "oc_1", senderOpenId: "ou_alice", content: { text: "hi" } });
    const decide = (payload: Record<string, unknown>) => {
      const parsed = parseFeishuCallback(payload);
      if (parsed.kind !== "event" || parsed.event.kind !== "message_received") throw new Error(JSON.stringify(parsed));
      return decideFeishuInboundSender(parsed.event.message, install);
    };
    expect(decide(event)).toEqual({ accept: true });
    const withoutId = structuredClone(event) as { event: { sender: Record<string, unknown> } };
    delete withoutId.event.sender.sender_id;
    expect(decide(withoutId)).toEqual({ accept: false, reason: "sender_unattributable" });
    const withoutOpenId = structuredClone(event) as { event: { sender: { sender_id: Record<string, unknown> } } };
    delete withoutOpenId.event.sender.sender_id.open_id;
    expect(decide(withoutOpenId)).toEqual({ accept: false, reason: "sender_unattributable" });
  });
});

describe("text messages", () => {
  test("placeholders become labels and candidates with exact offsets", () => {
    const result = render("text", { text: "hi @_user_1 and @_user_2!" }, [
      mention("@_user_1", "ou_bob", "Bob"),
      mention("@_user_2", "ou_cy", "Cy Z"),
    ]);
    expect(result.text).toBe("hi +feishu:\"Bob\" and +feishu:\"Cy Z\"!");
    expect(result.candidates).toEqual([
      { openId: "ou_bob", name: "Bob", label: "+feishu:\"Bob\"", start: 3, end: 16 },
      { openId: "ou_cy", name: "Cy Z", label: "+feishu:\"Cy Z\"", start: 21, end: 35 },
    ]);
    for (const candidate of result.candidates) expect(result.text.slice(candidate.start, candidate.end)).toBe(candidate.label);
    expect(result.unsupportedType).toBe(false);
  });

  test("@_user_10 is not read as @_user_1 + 0", () => {
    const result = render("text", { text: "@_user_10 @_user_1" }, [mention("@_user_1", "ou_one", "One"), mention("@_user_10", "ou_ten", "Ten")]);
    expect(result.text).toBe("+feishu:\"Ten\" +feishu:\"One\"");
  });

  test("@所有人 stays plain text and is no candidate", () => {
    const viaKey = render("text", { text: "@_all look" });
    expect(viaKey.text).toBe("@所有人 look");
    expect(viaKey.candidates).toEqual([]);
    const viaMention = render("text", { text: "@_user_1 look" }, [mention("@_user_1", "all", "所有人")]);
    expect(viaMention.text).toBe("@所有人 look");
    expect(viaMention.candidates).toEqual([]);
  });

  test("@ of the app bot is `@名字`, no candidate, and hidden from the @Agent scan", () => {
    const result = render("text", { text: "@_user_1 ping @Helper" }, [mention("@_user_1", BOT, "Helper")]);
    expect(result.text).toBe("@Helper ping @Helper");
    expect(result.candidates).toEqual([]);
    // Only the author's own typed `@Helper` is left for the shared worker's @Agent lookup.
    expect(result.mentionScanText).toBe("  ping @Helper");
  });

  test("an unknown placeholder is the author's text", () => {
    expect(render("text", { text: "@_user_3 x" }).text).toBe("@_user_3 x");
  });

  test("thread root is carried through", () => {
    expect(render("text", { text: "r" }, [], "om_root").providerThreadId).toBe("om_root");
    expect(render("text", { text: "r" }).providerThreadId).toBeNull();
  });
});

describe("post messages (4.3 node table)", () => {
  test("title, text, links, at, code block, emotion, img, media, hr, md", () => {
    const result = render("post", {
      title: "Weekly *notes*",
      content: [
        [{ tag: "text", text: "see " }, { tag: "a", text: "docs", href: "https://example.com/a(b)" }, { tag: "text", text: " ok" }],
        [{ tag: "a", text: "bad", href: "javascript:alert(1)" }, { tag: "text", text: " " }, { tag: "a", text: "[x]", href: "http://e.com" }],
        [{ tag: "at", user_id: "@_user_1", user_name: "Bob" }, { tag: "text", text: " " }, { tag: "at", user_id: "all", user_name: "所有人" }],
        [{ tag: "code_block", language: "GO", text: "fmt.Println(\"```\")\n" }],
        [{ tag: "emotion", emoji_type: "SMILE" }, { tag: "img", image_key: "img_1" }, { tag: "media", file_key: "f", image_key: "i" }],
        [{ tag: "hr" }],
        [{ tag: "md", text: "**bold** @_user_1" }],
      ],
    }, [mention("@_user_1", "ou_bob", "Bob")]);
    expect(result.text).toBe([
      "**Weekly \\*notes\\***",
      "see [docs](https://example.com/a\\(b\\)) ok",
      "bad [\\[x\\]](http://e.com)",
      "+feishu:\"Bob\" @所有人",
      "\n````go\nfmt.Println(\"```\")\n````\n",
      "[表情][图片][视频]",
      "\n\n---\n",
      "**bold** +feishu:\"Bob\"",
    ].join("\n"));
    expect(result.candidates.map((candidate) => candidate.openId)).toEqual(["ou_bob", "ou_bob"]);
    // Raft's own parser reads the link back with Feishu's exact href.
    const urls: string[] = [];
    const walk = (node: { type: string; url?: string; children?: unknown[] }) => {
      if (node.type === "link") urls.push(node.url!);
      for (const child of node.children ?? []) walk(child as typeof node);
    };
    walk(parseRaftMarkdown(result.text) as unknown as { type: string; children?: unknown[] });
    expect(urls).toEqual(["https://example.com/a(b)", "http://e.com"]);
    for (const candidate of result.candidates) expect(result.text.slice(candidate.start, candidate.end)).toBe(candidate.label);
  });

  test("a link's href round-trips exactly through Raft's parser: references, parentheses, spaces", () => {
    const hrefs = [
      "https://e.com/catalog/AT&amp;T_(2)",
      "https://e.com/q?a=1&b=2&lt=3",
      "https://e.com/a(b(c))\\d",
      "https://e.com/%20x",
    ];
    for (const href of hrefs) {
      const result = render("post", { content: [[{ tag: "a", text: "t", href }]] });
      const urls: string[] = [];
      const walk = (node: { type: string; url?: string; children?: unknown[] }) => {
        if (node.type === "link") urls.push(node.url!);
        for (const child of node.children ?? []) walk(child as typeof node);
      };
      walk(parseRaftMarkdown(result.text) as unknown as { type: string; children?: unknown[] });
      expect(urls, href).toEqual([href]);
    }
  });

  test("a post keyed by language reads its first locale", () => {
    const result = render("post", { zh_cn: { title: "", content: [[{ tag: "text", text: "中文" }]] }, en_us: { content: [[{ tag: "text", text: "en" }]] } });
    expect(result.text).toBe("中文");
  });

  test("an `at` node not in mentions[] keeps its user_name and is no candidate", () => {
    const result = render("post", { content: [[{ tag: "at", user_id: "@_user_9", user_name: "Ghost" }]] });
    expect(result.text).toBe("+feishu:\"Ghost\"");
    expect(result.candidates).toEqual([]);
  });
});

describe("other message types", () => {
  test.each([
    ["image", "[飞书图片消息，暂不支持同步]"],
    ["file", "[飞书文件消息，暂不支持同步]"],
    ["interactive", "[飞书卡片消息，暂不支持同步]"],
    ["sticker", "[飞书表情包消息，暂不支持同步]"],
    ["new_kind<x>", "[飞书new_kindx消息，暂不支持同步]"],
  ])("%s", (messageType, text) => {
    const result = render(messageType, { image_key: "img" });
    expect(result).toMatchObject({ text, unsupportedType: true, candidates: [] });
  });

  test("② a file that became a Raft attachment has no placeholder: the body of a file-only message is [Attachment] (as Slack's)", () => {
    const attached = (messageType: string, content: unknown, attachmentKeys: string[]) =>
      renderFeishuInboundMessage({ messageType, content: JSON.stringify(content), mentions: [], rootId: null, attachmentKeys }, context);
    expect(FEISHU_ATTACHMENT_ONLY_TEXT).toBe("[Attachment]");
    expect(attached("image", { image_key: "img_1" }, ["img_1"])).toMatchObject({ text: "[Attachment]", unsupportedType: false });
    expect(attached("file", { file_key: "file_1", file_name: "a.pdf" }, ["file_1"])).toMatchObject({ text: "[Attachment]", unsupportedType: false });
    expect(attached("media", { file_key: "file_2", image_key: "img_cover" }, ["file_2"])).toMatchObject({ text: "[Attachment]" });
    expect(attached("audio", { file_key: "file_3", duration: 1 }, ["file_3"])).toMatchObject({ text: "[Attachment]" });
    // The cover of a video is not its file; a key the hand-off did not list keeps the notice.
    expect(attached("media", { file_key: "file_2", image_key: "img_cover" }, ["img_cover"]).text).toBe("[飞书视频消息，暂不支持同步]");
    expect(attached("image", { image_key: "img_1" }, ["img_other"]).text).toBe("[飞书图片消息，暂不支持同步]");
    // A sticker is never a file: always its notice.
    expect(attached("sticker", { file_key: "file_s" }, ["file_s"])).toMatchObject({ text: "[飞书表情包消息，暂不支持同步]", unsupportedType: true });
    // Without attachmentKeys (a body handed off before files came in), every placeholder stays.
    expect(render("image", { image_key: "img_1" }).text).toBe("[飞书图片消息，暂不支持同步]");
  });

  test("② a post: an attached img node leaves no [图片]; one past the 10 listed keeps it; a post of only images is [Attachment]", () => {
    const keys = Array.from({ length: 11 }, (_, index) => `img_${index}`);
    const withText = renderFeishuInboundMessage({
      messageType: "post",
      content: JSON.stringify({ title: "", content: [[{ tag: "text", text: "look " }, ...keys.map((key) => ({ tag: "img", image_key: key }))], [{ tag: "media", file_key: "f", image_key: "i" }]] }),
      mentions: [],
      rootId: null,
      attachmentKeys: keys.slice(0, 10),
    }, context);
    expect(withText.text).toBe("look [图片]\n[视频]");
    const onlyImages = renderFeishuInboundMessage({
      messageType: "post",
      content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "img", image_key: "img_a" }], [{ tag: "img", image_key: "img_b" }]] } }),
      mentions: [],
      rootId: null,
      attachmentKeys: ["img_a", "img_b"],
    }, context);
    expect(onlyImages.text).toBe(FEISHU_ATTACHMENT_ONLY_TEXT);
  });

  test("② the normalized body carries the attached keys, strictly; a body without them reads as before", () => {
    const base = { messageType: "image", content: "{\"image_key\":\"img_1\"}", mentions: [] };
    expect(parseFeishuNormalizedBody(JSON.stringify(base))).toEqual(base);
    expect(parseFeishuNormalizedBody(JSON.stringify({ ...base, attachmentKeys: ["img_1"] }))).toEqual({ ...base, attachmentKeys: ["img_1"] });
    for (const attachmentKeys of [[], ["img_1", "img_1"], ["../x"], ["a:b"], [1], Array.from({ length: 11 }, (_, i) => `img_${i}`), "img_1"]) {
      expect(parseFeishuNormalizedBody(JSON.stringify({ ...base, attachmentKeys }))).toBeNull();
    }
  });

  test("text whose content is not the text shape is not dropped silently", () => {
    expect(renderFeishuInboundMessage({ messageType: "text", content: "not json", mentions: [], rootId: null }, context))
      .toMatchObject({ text: "[飞书text消息，暂不支持同步]", unsupportedType: true });
  });
});

describe("length cap", () => {
  test("cut to the byte cap on a code point boundary, never through a label", () => {
    const head = "好".repeat(10);
    const result = renderFeishuInboundMessage({
      messageType: "text",
      content: JSON.stringify({ text: `${head}@_user_1 tail` }),
      mentions: [mention("@_user_1", "ou_bob", "Bob")],
      rootId: null,
    }, { ...context, maxContentBytes: 40 });
    expect(result.truncated).toBe(true);
    expect(result.text).toBe(`${head}…`);
    expect(result.candidates).toEqual([]);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(40);
  });

  test("the default cap is 128 000 bytes", () => {
    const result = render("text", { text: "é".repeat(70_000) });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(FEISHU_MAX_INBOUND_CONTENT_BYTES);
    expect(result.text.endsWith("é…")).toBe(true);
  });
});

describe("text after a bot @ (#81: `@机器人 Kirby 帮我看下` wakes only Kirby)", () => {
  test("each bot @'s following text, up to the next Feishu @ or the end; none without a bot @", () => {
    const result = render("text", { text: "@_user_1 Kirby 帮我看下 @_user_2 和 @_user_1 小助手" }, [
      mention("@_user_1", BOT, "Raft 小助手"),
      mention("@_user_2", "ou_member", "张三"),
    ]);
    expect(result.text).toBe("@Raft 小助手 Kirby 帮我看下 +feishu:\"张三\" 和 @Raft 小助手 小助手");
    expect(result.textsAfterBotMention).toEqual([" Kirby 帮我看下 ", " 小助手"]);
    // Each starts in the scan text right after the one space that stands for its bot @.
    for (const [index, start] of result.botMentionScanStarts.entries()) {
      expect(result.mentionScanText.slice(start, start + result.textsAfterBotMention[index]!.length)).toBe(result.textsAfterBotMention[index]);
      expect(result.mentionScanText[start - 1]).toBe(" ");
    }
    expect(result.botMentionScanStarts).toHaveLength(2);
    expect(render("text", { text: "@_user_2 Kirby" }, [mention("@_user_2", "ou_member", "张三")]).textsAfterBotMention).toEqual([]);
    expect(render("text", { text: "@_user_1" }, [mention("@_user_1", BOT, "Raft")]).textsAfterBotMention).toEqual([""]);
  });

  test("a post: the bot `at` node's following text in the stored locale", () => {
    const result = render("post", { zh_cn: { title: "", content: [[
      { tag: "at", user_id: "@_user_1", user_name: "Raft" }, { tag: "text", text: " Kirby 看下" },
    ]] } }, [mention("@_user_1", BOT, "Raft")]);
    expect(result.botMentioned).toBe(true);
    expect(result.textsAfterBotMention).toEqual([" Kirby 看下"]);
  });
});
