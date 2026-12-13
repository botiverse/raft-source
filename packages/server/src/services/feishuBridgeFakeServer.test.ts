import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, test } from "vitest";

import { decryptFeishuPayload, parseFeishuEncryptedBody, verifyFeishuSignature } from "./feishuBridgeCrypto";
import { parseFeishuCallback } from "./feishuBridgeEvents";
import { createFakeFeishuServer, createFeishuEventSender, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { classifyFeishuSendAttempt, classifyFeishuTenantTokenAttempt, type FeishuSendAttempt } from "./feishuBridgeSendOutcome";

let fake: FakeFeishuServer | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function start(options?: Parameters<typeof createFakeFeishuServer>[0]) {
  fake = await createFakeFeishuServer(options);
  fake.addChat({ chatId: "oc_1", name: "G1", external: false, chatType: "private", chatMode: "group", members: [] });
  return fake;
}

async function call(server: FakeFeishuServer, path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<FeishuSendAttempt> {
  try {
    const response = await fetch(`${server.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { transport: "response", httpStatus: response.status, rateLimitReset: response.headers.get("x-ogw-ratelimit-reset"), body };
  } catch (error) {
    return { transport: "sent_no_response", reason: String((error as Error).cause ?? error) };
  }
}

async function token(server: FakeFeishuServer): Promise<string> {
  const attempt = await call(server, "/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    body: { app_id: server.app.appId, app_secret: server.app.appSecret },
  });
  const outcome = classifyFeishuTenantTokenAttempt(attempt);
  if (outcome.kind !== "token") throw new Error(JSON.stringify(outcome));
  return outcome.token;
}

function send(server: FakeFeishuServer, accessToken: string, uuid: string, text = "hi") {
  return call(server, "/open-apis/im/v1/messages?receive_id_type=chat_id", {
    method: "POST",
    token: accessToken,
    body: { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text }), uuid },
  });
}

describe("tenant_access_token rules", () => {
  test("same token while 30+ min remain; a new one under 30 min, the old still valid until it expires", async () => {
    const server = await start();
    const first = await token(server);
    server.advance(60 * 60 * 1000);
    expect(await token(server)).toBe(first);
    server.advance(31 * 60 * 1000); // 29 min left
    const second = await token(server);
    expect(second).not.toBe(first);
    expect(server.issuedTokens().map((issued) => issued.token).sort()).toEqual([first, second].sort());
    expect(classifyFeishuSendAttempt(await send(server, first, "u-old"), { shape: "create", threadRootMessageId: null }).kind).toBe("accepted");
    server.advance(30 * 60 * 1000);
    expect(classifyFeishuSendAttempt(await send(server, first, "u-expired"), { shape: "create", threadRootMessageId: null }))
      .toEqual({ kind: "token_invalid", reasonCode: "feishu_99991663" });
    expect(classifyFeishuSendAttempt(await send(server, second, "u-new"), { shape: "create", threadRootMessageId: null }).kind).toBe("accepted");
  });

  test("wrong secret is a credential problem", async () => {
    const server = await start();
    const attempt = await call(server, "/open-apis/auth/v3/tenant_access_token/internal", { method: "POST", body: { app_id: server.app.appId, app_secret: "nope" } });
    expect(classifyFeishuTenantTokenAttempt(attempt)).toEqual({ kind: "credentials_invalid", reasonCode: "feishu_10015" });
  });
});

describe("Open API surface", () => {
  test("bot info, tenant, chats, chat, paged members", async () => {
    const server = await start();
    server.addChat({
      chatId: "oc_2",
      name: "G2",
      external: true,
      chatType: "public",
      chatMode: "topic",
      members: Array.from({ length: 150 }, (_, index) => ({ openId: `ou_m${index}`, name: `M${index}`, tenantKey: server.app.tenantKey })),
    });
    const accessToken = await token(server);
    expect((await call(server, "/open-apis/bot/v3/info", { token: accessToken }))).toMatchObject({ body: { code: 0, bot: { open_id: server.app.botOpenId } } });
    expect((await call(server, "/open-apis/tenant/v2/tenant/query", { token: accessToken }))).toMatchObject({ body: { data: { tenant: { tenant_key: server.app.tenantKey } } } });
    expect((await call(server, "/open-apis/im/v1/chats", { token: accessToken }))).toMatchObject({ body: { data: { items: [{ chat_id: "oc_1" }, { chat_id: "oc_2", external: true }] } } });
    expect((await call(server, "/open-apis/im/v1/chats/oc_2", { token: accessToken }))).toMatchObject({ body: { data: { chat_mode: "topic", chat_type: "public", external: true } } });
    const page1 = await call(server, "/open-apis/im/v1/chats/oc_2/members?page_size=500", { token: accessToken });
    expect(page1).toMatchObject({ body: { data: { has_more: true, page_token: "100" } } });
    expect(((page1 as { body: { data: { items: unknown[] } } }).body.data.items)).toHaveLength(100);
    const page2 = await call(server, "/open-apis/im/v1/chats/oc_2/members?page_size=100&page_token=100", { token: accessToken });
    expect(page2).toMatchObject({ body: { data: { has_more: false, page_token: "" } } });
    expect(await call(server, "/open-apis/bot/v3/info")).toMatchObject({ body: { code: 99991663 } });
  });
});

describe("chat details: privacy, mode and external are independent", () => {
  test.each([
    ["private", "group", false],
    ["private", "topic", true],
    ["public", "group", true],
    ["public", "topic", false],
  ] as const)("chat_type %s, chat_mode %s, external %s", async (chatType, chatMode, external) => {
    const server = await start();
    server.addChat({ chatId: "oc_x", name: "X", external, chatType, chatMode, members: [] });
    const attempt = await call(server, "/open-apis/im/v1/chats/oc_x", { token: await token(server) });
    expect(attempt).toMatchObject({ body: { code: 0, data: { chat_type: chatType, chat_mode: chatMode, external } } });
  });
});

describe("send and reply", () => {
  test("uuid de-duplicated within 1 h, a new message after", async () => {
    const server = await start();
    const accessToken = await token(server);
    const first = classifyFeishuSendAttempt(await send(server, accessToken, "delivery-1"), { shape: "create", threadRootMessageId: null });
    const again = classifyFeishuSendAttempt(await send(server, accessToken, "delivery-1"), { shape: "create", threadRootMessageId: null });
    expect(again).toEqual(first);
    expect(server.messages).toHaveLength(1);
    server.advance(60 * 60 * 1000);
    await token(server);
    const later = classifyFeishuSendAttempt(await send(server, (await token(server)), "delivery-1"), { shape: "create", threadRootMessageId: null });
    expect(later).not.toEqual(first);
    expect(server.messages).toHaveLength(2);
  });

  test("uuidReplay can answer a repeat with an error instead", async () => {
    const server = await start({ uuidReplay: { code: 230099 } });
    const accessToken = await token(server);
    await send(server, accessToken, "dup");
    expect(classifyFeishuSendAttempt(await send(server, accessToken, "dup"), { shape: "create", threadRootMessageId: null }))
      .toEqual({ kind: "deterministic_failure", reasonCode: "feishu_230099" });
  });

  test("reply_in_thread returns a thread_id shared by later thread replies", async () => {
    const server = await start();
    const accessToken = await token(server);
    await send(server, accessToken, "root");
    const rootId = server.messages[0]!.messageId;
    const replyBody = (uuid: string) => ({ msg_type: "text", content: "{\"text\":\"r\"}", reply_in_thread: true, uuid });
    const r1 = await call(server, `/open-apis/im/v1/messages/${rootId}/reply`, { method: "POST", token: accessToken, body: replyBody("r1") });
    const r2 = await call(server, `/open-apis/im/v1/messages/${rootId}/reply`, { method: "POST", token: accessToken, body: replyBody("r2") });
    const threadOf = (attempt: FeishuSendAttempt) => (attempt as { body: { data: { thread_id: string } } }).body.data.thread_id;
    expect(threadOf(r1)).toMatch(/^omt_/u);
    expect(threadOf(r2)).toBe(threadOf(r1));
    expect(classifyFeishuSendAttempt(r1, { shape: "reply_in_thread", threadRootMessageId: rootId })).toMatchObject({ kind: "accepted", providerThreadId: rootId });
    expect(await call(server, "/open-apis/im/v1/messages/om_missing/reply", { method: "POST", token: accessToken, body: replyBody("r3") }))
      .toMatchObject({ body: { code: 230011 } });
  });
});

describe("injected faults", () => {
  test.each([
    [{ kind: "rate_limited", resetSeconds: 3 } as const, { kind: "rate_limited", retryAfterMs: 3_000, reasonCode: "feishu_99991400" }],
    [{ kind: "error_code", code: 230020 } as const, { kind: "rate_limited", retryAfterMs: 5_000, reasonCode: "feishu_230020" }],
    [{ kind: "error_code", code: 230002 } as const, { kind: "deterministic_failure", reasonCode: "feishu_230002", pauseBinding: "provider_bot_removed" }],
    [{ kind: "error_code", code: 232009 } as const, { kind: "deterministic_failure", reasonCode: "feishu_232009", pauseBinding: "provider_channel_deleted" }],
    [{ kind: "error_code", code: 230071 } as const, { kind: "deterministic_failure", reasonCode: "feishu_230071" }],
    [{ kind: "error_code", code: 230011 } as const, { kind: "deterministic_failure", reasonCode: "feishu_230011" }],
    [{ kind: "error_code", code: 230022 } as const, { kind: "deterministic_failure", reasonCode: "feishu_230022", visible: "content_rejected" }],
    [{ kind: "error_code", code: 230049 } as const, { kind: "transient_failure", baseDelayMs: 5_000, reasonCode: "feishu_230049" }],
    [{ kind: "token_invalid" } as const, { kind: "token_invalid", reasonCode: "feishu_99991663" }],
    [{ kind: "server_error", httpStatus: 503 } as const, { kind: "outcome_unknown", reasonCode: "feishu_http_503_1000003" }],
  ])("%j", async (fault, expected) => {
    const server = await start();
    const accessToken = await token(server);
    server.injectFault("send", fault);
    expect(classifyFeishuSendAttempt(await send(server, accessToken, "u1"), { shape: "create", threadRootMessageId: null })).toEqual(expected);
    expect(server.messages).toHaveLength(0);
    // One-shot: the next send goes through.
    expect(classifyFeishuSendAttempt(await send(server, accessToken, "u1"), { shape: "create", threadRootMessageId: null }).kind).toBe("accepted");
  });

  test("disconnect before: nothing created; disconnect after: created, response lost, same uuid recovers it", async () => {
    const server = await start();
    const accessToken = await token(server);
    server.injectFault("send", { kind: "disconnect_before" });
    expect((await send(server, accessToken, "u-before")).transport).toBe("sent_no_response");
    expect(server.messages).toHaveLength(0);

    server.injectFault("send", { kind: "disconnect_after" });
    const lost = await send(server, accessToken, "u-after");
    expect(classifyFeishuSendAttempt(lost, { shape: "create", threadRootMessageId: null }).kind).toBe("outcome_unknown");
    expect(server.messages).toHaveLength(1);
    const retried = classifyFeishuSendAttempt(await send(server, accessToken, "u-after"), { shape: "create", threadRootMessageId: null });
    expect(retried).toEqual({ kind: "accepted", providerMessageId: server.messages[0]!.messageId, providerThreadId: null });
    expect(server.messages).toHaveLength(1);
  });
});

describe("event sender → a real endpoint", () => {
  test("delivers signed, encrypted callbacks that verify, decrypt and parse; replays and tampering are visible", async () => {
    const credentials = { encryptKey: "ek", verificationToken: "vt", appId: "cli_fakeapp0001", tenantKey: "tk" };
    const sender = createFeishuEventSender({ ...credentials, nowSeconds: () => 1_700_000_000 });
    const received: Array<{ headers: Record<string, string | string[] | undefined>; raw: Buffer }> = [];
    const endpoint = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      received.push({ headers: request.headers, raw: Buffer.concat(chunks) });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/api/im-bridges/feishu/events/x`;
      const event = sender.messageReceived({ messageId: "om_1", chatId: "oc_1", senderOpenId: "ou_a", content: { text: "hi" } }, { eventId: "ev_1" });
      await sender.deliver(url, sender.request(event));
      await sender.deliver(url, sender.request(event)); // same event_id again
      await sender.deliver(url, sender.request(sender.messageReceived({ messageId: "om_1", chatId: "oc_1", senderOpenId: "ou_a", content: { text: "hi" } }, { eventId: "ev_2" })));
      await sender.deliver(url, sender.request(event, { tamperBody: true }));
      await sender.deliver(url, sender.request(event, { signature: "0".repeat(64) }));
      await sender.deliver(url, sender.request(sender.urlVerification("c-1"), { unsigned: true }));
      await sender.deliver(url, sender.request(event, { timestamp: 1_699_000_000 }));
      await sender.deliver(url, sender.request(sender.messageReceived({ messageId: "om_2", chatId: "oc_1", senderOpenId: "ou_a", content: { text: "x" } }, { appId: "cli_other", token: "bad", tenantKey: "other" })));

      const verified = received.map(({ headers, raw }) => verifyFeishuSignature({
        timestamp: String(headers["x-lark-request-timestamp"] ?? ""),
        nonce: String(headers["x-lark-request-nonce"] ?? ""),
        signature: String(headers["x-lark-signature"] ?? ""),
        encryptKey: credentials.encryptKey,
        rawBody: raw,
      }));
      expect(verified).toEqual([true, true, true, false, false, false, true, true]);
      expect(received[6]!.headers["x-lark-request-timestamp"]).toBe("1699000000");

      const parsed = received.map(({ raw }) => {
        const body = parseFeishuEncryptedBody(raw);
        if (!body.ok) return body.reason;
        const decrypted = decryptFeishuPayload(body.encrypt, credentials.encryptKey);
        return decrypted.ok ? parseFeishuCallback(decrypted.json) : decrypted.reason;
      });
      const eventIds = parsed.map((result) => (typeof result === "object" && result.kind === "event" ? result.event.header.eventId : null));
      expect(eventIds.slice(0, 3)).toEqual(["ev_1", "ev_1", "ev_2"]);
      expect(parsed[5]).toEqual({ kind: "url_verification", challenge: "c-1", token: "vt" });
      expect(parsed[7]).toMatchObject({ kind: "event", event: { header: { appId: "cli_other", token: "bad", tenantKey: "other" } } });
    } finally {
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
  });
});
