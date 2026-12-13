/**
 * Feishu (飞书) callback events, parsed from the decrypted JSON (design
 * "飞书 bridge MVP" v5, 2.2 A4/A5, 2.3, 4.2). Pure; nothing calls it yet
 * (the callback route is F3, the inbound worker F4).
 *
 * - url_verification (no `schema`): `{challenge, token, type}`
 *   https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server
 * - Every other callback is the 2.0 envelope `{schema: "2.0", header, event}`
 *   https://open.feishu.cn/document/server-docs/event-subscription-guide/overview
 * - The events the bridge subscribes to (4.2):
 *   im.message.receive_v1 https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
 *   im.chat.member.bot.added_v1 https://open.feishu.cn/document/server-docs/group/chat-member/event/added-2
 *   im.chat.member.bot.deleted_v1 https://open.feishu.cn/document/server-docs/group/chat-member/event/deleted
 *   im.chat.disbanded_v1 https://open.feishu.cn/document/server-docs/group/chat/events/disbanded
 *   and, for Feishu reactions in Raft (#botiverse-raft-IM-bridge:#81 ③), the two reaction events (no chat_id:
 *   the callback finds the chat from the message):
 *   im.message.reaction.created_v1 https://open.feishu.cn/document/server-docs/im-v1/message-reaction/events/created
 *   im.message.reaction.deleted_v1 https://open.feishu.cn/document/server-docs/im-v1/message-reaction/events/deleted
 *
 * Any other event type parses as `unsupported` (2.2 A5 writes a discard
 * receipt and answers 200). A subscribed type whose body does not have the
 * fields the bridge reads parses as `malformed`.
 */
import { z } from "zod";

import { feishuSecretEquals } from "./feishuBridgeCrypto";

export const FEISHU_MESSAGE_RECEIVE_EVENT = "im.message.receive_v1";
export const FEISHU_BOT_ADDED_EVENT = "im.chat.member.bot.added_v1";
export const FEISHU_BOT_DELETED_EVENT = "im.chat.member.bot.deleted_v1";
export const FEISHU_CHAT_DISBANDED_EVENT = "im.chat.disbanded_v1";
export const FEISHU_REACTION_CREATED_EVENT = "im.message.reaction.created_v1";
export const FEISHU_REACTION_DELETED_EVENT = "im.message.reaction.deleted_v1";
/** The reaction events: ordered with the chat's messages, never a pair lifecycle change. */
export const FEISHU_REACTION_EVENT_TYPES = [FEISHU_REACTION_CREATED_EVENT, FEISHU_REACTION_DELETED_EVENT] as const;

export const FEISHU_SUBSCRIBED_EVENT_TYPES = [
  FEISHU_MESSAGE_RECEIVE_EVENT,
  FEISHU_BOT_ADDED_EVENT,
  FEISHU_BOT_DELETED_EVENT,
  FEISHU_CHAT_DISBANDED_EVENT,
  ...FEISHU_REACTION_EVENT_TYPES,
] as const;
export type FeishuSubscribedEventType = (typeof FEISHU_SUBSCRIBED_EVENT_TYPES)[number];

/**
 * An open_id: the app-scoped user id the bridge stores as the external actor
 * (6.1). Feishu's open_ids start with `ou_`.
 * https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/introduction
 */
const FEISHU_OPEN_ID = /^ou_[A-Za-z0-9_-]{1,128}$/u;

export function isFeishuOpenId(value: string | null | undefined): value is string {
  return typeof value === "string" && FEISHU_OPEN_ID.test(value);
}

/** 2.2 B1: a challenge longer than this is refused. */
export const FEISHU_MAX_CHALLENGE_CHARS = 4096;

const nonEmpty = z.string().min(1).max(512);

const userIdSchema = z.object({
  open_id: z.string().max(512).optional(),
  union_id: z.string().max(512).optional(),
  user_id: z.string().max(512).nullish(),
});

const headerSchema = z.object({
  event_id: nonEmpty,
  event_type: nonEmpty,
  create_time: z.string().max(32).optional(),
  token: z.string().max(512),
  app_id: nonEmpty,
  tenant_key: nonEmpty,
});

const envelopeSchema = z.object({
  schema: z.literal("2.0"),
  header: headerSchema,
  event: z.record(z.string(), z.unknown()),
});

/** A stored event's header: F3 removed `token` before sealing it. */
const storedEnvelopeSchema = z.object({
  schema: z.literal("2.0"),
  header: headerSchema.omit({ token: true }),
  event: z.record(z.string(), z.unknown()),
});

const mentionSchema = z.object({
  key: z.string().max(64),
  id: userIdSchema.optional(),
  name: z.string().max(1024).optional(),
  tenant_key: z.string().max(512).optional(),
});

const messageReceiveSchema = z.object({
  sender: z.object({
    sender_id: userIdSchema.optional(),
    sender_type: z.string().max(64),
    tenant_key: z.string().max(512).optional(),
  }),
  message: z.object({
    message_id: nonEmpty,
    root_id: z.string().max(512).nullish(),
    parent_id: z.string().max(512).nullish(),
    thread_id: z.string().max(512).nullish(),
    create_time: z.string().max(32).optional(),
    chat_id: nonEmpty,
    chat_type: z.string().max(64).optional(),
    message_type: nonEmpty,
    content: z.string(),
    mentions: z.array(mentionSchema).max(1000).nullish(),
  }),
});

/** A reaction added or taken back. `action_time` is milliseconds since the epoch, as a string (15 digits at most: a date). */
const reactionSchema = z.object({
  message_id: nonEmpty,
  reaction_type: z.object({ emoji_type: z.string().min(1).max(160) }),
  operator_type: z.string().max(64),
  user_id: userIdSchema.optional(),
  action_time: z.string().regex(/^[1-9][0-9]{0,14}$/u),
});

const chatLifecycleSchema = z.object({
  chat_id: nonEmpty,
  operator_id: userIdSchema.optional(),
  external: z.boolean().optional(),
  operator_tenant_key: z.string().max(512).optional(),
  name: z.string().max(1024).optional(),
});

export interface FeishuEventHeader {
  eventId: string;
  eventType: string;
  createTimeMs: string | null;
  token: string;
  appId: string;
  tenantKey: string;
}

export interface FeishuMessageMention {
  /** The placeholder in the message text, e.g. `@_user_1`. */
  key: string;
  /** Mentioned user's open_id; `"all"` for @所有人 where Feishu reports it that way. */
  openId: string | null;
  name: string;
  tenantKey: string | null;
}

export interface FeishuReceivedMessage {
  messageId: string;
  rootId: string | null;
  parentId: string | null;
  threadId: string | null;
  createTimeMs: string | null;
  chatId: string;
  chatType: string | null;
  messageType: string;
  /** The JSON string Feishu sends in `message.content`; parsed by the renderer. */
  content: string;
  mentions: FeishuMessageMention[];
  sender: {
    openId: string | null;
    senderType: string;
    tenantKey: string | null;
  };
}

export interface FeishuMessageReaction {
  operation: "add" | "remove";
  messageId: string;
  emojiType: string;
  /** `user` for a person; `app` for an app (the bot's own reactions among them). */
  operatorType: string;
  /** The person's open_id; null when the operator is not a person. */
  operatorOpenId: string | null;
  /** When it was added or taken back, in milliseconds (a safe integer). */
  actionTimeMs: number;
}

export interface FeishuChatLifecycle {
  chatId: string;
  external: boolean | null;
  operatorOpenId: string | null;
  operatorTenantKey: string | null;
}

/** A stored event's header (no Verification Token). */
export type FeishuStoredEventHeader = Omit<FeishuEventHeader, "token">;

type FeishuEventOf<H extends FeishuStoredEventHeader> =
  | { kind: "message_received"; header: H; message: FeishuReceivedMessage }
  | { kind: "reaction"; header: H; reaction: FeishuMessageReaction }
  | { kind: "bot_added"; header: H; chat: FeishuChatLifecycle }
  | { kind: "bot_deleted"; header: H; chat: FeishuChatLifecycle }
  | { kind: "chat_disbanded"; header: H; chat: FeishuChatLifecycle }
  | { kind: "unsupported"; header: H };

export type FeishuEvent = FeishuEventOf<FeishuEventHeader>;
/** An event read back from the inbox (parseFeishuStoredEvent). */
export type FeishuStoredEvent = FeishuEventOf<FeishuStoredEventHeader>;

export type FeishuCallbackParse =
  | { kind: "url_verification"; challenge: string; token: string }
  | { kind: "event"; event: FeishuEvent }
  | { kind: "malformed"; reason: FeishuCallbackMalformedReason; header: FeishuEventHeader | null };

export type FeishuCallbackMalformedReason =
  | "not_an_object"
  | "url_verification_malformed"
  | "envelope_malformed"
  | "event_body_malformed";

function nullable(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === "" ? null : value;
}

function toHeader(header: z.infer<typeof headerSchema>): FeishuEventHeader {
  return {
    eventId: header.event_id,
    eventType: header.event_type,
    createTimeMs: nullable(header.create_time),
    token: header.token,
    appId: header.app_id,
    tenantKey: header.tenant_key,
  };
}

function toChatLifecycle(event: z.infer<typeof chatLifecycleSchema>): FeishuChatLifecycle {
  return {
    chatId: event.chat_id,
    external: event.external ?? null,
    operatorOpenId: nullable(event.operator_id?.open_id),
    operatorTenantKey: nullable(event.operator_tenant_key),
  };
}

/**
 * Parse a decrypted callback (the JSON decryptFeishuPayload returns). The
 * header is returned whenever it parsed, so a caller can still check the
 * token, app_id and tenant_key of a malformed body before deciding (2.2 A4).
 */
export function parseFeishuCallback(json: unknown): FeishuCallbackParse {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { kind: "malformed", reason: "not_an_object", header: null };
  }
  const record = json as Record<string, unknown>;
  if (record.type === "url_verification" && record.schema === undefined) {
    const challenge = record.challenge;
    const token = record.token;
    if (typeof challenge !== "string" || typeof token !== "string" || challenge.length > FEISHU_MAX_CHALLENGE_CHARS) {
      return { kind: "malformed", reason: "url_verification_malformed", header: null };
    }
    return { kind: "url_verification", challenge, token };
  }
  const envelope = envelopeSchema.safeParse(json);
  if (!envelope.success) {
    const header = headerSchema.safeParse(record.header);
    return { kind: "malformed", reason: "envelope_malformed", header: header.success ? toHeader(header.data) : null };
  }
  return parseEventBody(toHeader(envelope.data.header), envelope.data.event);
}

/** The event body under an already-parsed header: shared by the callback and the stored event (F4). */
function parseEventBody<H extends FeishuStoredEventHeader>(
  header: H,
  body: Record<string, unknown>,
): { kind: "event"; event: FeishuEventOf<H> } | { kind: "malformed"; reason: "event_body_malformed"; header: H } {
  switch (header.eventType) {
    case FEISHU_MESSAGE_RECEIVE_EVENT: {
      const parsed = messageReceiveSchema.safeParse(body);
      if (!parsed.success) return { kind: "malformed", reason: "event_body_malformed", header };
      const { sender, message } = parsed.data;
      return {
        kind: "event",
        event: {
          kind: "message_received",
          header,
          message: {
            messageId: message.message_id,
            rootId: nullable(message.root_id),
            parentId: nullable(message.parent_id),
            threadId: nullable(message.thread_id),
            createTimeMs: nullable(message.create_time),
            chatId: message.chat_id,
            chatType: nullable(message.chat_type),
            messageType: message.message_type,
            content: message.content,
            mentions: (message.mentions ?? []).map((mention) => ({
              key: mention.key,
              openId: nullable(mention.id?.open_id),
              name: mention.name ?? "",
              tenantKey: nullable(mention.tenant_key),
            })),
            sender: {
              openId: nullable(sender.sender_id?.open_id),
              senderType: sender.sender_type,
              tenantKey: nullable(sender.tenant_key),
            },
          },
        },
      };
    }
    case FEISHU_REACTION_CREATED_EVENT:
    case FEISHU_REACTION_DELETED_EVENT: {
      const parsed = reactionSchema.safeParse(body);
      if (!parsed.success) return { kind: "malformed", reason: "event_body_malformed", header };
      const actionTimeMs = Number(parsed.data.action_time);
      const isUser = parsed.data.operator_type === "user";
      const openId = nullable(parsed.data.user_id?.open_id);
      // A person's reaction names them; an app's need not.
      if (!Number.isSafeInteger(actionTimeMs) || (isUser && !isFeishuOpenId(openId))) {
        return { kind: "malformed", reason: "event_body_malformed", header };
      }
      return {
        kind: "event",
        event: {
          kind: "reaction",
          header,
          reaction: {
            operation: header.eventType === FEISHU_REACTION_CREATED_EVENT ? "add" : "remove",
            messageId: parsed.data.message_id,
            emojiType: parsed.data.reaction_type.emoji_type,
            operatorType: parsed.data.operator_type,
            operatorOpenId: isUser ? openId : null,
            actionTimeMs,
          },
        },
      };
    }
    case FEISHU_BOT_ADDED_EVENT:
    case FEISHU_BOT_DELETED_EVENT:
    case FEISHU_CHAT_DISBANDED_EVENT: {
      const parsed = chatLifecycleSchema.safeParse(body);
      if (!parsed.success) return { kind: "malformed", reason: "event_body_malformed", header };
      const kind = header.eventType === FEISHU_BOT_ADDED_EVENT
        ? "bot_added"
        : header.eventType === FEISHU_BOT_DELETED_EVENT ? "bot_deleted" : "chat_disbanded";
      return { kind: "event", event: { kind, header, chat: toChatLifecycle(parsed.data) } };
    }
    default:
      return { kind: "event", event: { kind: "unsupported", header } };
  }
}

/**
 * A verified event as F3 stored it in feishu_ingress_events: the decrypted
 * callback without `header.token` (Tenny #71: the Verification Token is never
 * stored), already checked against the registration when it arrived. Parsed
 * with the same body rules as parseFeishuCallback; null when it is not a whole
 * 2.0 envelope of one of the subscribed events or its body is malformed.
 */
export function parseFeishuStoredEvent(json: unknown): FeishuStoredEvent | null {
  const envelope = storedEnvelopeSchema.safeParse(json);
  if (!envelope.success) return null;
  const header = envelope.data.header;
  const parsed = parseEventBody({
    eventId: header.event_id,
    eventType: header.event_type,
    createTimeMs: nullable(header.create_time),
    appId: header.app_id,
    tenantKey: header.tenant_key,
  }, envelope.data.event);
  return parsed.kind === "event" ? parsed.event : null;
}

export type FeishuHeaderCheck =
  | { ok: true }
  | { ok: false; reason: "token_mismatch" | "app_id_mismatch" | "tenant_key_mismatch" };

/**
 * 2.2 A4: the decrypted header must carry the registration's Verification
 * Token (compared in constant time), App ID and the install's tenant_key.
 */
export function checkFeishuEventHeader(
  header: Pick<FeishuEventHeader, "token" | "appId" | "tenantKey">,
  expected: { verificationToken: string; appId: string; tenantKey: string },
): FeishuHeaderCheck {
  if (!feishuSecretEquals(header.token, expected.verificationToken)) return { ok: false, reason: "token_mismatch" };
  if (header.appId !== expected.appId) return { ok: false, reason: "app_id_mismatch" };
  if (header.tenantKey !== expected.tenantKey) return { ok: false, reason: "tenant_key_mismatch" };
  return { ok: true };
}
