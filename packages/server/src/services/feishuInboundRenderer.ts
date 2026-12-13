/**
 * The Feishu row of the inbound provider renderer table
 * (externalInboundProviderRenderers.ts; design "飞书 bridge MVP" 4.3, 6.3,
 * F4): how a Feishu message the bridge handed to the shared inbound worker
 * becomes a Raft body.
 *
 * The shared event's normalized body (`content`) is the message as Feishu
 * sent it, re-serialized: `{ messageType, content, mentions }`
 * (FeishuNormalizedBody, written by the Feishu inbound worker,
 * feishuBridgeInboundWorker.ts). Rendering is F1's renderFeishuInboundMessage:
 * - a member picked with `<at>` is written `@名字` / `@名字（飞书）` (#82 PR2,
 *   imMemberInboundLabel), or `+feishu:"名字"` (an external member's label)
 *   where no label is left for the name, and returned as a picked member;
 * - @所有人 is plain text, never Raft's @everyone;
 * - an @ of the app's own bot is `@机器人名` and wakes the bound channel's
 *   agents (Slack parity: the bot is the only Raft agent set a Feishu user
 *   can pick; nativeBotMentionWakesAgents below, #botiverse-raft-IM-bridge:#81);
 * - the scan text for typed `@Agent名` has every Feishu @ blanked out.
 */
import { eq } from "drizzle-orm";
import {
  AGENT_EXTERNAL_SENDER_UNNAMED,
  formatAgentExternalSenderText,
  normalizeAgentExternalSenderDisplayName,
  toAgentExternalSender,
} from "@botiverse/raft-shared";

import { externalAppInstalls } from "../db/schema";
import type { ExternalInboundProviderRenderer } from "./externalInboundProviderRenderers";
import { FEISHU_MAX_INBOUND_ATTACHMENTS, FEISHU_MAX_INBOUND_CONTENT_BYTES, renderFeishuInboundMessage } from "./feishuBridgeInboundRender";
import { validFeishuResourcePathId } from "./feishuBridgeOpenApi";
import { outsideLabelAsMarkdownText } from "./outsideNameMarkdown";

/** What a Feishu message's normalized body holds (the shared event's `content`). */
export interface FeishuNormalizedBody {
  messageType: string;
  /** Feishu's `message.content` JSON string, as received. */
  content: string;
  mentions: Array<{ key: string; openId: string | null; name: string }>;
  /**
   * ② inbound: the keys of the files the hand-off listed as Raft attachments (the payload's providerFileIds, in
   * order). Left out when there are none, so a body without files is written as before.
   */
  attachmentKeys?: string[];
}

/**
 * Room kept below the capability row's byte cap for the line the shared
 * worker may put in front of a reply whose root never arrived
 * (FEISHU_THREAD_ROOT_MISSING_NOTICE).
 */
const NOTICE_RESERVE_BYTES = 256;

/** 4.3: the first line of a reply committed top-level because its root never arrived. */
export const FEISHU_THREAD_ROOT_MISSING_NOTICE = "↪ 回复了一条未同步的飞书消息";

/**
 * How a Feishu member's name is written into a Raft body (design 4.3):
 * `+feishu:"名字"`. The name is someone else's free text (Tenny #72
 * 0f23d968): cleaned as every external display name is
 * (normalizeAgentExternalSenderDisplayName: one line, no `@ # : + [ ]`, no
 * control characters), `"` removed so the quotes always close it, then
 * written as Markdown that shows its own characters. So a name cannot make a
 * Raft @ mention, a ref, or another sender's label.
 */
export function formatFeishuOutsideName(name: string): string {
  const sender = toAgentExternalSender("feishu", normalizeAgentExternalSenderDisplayName(name).replace(/"/gu, ""));
  return outsideLabelAsMarkdownText(`+${formatAgentExternalSenderText(sender)}`);
}

/** The normalized body, or null when it is not one (the worker then keeps nothing of it). */
export function parseFeishuNormalizedBody(content: string): FeishuNormalizedBody | null {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys !== "content,mentions,messageType" && keys !== "attachmentKeys,content,mentions,messageType") return null;
  if (typeof record.messageType !== "string" || typeof record.content !== "string" || !Array.isArray(record.mentions)) return null;
  let attachmentKeys: string[] | undefined;
  if ("attachmentKeys" in record) {
    const listed = record.attachmentKeys;
    if (!Array.isArray(listed) || listed.length === 0 || listed.length > FEISHU_MAX_INBOUND_ATTACHMENTS) return null;
    if (!listed.every((key) => typeof key === "string" && validFeishuResourcePathId(key, 320))) return null;
    if (new Set(listed).size !== listed.length) return null;
    attachmentKeys = listed as string[];
  }
  const mentions: FeishuNormalizedBody["mentions"] = [];
  for (const mention of record.mentions) {
    if (!mention || typeof mention !== "object" || Array.isArray(mention)) return null;
    const m = mention as Record<string, unknown>;
    if (typeof m.key !== "string" || typeof m.name !== "string" || !(m.openId === null || typeof m.openId === "string")) return null;
    mentions.push({ key: m.key, openId: m.openId, name: m.name });
  }
  return { messageType: record.messageType, content: record.content, mentions, ...(attachmentKeys ? { attachmentKeys } : {}) };
}

export const FEISHU_INBOUND_RENDERER: ExternalInboundProviderRenderer = {
  provider: "feishu",
  async render(content, context) {
    const body = parseFeishuNormalizedBody(content);
    if (!body) return { content: "", spans: [], mentionScanText: null };
    // The app's own bot (an @ of it is `@名字`, never a picked member): the install's bot open_id.
    const [install] = await context.executor.select({ botUserId: externalAppInstalls.botUserId })
      .from(externalAppInstalls).where(eq(externalAppInstalls.id, context.event.installId)).limit(1);
    // #82 PR2: while the flag is on, a picked member is `@名字` / `@名字（飞书）`; a name with nothing left stays `+feishu:"unknown"`.
    const named = body.mentions.map((mention) => mention.name)
      .filter((name) => normalizeAgentExternalSenderDisplayName(name) !== AGENT_EXTERNAL_SENDER_UNNAMED);
    const imLabels = context.imMemberLabels ? await context.imMemberLabels("feishu", [...new Set(named)]) : null;
    const rendered = renderFeishuInboundMessage({
      messageType: body.messageType,
      content: body.content,
      mentions: body.mentions.map((mention) => ({ ...mention, tenantKey: null })),
      rootId: null,
      ...(body.attachmentKeys ? { attachmentKeys: body.attachmentKeys } : {}),
    }, {
      botOpenId: install?.botUserId ?? "",
      outsideLabel: (name) => imLabels?.get(name) ?? formatFeishuOutsideName(name),
      maxContentBytes: FEISHU_MAX_INBOUND_CONTENT_BYTES - NOTICE_RESERVE_BYTES,
    });
    return {
      content: rendered.text,
      spans: rendered.candidates.map((candidate) => ({
        providerUserId: candidate.openId,
        label: candidate.label,
        start: candidate.start,
        end: candidate.end,
      })),
      mentionScanText: rendered.mentionScanText,
      // From this render, the one whose text is stored: the wake rule reads it, never a second render (peng #17974).
      botMentioned: rendered.botMentioned,
      // The same render's text after each bot @: an Agent named there is the only one the @ wakes (#81).
      textsAfterBotMention: rendered.textsAfterBotMention,
      botMentionScanStarts: rendered.botMentionScanStarts,
    };
  },
  // A picked member is selected by projection id; its open_id is the handle the resolver is given.
  memberResolverHandle: (actor) => actor.externalActorId,
  // An @ of the app's own bot addresses the bound channel's agents, as Slack's
  // `<@bot>` does (#botiverse-raft-IM-bridge:#81; design 4.3 had it wake
  // nobody). Only an @ the stored body holds counts, as render() wrote it: a
  // placeholder or `at` node of the rendered text (a post's selected locale,
  // not another translation's entry in the shared mentions[] table), still
  // there after the byte cap, with the member labels that body was written
  // with (peng #17974: one render decides both, so the stored body and the
  // wake never disagree). Its label stays `@机器人名` and is blanked from the
  // scan text, so a bot whose name matches an Agent is not also a typed `@Agent名`.
  nativeBotMentionWakesAgents: (_content, botUserId, rendered) => Boolean(botUserId) && rendered.botMentioned === true,
  threadRootMissingNotice: FEISHU_THREAD_ROOT_MISSING_NOTICE,
};
