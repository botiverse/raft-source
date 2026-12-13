/**
 * A fake Feishu (飞书) Open Platform for tests (design "飞书 bridge MVP" v5,
 * 8.2). Test-only: nothing in production imports it, and the production base
 * URL stays `https://open.feishu.cn` (later PRs take the base URL as an
 * injected dependency so tests can point it here).
 *
 * Two halves:
 * - createFakeFeishuServer: an HTTP server on 127.0.0.1 answering the Open
 *   API calls the bridge makes (token, bot info, tenant, chats, members,
 *   send and reply), with a controllable clock and injectable faults.
 * - createFeishuEventSender: builds callbacks the way Feishu does (AES-256-CBC
 *   `{"encrypt"}` body, `X-Lark-*` signature headers) and can replay or
 *   tamper with them.
 *
 * Behaviour modelled on:
 * - tenant_access_token/internal (2 h tokens; under 30 min left a new token is
 *   issued and the old one stays valid):
 *   https://open.feishu.cn/document/ukTMukTMukTM/ukDNz4SO0MjL5QzM/auth-v3/auth/tenant_access_token_internal
 * - send / reply (uuid de-duplicated for 1 h, reply_in_thread):
 *   https://open.feishu.cn/document/server-docs/im-v1/message/create
 *   https://open.feishu.cn/document/server-docs/im-v1/message/reply
 * - image / file upload (multipart; image_type=message, file_type + file_name; ②):
 *   https://open.feishu.cn/document/server-docs/im-v1/image/create
 *   https://open.feishu.cn/document/server-docs/im-v1/file/create
 * - message resource download (② inbound; type=image|file; the file's bytes with its Content-Type and
 *   Content-Length, an error code as JSON otherwise):
 *   https://open.feishu.cn/document/server-docs/im-v1/message/get-2
 * - message reactions (③; add answers a reaction_id, the list filters by reaction_type and pages, delete takes the
 *   id and only the operator's own; a missing message answers 231003):
 *   https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
 *   https://open.feishu.cn/document/server-docs/im-v1/message-reaction/list
 *   https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete
 * - chats / members (members paged, at most 100 a page):
 *   https://open.feishu.cn/document/server-docs/group/chat/get-2
 *   https://open.feishu.cn/document/server-docs/group/chat-member/get
 * - callbacks: https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/encrypt-key-encryption-configuration-case
 * What Feishu answers to a repeated uuid is not documented; staging checks it
 * (8.5 item 8). `uuidReplay` picks the fake's answer.
 */
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

import { computeFeishuSignature, feishuAesKey } from "./feishuBridgeCrypto";

const TOKEN_LIFETIME_SECONDS = 2 * 60 * 60;
const TOKEN_RENEW_BELOW_SECONDS = 30 * 60;
const UUID_WINDOW_MS = 60 * 60 * 1000;
const MAX_MEMBERS_PAGE = 100;

/** AES-256-CBC + PKCS#7 the way Feishu encrypts callbacks: base64(IV || ciphertext), key SHA256(Encrypt Key). */
export function encryptFeishuPayload(plaintext: string, encryptKey: string, iv: Buffer = randomBytes(16)): string {
  const cipher = createCipheriv("aes-256-cbc", feishuAesKey(encryptKey), iv);
  return Buffer.concat([iv, cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
}

export interface FakeFeishuApp {
  appId: string;
  appSecret: string;
  appName: string;
  botOpenId: string;
  tenantKey: string;
  tenantName: string;
}

export interface FakeFeishuChat {
  chatId: string;
  name: string;
  /** Cross-tenant (外部群); independent of privacy and mode. Null: the field is left out of the answer. */
  external: boolean | null;
  /** Privacy (`chat_type`): private or public group. */
  chatType: "private" | "public";
  /** Mode (`chat_mode`): ordinary group or topic group. */
  chatMode: "group" | "topic";
  members: Array<{ openId: string; name: string; tenantKey: string }>;
  /** Whether the bot is in the group (members/is_in_chat); default true. Its details stay readable either way. */
  botInChat?: boolean;
}

export interface FakeFeishuMessage {
  messageId: string;
  chatId: string;
  rootId: string | null;
  threadId: string | null;
  msgType: string;
  content: string;
  uuid: string | null;
  createdAtMs: number;
}

/** A fault for the next matching request (one-shot, first in first out). */
export type FakeFeishuFault =
  /** Answer this request normally (to fault a later one: a list's second page). */
  | { kind: "none" }
  | { kind: "rate_limited"; resetSeconds?: number; code?: number }
  | { kind: "error_code"; code: number; httpStatus?: number }
  | { kind: "token_invalid" }
  | { kind: "server_error"; httpStatus?: number }
  /** Close the connection before doing anything: nothing is created. */
  | { kind: "disconnect_before" }
  /** Do the work (a message is created), then close the connection without answering. */
  | { kind: "disconnect_after" };

export type FakeFeishuRoute =
  | "token" | "bot_info" | "tenant" | "chats" | "chat" | "members" | "is_in_chat" | "send" | "reply" | "image_upload" | "file_upload"
  | "resource" | "reaction_add" | "reaction_list" | "reaction_delete";

/** One reaction on a message (③): the app's own (`app`, operatorId the app_id) or a person's (`user`, an open_id). */
export interface FakeFeishuReaction {
  reactionId: string;
  messageId: string;
  emojiType: string;
  operatorType: "app" | "user";
  operatorId: string;
}

/** A resource of a received message the fake serves (② inbound). */
export interface FakeFeishuResource {
  messageId: string;
  key: string;
  type: "image" | "file";
  bytes: Buffer;
  /** Default application/octet-stream; null: no Content-Type header. */
  contentType?: string | null;
  /** Send the body chunked, without Content-Length. */
  omitContentLength?: boolean;
  /** Send it gzip-compressed (Content-Encoding: gzip, Content-Length the compressed size), whatever was asked. */
  gzip?: boolean;
  /** A Content-Disposition header to send with it. */
  contentDisposition?: string;
}

/** One upload the fake took (②). */
export interface FakeFeishuUpload {
  route: "image_upload" | "file_upload";
  key: string;
  /** Form fields other than the file (image_type, file_type, file_name). */
  fields: Record<string, string>;
  /** The file part's filename as sent. */
  partFilename: string | null;
  bytes: Buffer;
}

export interface FakeFeishuRequestLog {
  route: FakeFeishuRoute | "unknown";
  method: string;
  path: string;
  authorization: string | null;
  /** The request's Accept-Encoding header. */
  acceptEncoding: string | null;
  body: unknown;
}

export interface FakeFeishuServer {
  baseUrl: string;
  app: FakeFeishuApp;
  chats: Map<string, FakeFeishuChat>;
  messages: FakeFeishuMessage[];
  requests: FakeFeishuRequestLog[];
  uploads: FakeFeishuUpload[];
  /** ③: the reactions on messages, in the order they were added. */
  reactions: FakeFeishuReaction[];
  /** ③: a reaction someone else put on a message (a person, another app). */
  addReaction(reaction: Omit<FakeFeishuReaction, "reactionId">): FakeFeishuReaction;
  /** ② inbound: serve a message resource (replaces one with the same message, type and key). */
  addResource(resource: FakeFeishuResource): void;
  /** Milliseconds since the epoch the fake reads; tests move it. */
  now(): number;
  setNow(ms: number): void;
  advance(ms: number): void;
  injectFault(route: FakeFeishuRoute, fault: FakeFeishuFault): void;
  addChat(chat: FakeFeishuChat): void;
  /** Valid tenant_access_tokens and their expiry. */
  issuedTokens(): Array<{ token: string; expiresAtMs: number }>;
  close(): Promise<void>;
}

export interface FakeFeishuServerOptions {
  app?: Partial<FakeFeishuApp>;
  nowMs?: number;
  /** What a repeated uuid within 1 h answers: the original message (default) or an error code. */
  uuidReplay?: "original" | { code: number };
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const raw = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(raw);
}

async function readRaw(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseJson(raw: Buffer): unknown {
  if (raw.length === 0) return null;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}

function routeOf(method: string, pathname: string): { route: FakeFeishuRoute; params: string[] } | null {
  const table: Array<[string, RegExp, FakeFeishuRoute]> = [
    ["POST", /^\/open-apis\/auth\/v3\/tenant_access_token\/internal$/u, "token"],
    ["GET", /^\/open-apis\/bot\/v3\/info$/u, "bot_info"],
    ["GET", /^\/open-apis\/tenant\/v2\/tenant\/query$/u, "tenant"],
    ["GET", /^\/open-apis\/im\/v1\/chats$/u, "chats"],
    ["GET", /^\/open-apis\/im\/v1\/chats\/([^/]+)$/u, "chat"],
    ["GET", /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/u, "members"],
    ["GET", /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members\/is_in_chat$/u, "is_in_chat"],
    ["POST", /^\/open-apis\/im\/v1\/messages$/u, "send"],
    ["POST", /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/u, "reply"],
    ["POST", /^\/open-apis\/im\/v1\/images$/u, "image_upload"],
    ["POST", /^\/open-apis\/im\/v1\/files$/u, "file_upload"],
    ["GET", /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/u, "resource"],
    ["POST", /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/u, "reaction_add"],
    ["GET", /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/u, "reaction_list"],
    ["DELETE", /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/u, "reaction_delete"],
  ];
  for (const [routeMethod, pattern, route] of table) {
    const match = pattern.exec(pathname);
    if (match && method === routeMethod) return { route, params: match.slice(1).map(decodeURIComponent) };
  }
  return null;
}

export async function createFakeFeishuServer(options: FakeFeishuServerOptions = {}): Promise<FakeFeishuServer> {
  const app: FakeFeishuApp = {
    appId: "cli_fakeapp0001",
    appSecret: "fake-app-secret",
    appName: "Raft Bridge",
    botOpenId: "ou_fakebot0001",
    tenantKey: "fake-tenant-key",
    tenantName: "Fake Tenant",
    ...options.app,
  };
  let nowMs = options.nowMs ?? Date.UTC(2026, 11, 1, 0, 0, 0);
  const tokens = new Map<string, number>();
  const chats = new Map<string, FakeFeishuChat>();
  const messages: FakeFeishuMessage[] = [];
  const requests: FakeFeishuRequestLog[] = [];
  const uploads: FakeFeishuUpload[] = [];
  const reactions: FakeFeishuReaction[] = [];
  const faults = new Map<FakeFeishuRoute, FakeFeishuFault[]>();
  const resources = new Map<string, FakeFeishuResource>();
  const resourceId = (messageId: string, type: string, key: string) => `${messageId}\0${type}\0${key}`;
  let sequence = 0;

  const nextId = (prefix: string) => `${prefix}_${(++sequence).toString(16).padStart(12, "0")}`;
  // Feishu's reaction ids are base64-like and carry `+`, `/` and `=` (#botiverse-raft-IM-bridge:#81 R5).
  const nextReactionId = () => `ZCaC/${(++sequence).toString(16).padStart(12, "0")}+rx==`;
  const validToken = (authorization: string | null) => {
    const match = /^Bearer (.+)$/u.exec(authorization ?? "");
    const expiresAt = match ? tokens.get(match[1]!) : undefined;
    return expiresAt !== undefined && expiresAt > nowMs;
  };
  const currentToken = () => {
    let best: { token: string; expiresAtMs: number } | null = null;
    for (const [token, expiresAtMs] of tokens) {
      if (expiresAtMs > nowMs && (!best || expiresAtMs > best.expiresAtMs)) best = { token, expiresAtMs };
    }
    return best;
  };
  const issueToken = () => {
    const existing = currentToken();
    if (existing && existing.expiresAtMs - nowMs >= TOKEN_RENEW_BELOW_SECONDS * 1000) return existing;
    const token = `t-${randomUUID().replace(/-/gu, "")}`;
    const expiresAtMs = nowMs + TOKEN_LIFETIME_SECONDS * 1000;
    tokens.set(token, expiresAtMs);
    return { token, expiresAtMs };
  };

  const createMessage = (input: {
    chatId: string;
    rootId: string | null;
    inThread: boolean;
    msgType: string;
    content: string;
    uuid: string | null;
  }): { message: FakeFeishuMessage; replayed: boolean } => {
    if (input.uuid) {
      const earlier = messages.find((message) => message.uuid === input.uuid && nowMs - message.createdAtMs < UUID_WINDOW_MS);
      if (earlier) return { message: earlier, replayed: true };
    }
    const root = input.rootId ? messages.find((message) => message.messageId === input.rootId) : undefined;
    const message: FakeFeishuMessage = {
      messageId: nextId("om"),
      chatId: input.chatId,
      rootId: input.rootId,
      threadId: input.inThread ? (root?.threadId ?? nextId("omt")) : null,
      msgType: input.msgType,
      content: input.content,
      uuid: input.uuid,
      createdAtMs: nowMs,
    };
    if (root && input.inThread && !root.threadId) root.threadId = message.threadId;
    messages.push(message);
    return { message, replayed: false };
  };
  const messageBody = (message: FakeFeishuMessage) => ({
    code: 0,
    msg: "success",
    data: {
      message_id: message.messageId,
      root_id: message.rootId ?? undefined,
      parent_id: message.rootId ?? undefined,
      thread_id: message.threadId ?? undefined,
      msg_type: message.msgType,
      create_time: String(message.createdAtMs),
      chat_id: message.chatId,
      sender: { id: app.appId, id_type: "app_id", sender_type: "app", tenant_key: app.tenantKey },
      body: { content: message.content },
    },
  });

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://fake.feishu");
    const method = request.method ?? "GET";
    const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : null;
    const raw = method === "POST" ? await readRaw(request) : Buffer.alloc(0);
    const contentType = typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : "";
    const multipart = contentType.startsWith("multipart/form-data");
    const body = method === "POST" && !multipart ? parseJson(raw) : null;
    const matched = routeOf(method, url.pathname);
    const acceptEncoding = typeof request.headers["accept-encoding"] === "string" ? request.headers["accept-encoding"] : null;
    requests.push({ route: matched?.route ?? "unknown", method, path: `${url.pathname}${url.search}`, authorization, acceptEncoding, body });
    if (!matched) return json(response, 404, { code: 404, msg: "not found" });
    const { route, params } = matched;
    const fault = faults.get(route)?.shift();
    if (fault?.kind === "disconnect_before") {
      request.socket.destroy();
      return;
    }
    if (fault?.kind === "rate_limited") {
      return json(response, 429, { code: fault.code ?? 99991400, msg: "request trigger frequency limit" }, {
        "x-ogw-ratelimit-limit": "50",
        "x-ogw-ratelimit-reset": String(fault.resetSeconds ?? 1),
      });
    }
    if (fault?.kind === "error_code") return json(response, fault.httpStatus ?? 400, { code: fault.code, msg: `fake error ${fault.code}` });
    if (fault?.kind === "server_error") return json(response, fault.httpStatus ?? 500, { code: 1000003, msg: "internal error" });

    const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (route === "token") {
      if (record.app_id !== app.appId || record.app_secret !== app.appSecret) {
        return json(response, 400, { code: 10015, msg: "app secret invalid" });
      }
      const issued = issueToken();
      return json(response, 200, {
        code: 0,
        msg: "ok",
        tenant_access_token: issued.token,
        expire: Math.floor((issued.expiresAtMs - nowMs) / 1000),
      });
    }
    if (fault?.kind === "token_invalid" || !validToken(authorization)) {
      return json(response, 400, { code: 99991663, msg: "Invalid access token for authorization." });
    }
    switch (route) {
      case "bot_info":
        return json(response, 200, { code: 0, msg: "ok", bot: { activate_status: 2, app_name: app.appName, open_id: app.botOpenId } });
      case "tenant":
        return json(response, 200, { code: 0, msg: "success", data: { tenant: { name: app.tenantName, tenant_key: app.tenantKey } } });
      case "chats":
        return json(response, 200, {
          code: 0,
          msg: "success",
          data: {
            items: [...chats.values()].map((chat) => ({ chat_id: chat.chatId, name: chat.name, external: chat.external, tenant_key: app.tenantKey })),
            page_token: "",
            has_more: false,
          },
        });
      case "chat": {
        const chat = chats.get(params[0]!);
        if (!chat) return json(response, 400, { code: 232009, msg: "chat not found or disbanded" });
        return json(response, 200, {
          code: 0,
          msg: "success",
          data: { name: chat.name, chat_mode: chat.chatMode, chat_type: chat.chatType, ...(chat.external === null ? {} : { external: chat.external }), tenant_key: app.tenantKey },
        });
      }
      case "is_in_chat": {
        const chat = chats.get(params[0]!);
        if (!chat) return json(response, 400, { code: 232009, msg: "chat not found or disbanded" });
        return json(response, 200, { code: 0, msg: "success", data: { is_in_chat: chat.botInChat !== false } });
      }
      case "members": {
        const chat = chats.get(params[0]!);
        if (!chat) return json(response, 400, { code: 232009, msg: "chat not found or disbanded" });
        const pageSize = Math.min(MAX_MEMBERS_PAGE, Math.max(1, Number(url.searchParams.get("page_size") ?? 20) || 20));
        const offset = Number(url.searchParams.get("page_token") || 0) || 0;
        const page = chat.members.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        return json(response, 200, {
          code: 0,
          msg: "success",
          data: {
            items: page.map((member) => ({ member_id_type: "open_id", member_id: member.openId, name: member.name, tenant_key: member.tenantKey })),
            page_token: nextOffset < chat.members.length ? String(nextOffset) : "",
            has_more: nextOffset < chat.members.length,
            member_total: chat.members.length,
          },
        });
      }
      case "send":
      case "reply": {
        const uuid = typeof record.uuid === "string" ? record.uuid : null;
        const msgType = typeof record.msg_type === "string" ? record.msg_type : "";
        const content = typeof record.content === "string" ? record.content : "";
        let chatId: string;
        let rootId: string | null = null;
        if (route === "send") {
          if (url.searchParams.get("receive_id_type") !== "chat_id" || typeof record.receive_id !== "string") {
            return json(response, 400, { code: 230001, msg: "invalid receive_id" });
          }
          chatId = record.receive_id;
        } else {
          const root = messages.find((message) => message.messageId === params[0]);
          if (!root) return json(response, 400, { code: 230011, msg: "message has been recalled" });
          chatId = root.chatId;
          rootId = root.messageId;
        }
        if (!chats.has(chatId)) return json(response, 400, { code: 230002, msg: "bot is not in the chat" });
        if (uuid !== null && uuid.length > 50) return json(response, 400, { code: 230001, msg: "uuid too long" });
        const { message, replayed } = createMessage({
          chatId,
          rootId,
          inThread: route === "reply" && record.reply_in_thread === true,
          msgType,
          content,
          uuid,
        });
        if (fault?.kind === "disconnect_after") {
          request.socket.destroy();
          return;
        }
        if (replayed && options.uuidReplay && options.uuidReplay !== "original") {
          return json(response, 400, { code: options.uuidReplay.code, msg: "duplicate uuid" });
        }
        return json(response, 200, messageBody(message));
      }
      case "image_upload":
      case "file_upload": {
        if (!multipart) return json(response, 400, { code: 234001, msg: "invalid request" });
        const form = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
        const part = form.get(route === "image_upload" ? "image" : "file");
        if (!(part instanceof Blob)) return json(response, 400, { code: 234001, msg: "missing file" });
        const bytes = Buffer.from(await part.arrayBuffer());
        if (bytes.length === 0) return json(response, 400, { code: 234010, msg: "empty file" });
        const fields: Record<string, string> = {};
        for (const [name, value] of form.entries()) if (typeof value === "string") fields[name] = value;
        if (route === "image_upload" && fields.image_type !== "message") return json(response, 400, { code: 234001, msg: "invalid image_type" });
        if (route === "file_upload" && (!fields.file_type || !fields.file_name)) return json(response, 400, { code: 234001, msg: "invalid file" });
        const key = route === "image_upload" ? nextId("img_v3") : nextId("file_v3");
        uploads.push({ route, key, fields, partFilename: "name" in part && typeof part.name === "string" ? part.name : null, bytes });
        return json(response, 200, { code: 0, msg: "success", data: route === "image_upload" ? { image_key: key } : { file_key: key } });
      }
      case "resource": {
        const type = url.searchParams.get("type");
        if (type !== "image" && type !== "file") return json(response, 400, { code: 234001, msg: "invalid type" });
        const resource = resources.get(resourceId(params[0]!, type, params[1]!));
        if (!resource) return json(response, 400, { code: 234003, msg: "file not in message" });
        const headers: Record<string, string> = {};
        const contentType = resource.contentType === undefined ? "application/octet-stream" : resource.contentType;
        if (contentType !== null) headers["content-type"] = contentType;
        if (resource.contentDisposition !== undefined) headers["content-disposition"] = resource.contentDisposition;
        if (resource.gzip) {
          const compressed = gzipSync(resource.bytes);
          response.writeHead(200, { ...headers, "content-encoding": "gzip", "content-length": String(compressed.length) });
          response.end(compressed);
          return;
        }
        if (resource.omitContentLength) {
          response.writeHead(200, headers);
          // Two writes: a chunked body.
          const half = Math.floor(resource.bytes.length / 2);
          response.write(resource.bytes.subarray(0, half));
          response.end(resource.bytes.subarray(half));
          return;
        }
        response.writeHead(200, { ...headers, "content-length": String(resource.bytes.length) });
        response.end(resource.bytes);
        return;
      }
      case "reaction_add": {
        if (!messages.some((message) => message.messageId === params[0])) return json(response, 400, { code: 231003, msg: "message not found" });
        const reactionType = record.reaction_type && typeof record.reaction_type === "object" ? record.reaction_type as Record<string, unknown> : {};
        if (typeof reactionType.emoji_type !== "string" || !/^[A-Za-z0-9_]+$/u.test(reactionType.emoji_type)) {
          return json(response, 400, { code: 231001, msg: "reaction type is invalid" });
        }
        const reaction: FakeFeishuReaction = {
          reactionId: nextReactionId(), messageId: params[0]!, emojiType: reactionType.emoji_type, operatorType: "app", operatorId: app.appId,
        };
        reactions.push(reaction);
        if (fault?.kind === "disconnect_after") {
          request.socket.destroy();
          return;
        }
        return json(response, 200, { code: 0, msg: "success", data: reactionBody(reaction) });
      }
      case "reaction_list": {
        if (!messages.some((message) => message.messageId === params[0])) return json(response, 400, { code: 231003, msg: "message not found" });
        const type = url.searchParams.get("reaction_type");
        const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get("page_size") ?? 20) || 20));
        const offset = Number(url.searchParams.get("page_token") || 0) || 0;
        const all = reactions.filter((reaction) => reaction.messageId === params[0] && (!type || reaction.emojiType === type));
        const page = all.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        return json(response, 200, {
          code: 0,
          msg: "success",
          data: {
            items: page.map(reactionBody),
            has_more: nextOffset < all.length,
            ...(nextOffset < all.length ? { page_token: String(nextOffset) } : {}),
          },
        });
      }
      case "reaction_delete": {
        const index = reactions.findIndex((reaction) => reaction.reactionId === params[1]);
        const reaction = index >= 0 ? reactions[index]! : null;
        if (!reaction) return json(response, 400, { code: 231011, msg: "reaction not found" });
        if (reaction.messageId !== params[0]) return json(response, 400, { code: 231010, msg: "reaction not in message" });
        if (reaction.operatorType !== "app" || reaction.operatorId !== app.appId) return json(response, 400, { code: 231007, msg: "not the operator" });
        reactions.splice(index, 1);
        if (fault?.kind === "disconnect_after") {
          request.socket.destroy();
          return;
        }
        return json(response, 200, { code: 0, msg: "success", data: reactionBody(reaction) });
      }
      default:
        return json(response, 404, { code: 404, msg: "not found" });
    }
  };
  const reactionBody = (reaction: FakeFeishuReaction) => ({
    reaction_id: reaction.reactionId,
    operator: { operator_id: reaction.operatorId, operator_type: reaction.operatorType },
    action_time: String(nowMs),
    reaction_type: { emoji_type: reaction.emojiType },
  });

  const server: Server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) json(response, 500, { code: 1000003, msg: "fake server error" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    app,
    chats,
    messages,
    requests,
    uploads,
    reactions,
    addReaction: (reaction) => {
      const added = { ...reaction, reactionId: nextReactionId() };
      reactions.push(added);
      return added;
    },
    addResource: (resource) => {
      resources.set(resourceId(resource.messageId, resource.type, resource.key), resource);
    },
    now: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
    advance: (ms) => {
      nowMs += ms;
    },
    injectFault: (route, fault) => {
      const queue = faults.get(route) ?? [];
      queue.push(fault);
      faults.set(route, queue);
    },
    addChat: (chat) => {
      chats.set(chat.chatId, chat);
    },
    issuedTokens: () => [...tokens].filter(([, expiresAtMs]) => expiresAtMs > nowMs).map(([token, expiresAtMs]) => ({ token, expiresAtMs })),
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

export interface FeishuCallbackRequest {
  headers: Record<string, string>;
  rawBody: Buffer;
}

export interface FeishuEventSenderOptions {
  encryptKey: string;
  verificationToken: string;
  appId: string;
  tenantKey: string;
  /** Seconds since the epoch for X-Lark-Request-Timestamp; defaults to the wall clock. */
  nowSeconds?: () => number;
}

export interface FeishuCallbackTampering {
  /** Replace the signature header with this value. */
  signature?: string;
  /** Flip one base64 character of the `encrypt` value after signing. */
  tamperBody?: boolean;
  /** Override X-Lark-Request-Timestamp (seconds). */
  timestamp?: number;
  /** Leave out the three X-Lark-* headers (url_verification is sent unsigned). */
  unsigned?: boolean;
}

export interface FeishuEventEnvelopeOverrides {
  eventId?: string;
  token?: string;
  appId?: string;
  tenantKey?: string;
  createTimeMs?: string;
}

export interface FeishuEventSender {
  /** The 2.0 envelope for an event body. */
  envelope(eventType: string, event: Record<string, unknown>, overrides?: FeishuEventEnvelopeOverrides): Record<string, unknown>;
  urlVerification(challenge: string, overrides?: { token?: string }): Record<string, unknown>;
  messageReceived(input: {
    messageId: string;
    chatId: string;
    senderOpenId: string;
    messageType?: string;
    content: Record<string, unknown> | string;
    mentions?: Array<{ key: string; openId: string; name: string }>;
    rootId?: string;
    parentId?: string;
    threadId?: string;
    senderType?: string;
    senderTenantKey?: string;
  }, overrides?: FeishuEventEnvelopeOverrides): Record<string, unknown>;
  chatLifecycle(
    eventType: "im.chat.member.bot.added_v1" | "im.chat.member.bot.deleted_v1" | "im.chat.disbanded_v1",
    input: { chatId: string; external?: boolean; operatorOpenId?: string },
    overrides?: FeishuEventEnvelopeOverrides,
  ): Record<string, unknown>;
  /**
   * ③ inbound: a reaction added (`im.message.reaction.created_v1`) or taken back (`deleted_v1`). A person's names
   * them (user_id); an app's names the app (app_id), as Feishu sends the bot's own. No chat_id, as Feishu.
   */
  reaction(input: {
    messageId: string;
    emojiType: string;
    operation: "add" | "remove";
    /** A person's open_id; omitted with `operatorType: "app"`. */
    operatorOpenId?: string;
    operatorType?: "user" | "app";
    /** action_time (ms); default the sender's clock. */
    actionTimeMs?: number;
  }, overrides?: FeishuEventEnvelopeOverrides): Record<string, unknown>;
  /** Encrypt and sign a callback body the way Feishu does. */
  request(payload: Record<string, unknown>, tampering?: FeishuCallbackTampering): FeishuCallbackRequest;
  /** POST a built request to `url`. */
  deliver(url: string, request: FeishuCallbackRequest): Promise<Response>;
}

export function createFeishuEventSender(options: FeishuEventSenderOptions): FeishuEventSender {
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const envelope: FeishuEventSender["envelope"] = (eventType, event, overrides = {}) => ({
    schema: "2.0",
    header: {
      event_id: overrides.eventId ?? randomUUID().replace(/-/gu, ""),
      event_type: eventType,
      create_time: overrides.createTimeMs ?? String(nowSeconds() * 1000),
      token: overrides.token ?? options.verificationToken,
      app_id: overrides.appId ?? options.appId,
      tenant_key: overrides.tenantKey ?? options.tenantKey,
    },
    event,
  });
  return {
    envelope,
    urlVerification: (challenge, overrides = {}) => ({
      challenge,
      token: overrides.token ?? options.verificationToken,
      type: "url_verification",
    }),
    messageReceived: (input, overrides) => envelope("im.message.receive_v1", {
      sender: {
        sender_id: { open_id: input.senderOpenId, union_id: `on_${input.senderOpenId.slice(3)}`, user_id: null },
        sender_type: input.senderType ?? "user",
        tenant_key: input.senderTenantKey ?? options.tenantKey,
      },
      message: {
        message_id: input.messageId,
        root_id: input.rootId,
        parent_id: input.parentId ?? input.rootId,
        thread_id: input.threadId,
        create_time: String(nowSeconds() * 1000),
        chat_id: input.chatId,
        chat_type: "group",
        message_type: input.messageType ?? "text",
        content: typeof input.content === "string" ? input.content : JSON.stringify(input.content),
        mentions: (input.mentions ?? []).map((mention) => ({
          key: mention.key,
          id: { open_id: mention.openId, union_id: `on_${mention.openId.slice(3)}`, user_id: null },
          name: mention.name,
          tenant_key: options.tenantKey,
        })),
      },
    }, overrides),
    chatLifecycle: (eventType, input, overrides) => envelope(eventType, {
      chat_id: input.chatId,
      operator_id: { open_id: input.operatorOpenId ?? "ou_fakeoperator", union_id: "on_fakeoperator", user_id: null },
      external: input.external ?? false,
      operator_tenant_key: options.tenantKey,
      name: "fake chat",
    }, overrides),
    reaction: (input, overrides) => {
      const operatorType = input.operatorType ?? "user";
      return envelope(input.operation === "add" ? "im.message.reaction.created_v1" : "im.message.reaction.deleted_v1", {
        message_id: input.messageId,
        reaction_type: { emoji_type: input.emojiType },
        operator_type: operatorType,
        ...(operatorType === "user"
          ? { user_id: { open_id: input.operatorOpenId, union_id: `on_${(input.operatorOpenId ?? "").slice(3)}`, user_id: null } }
          : { app_id: options.appId }),
        action_time: String(input.actionTimeMs ?? nowSeconds() * 1000),
      }, overrides);
    },
    request: (payload, tampering = {}) => {
      let encrypt = encryptFeishuPayload(JSON.stringify(payload), options.encryptKey);
      const rawSigned = Buffer.from(JSON.stringify({ encrypt }), "utf8");
      const timestamp = String(tampering.timestamp ?? nowSeconds());
      const nonce = randomUUID();
      const signature = computeFeishuSignature({ timestamp, nonce, encryptKey: options.encryptKey, rawBody: rawSigned });
      let rawBody = rawSigned;
      if (tampering.tamperBody) {
        const index = Math.floor(encrypt.length / 2);
        encrypt = `${encrypt.slice(0, index)}${encrypt[index] === "A" ? "B" : "A"}${encrypt.slice(index + 1)}`;
        rawBody = Buffer.from(JSON.stringify({ encrypt }), "utf8");
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (!tampering.unsigned) {
        headers["x-lark-request-timestamp"] = timestamp;
        headers["x-lark-request-nonce"] = nonce;
        headers["x-lark-signature"] = tampering.signature ?? signature;
      }
      return { headers, rawBody };
    },
    deliver: (url, request) => fetch(url, { method: "POST", headers: request.headers, body: new Uint8Array(request.rawBody) }),
  };
}
