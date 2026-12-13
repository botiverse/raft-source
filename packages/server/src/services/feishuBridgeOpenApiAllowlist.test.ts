// The Feishu Open API calls the bridge can make are a fixed list (Tenny, #botiverse-raft-IM-bridge:#81 b9f7d4cd):
// a call outside it fails this test. Only feishuBridgeOpenApi.ts talks to Feishu (it alone fetches), every Feishu
// path in the bridge's code is one of the list, and sendMessage refuses any path but the two message endpoints.
// In particular the bridge never lists messages or reads a message by id (no history reads). The one message read
// is a resource of a message the bot received by event (② inbound, Tenny #81): `GET messages/:id/resources/:key`.
// ③ reactions (#81): the bot adds and takes back its own reactions on a bridged message, and lists one sticker's
// reactions on it (`GET messages/:id/reactions`: reactions only, never the message) to find its own.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { createFeishuOpenApi } from "./feishuBridgeOpenApi";

const SERVICES = __dirname;
/** Every Feishu path the bridge may call, as `METHOD path` with `:id` for an id and no query string. */
const ALLOWED = new Set([
  "POST /open-apis/auth/v3/tenant_access_token/internal",
  "GET /open-apis/bot/v3/info",
  "GET /open-apis/tenant/v2/tenant/query",
  "GET /open-apis/im/v1/chats",
  "GET /open-apis/im/v1/chats/:id",
  "GET /open-apis/im/v1/chats/:id/members",
  "GET /open-apis/im/v1/chats/:id/members/is_in_chat",
  "POST /open-apis/im/v1/messages",
  "POST /open-apis/im/v1/messages/:id/reply",
  "POST /open-apis/im/v1/images",
  "POST /open-apis/im/v1/files",
  "GET /open-apis/im/v1/messages/:id/resources/:id",
  "POST /open-apis/im/v1/messages/:id/reactions",
  "GET /open-apis/im/v1/messages/:id/reactions",
  "DELETE /open-apis/im/v1/messages/:id/reactions/:id",
]);

const bridgeSources = () => readdirSync(SERVICES)
  .filter((name) => /^feishu[A-Za-z]*\.ts$/u.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".testkit.ts"))
  .map((name) => ({ name, source: readFileSync(join(SERVICES, name), "utf8") }));

const normalize = (path: string) => path.replace(/\$\{[^}]*\}/gu, ":id").replace(/\?.*$/u, "").replace(/:id:id/gu, ":id");

test("only feishuBridgeOpenApi.ts makes HTTP requests", () => {
  for (const { name, source } of bridgeSources()) {
    if (name === "feishuBridgeOpenApi.ts") continue;
    assert.doesNotMatch(source, /\bfetch\s*\(|doFetch\s*\(|from "node:https?"|from "undici"|axios/u, name);
  }
});

test("every Feishu path written in the bridge's code is on the list", () => {
  const found = new Set<string>();
  for (const { name, source } of bridgeSources()) {
    for (const match of source.matchAll(/["`](\/open-apis\/[^"`]*)["`]/gu)) {
      const path = normalize(match[1]!);
      found.add(path);
      assert.ok([...ALLOWED].some((entry) => entry.endsWith(` ${path}`)), `${name}: ${path} is not an allowed Feishu call`);
    }
  }
  // Nothing on the list is dead either: the list is what the code calls.
  for (const entry of ALLOWED) assert.ok(found.has(entry.split(" ")[1]!), `${entry} is listed but not called`);
});

test("each Open API method calls exactly its listed endpoint; no history read exists", async () => {
  const calls: string[] = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/\/(oc|om|ou|img|file|rx)_[A-Za-z0-9]+/gu, "/:id");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return new Response(JSON.stringify({ code: 1 }), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const api = createFeishuOpenApi({ region: "feishu", fetch: recording });
  await api.requestTenantToken({ appId: "cli_a", appSecret: "s" });
  await api.getBotInfo("t");
  await api.getTenant("t");
  await api.listChats("t");
  await api.getChat("t", "oc_1");
  await api.isBotInChat("t", "oc_1");
  await api.listChatMembers("t", "oc_1");
  await api.sendMessage("t", { path: "/open-apis/im/v1/messages?receive_id_type=chat_id", body: {} });
  await api.sendMessage("t", { path: "/open-apis/im/v1/messages/om_1/reply", body: {} });
  await api.uploadImage("t", { bytes: Buffer.from([1]) });
  await api.uploadFile("t", { fileType: "pdf", fileName: "a.pdf", bytes: Buffer.from([1]) });
  await api.downloadMessageResource("t", { messageId: "om_1", fileKey: "img_1", type: "image" });
  await api.downloadMessageResource("t", { messageId: "om_1", fileKey: "file_1", type: "file" });
  await api.addMessageReaction("t", { messageId: "om_1", emojiType: "THUMBSUP" });
  await api.listMessageReactions("t", { messageId: "om_1", emojiType: "THUMBSUP" });
  await api.deleteMessageReaction("t", { messageId: "om_1", reactionId: "rx_1" });
  assert.deepEqual(new Set(calls), ALLOWED);
  // sendMessage refuses every other path, a message list or a read by id included, without a request.
  const before = calls.length;
  for (const path of ["/open-apis/im/v1/messages", "/open-apis/im/v1/messages/om_1", "/open-apis/im/v1/messages?container_id=oc_1",
    "/open-apis/im/v1/messages/om_1/resources/img_1?type=image", "/open-apis/im/v1/chats/oc_1/announcement",
    // A dot segment as the id would resolve to another path.
    "/open-apis/im/v1/messages/../reply", "/open-apis/im/v1/messages/./reply"]) {
    assert.deepEqual(await api.sendMessage("t", { path, body: {} }), { transport: "not_sent", reason: "path_not_allowed" }, path);
  }
  assert.equal(calls.length, before);
  // The download refuses ids that would leave its path (a dot segment, a separator, a slash), without a request.
  for (const [messageId, fileKey] of [["..", "img_1"], [".", "img_1"], ["om_1", ".."], ["om_1", "a/b"], ["om_1/..", "img_1"],
    ["om_1", "img_1:x"], ["om_1", "img_1?type=file"], ["om_1", ""]] as const) {
    assert.deepEqual(await api.downloadMessageResource("t", { messageId, fileKey, type: "image" }), { ok: false, kind: "refused", code: null }, `${messageId} ${fileKey}`);
  }
  assert.equal(calls.length, before);
  // The reaction calls refuse ids that would leave their path, and a sticker name that is not one, without a request.
  for (const messageId of ["..", ".", "om_1/..", "om_1?x=1", ""]) {
    assert.deepEqual(await api.addMessageReaction("t", { messageId, emojiType: "OK" }), { ok: false, kind: "not_sent" }, messageId);
    assert.deepEqual(await api.listMessageReactions("t", { messageId, emojiType: "OK" }), { ok: false, kind: "not_sent" }, messageId);
    assert.deepEqual(await api.deleteMessageReaction("t", { messageId, reactionId: "rx_1" }), { ok: false, kind: "not_sent" }, messageId);
  }
  // A reaction id goes out percent-encoded as one segment; only a dot segment, an empty, unprintable or oversized one
  // is refused.
  for (const reactionId of ["..", ".", "", "rx 1", "rx_1\n", "rx_1\u00e9", "x".repeat(321)]) {
    assert.deepEqual(await api.deleteMessageReaction("t", { messageId: "om_1", reactionId }), { ok: false, kind: "not_sent" }, reactionId);
  }
  for (const emojiType of ["", "OK&page_size=1", "OK/..", "👍"]) {
    assert.deepEqual(await api.addMessageReaction("t", { messageId: "om_1", emojiType }), { ok: false, kind: "not_sent" }, emojiType);
  }
  assert.equal(calls.length, before);
  // No message list or read by id: the only GETs under messages/ are a resource of one message and one message's
  // reactions.
  for (const call of calls) {
    assert.ok(!/^GET \/open-apis\/im\/v1\/messages/u.test(call) || call === "GET /open-apis/im/v1/messages/:id/resources/:id"
      || call === "GET /open-apis/im/v1/messages/:id/reactions", call);
  }
});

test("a reaction id with base64 characters is one encoded path segment (#81 R5)", async () => {
  const paths: string[] = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    paths.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    const body = init?.method === "POST"
      ? { code: 0, msg: "success", data: { reaction_id: "ZCaC/ab+c==" } }
      : { code: 0, msg: "success", data: { has_more: false, items: [
        { reaction_id: "ZCaC/ab+c==", operator: { operator_type: "app", operator_id: "cli_a" } },
        { reaction_id: "Yu+8/Q==", operator: { operator_type: "user", operator_id: "ou_1" } },
      ] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const api = createFeishuOpenApi({ region: "feishu", fetch: recording });
  assert.deepEqual(await api.addMessageReaction("t", { messageId: "om_1", emojiType: "THUMBSUP" }), { ok: true, value: { reactionId: "ZCaC/ab+c==" } });
  assert.deepEqual(await api.listMessageReactions("t", { messageId: "om_1", emojiType: "THUMBSUP" }), { ok: true, value: { complete: true, reactions: [
    { reactionId: "ZCaC/ab+c==", operatorType: "app", operatorId: "cli_a" },
    { reactionId: "Yu+8/Q==", operatorType: "user", operatorId: "ou_1" },
  ] } });
  assert.deepEqual(await api.deleteMessageReaction("t", { messageId: "om_1", reactionId: "ZCaC/ab+c==" }), { ok: true, value: null });
  assert.equal(paths.at(-1), "DELETE /open-apis/im/v1/messages/om_1/reactions/ZCaC%2Fab%2Bc%3D%3D");
});
