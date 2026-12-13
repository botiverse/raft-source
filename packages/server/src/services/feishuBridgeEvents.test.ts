import { describe, expect, test } from "vitest";

import { decryptFeishuPayload, parseFeishuEncryptedBody, verifyFeishuSignature } from "./feishuBridgeCrypto";
import { checkFeishuEventHeader, FEISHU_MAX_CHALLENGE_CHARS, parseFeishuCallback, parseFeishuStoredEvent } from "./feishuBridgeEvents";
import { createFeishuEventSender } from "./feishuBridgeFakeServer.testkit";

const credentials = {
  encryptKey: "fake-encrypt-key",
  verificationToken: "fake-verification-token",
  appId: "cli_fakeapp0001",
  tenantKey: "fake-tenant-key",
};
const sender = createFeishuEventSender({ ...credentials, nowSeconds: () => 1_700_000_000 });

/** What F3's signed path will do with a callback: verify, decrypt, parse. */
function receive(payload: Record<string, unknown>) {
  const request = sender.request(payload);
  expect(verifyFeishuSignature({
    timestamp: request.headers["x-lark-request-timestamp"]!,
    nonce: request.headers["x-lark-request-nonce"]!,
    signature: request.headers["x-lark-signature"]!,
    encryptKey: credentials.encryptKey,
    rawBody: request.rawBody,
  })).toBe(true);
  const body = parseFeishuEncryptedBody(request.rawBody);
  if (!body.ok) throw new Error(body.reason);
  const decrypted = decryptFeishuPayload(body.encrypt, credentials.encryptKey);
  if (!decrypted.ok) throw new Error(decrypted.reason);
  return parseFeishuCallback(decrypted.json);
}

describe("parseFeishuCallback", () => {
  test("url_verification", () => {
    expect(receive(sender.urlVerification("challenge-1"))).toEqual({
      kind: "url_verification",
      challenge: "challenge-1",
      token: credentials.verificationToken,
    });
    expect(parseFeishuCallback({ type: "url_verification", token: "t", challenge: "x".repeat(FEISHU_MAX_CHALLENGE_CHARS + 1) }))
      .toMatchObject({ kind: "malformed", reason: "url_verification_malformed" });
    expect(parseFeishuCallback({ type: "url_verification", challenge: "x" }))
      .toMatchObject({ kind: "malformed", reason: "url_verification_malformed" });
  });

  test("im.message.receive_v1", () => {
    const parsed = receive(sender.messageReceived({
      messageId: "om_1",
      chatId: "oc_1",
      senderOpenId: "ou_alice",
      content: { text: "@_user_1 hi" },
      mentions: [{ key: "@_user_1", openId: "ou_bob", name: "Bob" }],
      rootId: "om_root",
      threadId: "omt_1",
    }, { eventId: "ev_1" }));
    expect(parsed).toEqual({
      kind: "event",
      event: {
        kind: "message_received",
        header: {
          eventId: "ev_1",
          eventType: "im.message.receive_v1",
          createTimeMs: "1700000000000",
          token: credentials.verificationToken,
          appId: credentials.appId,
          tenantKey: credentials.tenantKey,
        },
        message: {
          messageId: "om_1",
          rootId: "om_root",
          parentId: "om_root",
          threadId: "omt_1",
          createTimeMs: "1700000000000",
          chatId: "oc_1",
          chatType: "group",
          messageType: "text",
          content: JSON.stringify({ text: "@_user_1 hi" }),
          mentions: [{ key: "@_user_1", openId: "ou_bob", name: "Bob", tenantKey: credentials.tenantKey }],
          sender: { openId: "ou_alice", senderType: "user", tenantKey: credentials.tenantKey },
        },
      },
    });
  });

  test.each([
    ["im.chat.member.bot.added_v1", "bot_added"],
    ["im.chat.member.bot.deleted_v1", "bot_deleted"],
    ["im.chat.disbanded_v1", "chat_disbanded"],
  ] as const)("%s → %s", (eventType, kind) => {
    const parsed = receive(sender.chatLifecycle(eventType, { chatId: "oc_9", external: true, operatorOpenId: "ou_op" }));
    expect(parsed).toMatchObject({
      kind: "event",
      event: { kind, chat: { chatId: "oc_9", external: true, operatorOpenId: "ou_op", operatorTenantKey: credentials.tenantKey } },
    });
  });

  test("③ im.message.reaction.created_v1 / deleted_v1: a person's reaction, or an app's (no person)", () => {
    expect(receive(sender.reaction({ messageId: "om_r", emojiType: "THUMBSUP", operation: "add", operatorOpenId: "ou_alice", actionTimeMs: 1_700_000_000_123 }, { eventId: "ev_r" })))
      .toMatchObject({
        kind: "event",
        event: {
          kind: "reaction",
          header: { eventId: "ev_r", eventType: "im.message.reaction.created_v1" },
          reaction: { operation: "add", messageId: "om_r", emojiType: "THUMBSUP", operatorType: "user", operatorOpenId: "ou_alice", actionTimeMs: 1_700_000_000_123 },
        },
      });
    expect(receive(sender.reaction({ messageId: "om_r", emojiType: "SMILE", operation: "remove", operatorType: "app" })))
      .toMatchObject({
        kind: "event",
        event: { kind: "reaction", reaction: { operation: "remove", emojiType: "SMILE", operatorType: "app", operatorOpenId: null } },
      });
  });

  test("③ a reaction without its message, sticker or time, or a person's without an open_id, is malformed", () => {
    const valid = sender.reaction({ messageId: "om_r", emojiType: "THUMBSUP", operation: "add", operatorOpenId: "ou_alice" });
    const body = valid.event as Record<string, unknown>;
    for (const event of [
      { ...body, message_id: "" },
      { ...body, reaction_type: {} },
      { ...body, action_time: "soon" },
      { ...body, action_time: "1".repeat(16) },
      { ...body, user_id: { union_id: "on_alice" } },
    ]) {
      expect(parseFeishuCallback({ ...valid, event })).toMatchObject({ kind: "malformed", reason: "event_body_malformed" });
    }
  });

  test("an unsubscribed event type is unsupported (2.2 A5), with its header", () => {
    expect(receive(sender.envelope("im.message.recalled_v1", { message_id: "om_1" }, { eventId: "ev_x" }))).toMatchObject({
      kind: "event",
      event: { kind: "unsupported", header: { eventId: "ev_x", eventType: "im.message.recalled_v1" } },
    });
  });

  test("malformed bodies keep the header when it parsed", () => {
    expect(parseFeishuCallback(null)).toEqual({ kind: "malformed", reason: "not_an_object", header: null });
    expect(parseFeishuCallback([])).toEqual({ kind: "malformed", reason: "not_an_object", header: null });
    const envelope = sender.envelope("im.message.receive_v1", { message: { message_id: "om_1" } });
    expect(parseFeishuCallback(envelope)).toMatchObject({ kind: "malformed", reason: "event_body_malformed", header: { eventType: "im.message.receive_v1" } });
    expect(parseFeishuCallback({ ...envelope, schema: "1.0" })).toMatchObject({ kind: "malformed", reason: "envelope_malformed", header: { appId: credentials.appId } });
    expect(parseFeishuCallback({ schema: "2.0", header: { event_id: "e" }, event: {} })).toMatchObject({ kind: "malformed", reason: "envelope_malformed", header: null });
    // A v1 (schema-less) event is not url_verification and not 2.0.
    expect(parseFeishuCallback({ uuid: "u", event: { type: "message" }, token: "t", ts: "1", type: "event_callback" }))
      .toMatchObject({ kind: "malformed", reason: "envelope_malformed" });
  });
});

describe("checkFeishuEventHeader (2.2 A4)", () => {
  const expected = { verificationToken: credentials.verificationToken, appId: credentials.appId, tenantKey: credentials.tenantKey };
  const header = { token: credentials.verificationToken, appId: credentials.appId, tenantKey: credentials.tenantKey };
  test("matches", () => {
    expect(checkFeishuEventHeader(header, expected)).toEqual({ ok: true });
  });
  test.each([
    ["token", { token: "wrong" }, "token_mismatch"],
    ["app_id", { appId: "cli_other" }, "app_id_mismatch"],
    ["tenant_key", { tenantKey: "other-tenant" }, "tenant_key_mismatch"],
  ] as const)("wrong %s", (_name, override, reason) => {
    expect(checkFeishuEventHeader({ ...header, ...override }, expected)).toEqual({ ok: false, reason });
  });
});

describe("parseFeishuStoredEvent (F4: an event as F3 stored it, without header.token)", () => {
  const stored = (payload: Record<string, unknown>) => {
    const { token: _token, ...header } = payload.header as Record<string, unknown>;
    return { ...payload, header };
  };

  test("a stored message and a stored lifecycle event parse with the callback's body rules", () => {
    const message = parseFeishuStoredEvent(stored(sender.messageReceived({
      messageId: "om_stored", chatId: "oc_stored", senderOpenId: "ou_stored", content: { text: "@_user_1 hi" }, rootId: "om_root",
      mentions: [{ key: "@_user_1", openId: "ou_other", name: "Other" }],
    })));
    expect(message?.kind).toBe("message_received");
    if (message?.kind !== "message_received") throw new Error("not a message");
    expect(message.header).not.toHaveProperty("token");
    expect(message.message).toMatchObject({ messageId: "om_stored", rootId: "om_root", chatId: "oc_stored" });
    expect(message.message.mentions).toEqual([{ key: "@_user_1", openId: "ou_other", name: "Other", tenantKey: credentials.tenantKey }]);
    const removed = parseFeishuStoredEvent(stored(sender.chatLifecycle("im.chat.member.bot.deleted_v1", { chatId: "oc_stored" })));
    expect(removed?.kind).toBe("bot_deleted");
    const reaction = parseFeishuStoredEvent(stored(sender.reaction({ messageId: "om_stored", emojiType: "OK", operation: "remove", operatorOpenId: "ou_stored" })));
    expect(reaction).toMatchObject({ kind: "reaction", reaction: { operation: "remove", messageId: "om_stored", emojiType: "OK", operatorOpenId: "ou_stored" } });
  });

  test("what the callback parser refuses is refused here too; a stored event never needs a token", () => {
    expect(parseFeishuStoredEvent(sender.messageReceived({ messageId: "om_t", chatId: "oc", senderOpenId: "ou_x", content: { text: "x" } }))?.kind)
      .toBe("message_received");
    expect(parseFeishuStoredEvent(stored({ ...sender.envelope("im.message.receive_v1", { message: {} }) }))).toBeNull();
    expect(parseFeishuStoredEvent({ schema: "1.0" })).toBeNull();
    expect(parseFeishuStoredEvent(null)).toBeNull();
    expect(parseFeishuStoredEvent(stored(sender.envelope("im.message.recalled_v1", {})))?.kind).toBe("unsupported");
  });
});
