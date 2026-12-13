// The Feishu send request record (F5a; design "飞书 bridge MVP" 5.4; Bohan,
// #raft-architecture:#44): only an explicit list of metadata fields is ever
// stored, whatever the request object carries; a stored record that is not
// exactly that shape does not read back (a resend then refuses).
import assert from "node:assert/strict";

import { test } from "vitest";

import {
  feishuContentSha256,
  feishuRecordedShape,
  feishuSendBody,
  feishuSendPath,
  feishuSendUuid,
  parseFeishuProviderRequestRecord,
  renderFeishuSendRequest,
  FEISHU_OUTBOUND_RENDERER_VERSION,
  FEISHU_PROVIDER_REQUEST_SCHEMA,
  type FeishuSendRequest,
} from "./feishuBridgeOutboundRequest";
import type { FeishuBridgeRenderSnapshot } from "./feishuBridgeFrozenSnapshot";

const DELIVERY = "0f8fad5b-d9cb-469f-a165-70867728950e";

const request: FeishuSendRequest = {
  shape: "reply_in_thread",
  target: "om_root000001",
  uuid: DELIVERY,
  msgType: "post",
  content: JSON.stringify({ zh_cn: { title: "Ann", content: [[{ tag: "md", text: "secret body" }]] } }),
  mentionedOpenIds: ["ou_b", "ou_a", "ou_a"],
  truncated: false,
  fallback: null,
  renderer: FEISHU_OUTBOUND_RENDERER_VERSION,
};

test("a record holds only the allowlisted fields: no token, header, secret or body, even when the request object carries them", () => {
  const carrying = {
    ...request,
    token: "t-tenant-access-token",
    authorization: "Bearer t-tenant-access-token",
    appSecret: "app-secret-value",
    headers: { authorization: "Bearer x" },
  } as FeishuSendRequest;
  const shape = feishuRecordedShape(carrying, new Date("2026-12-02T00:00:00.000Z"));
  assert.deepEqual(Object.keys(shape).sort(), [
    "contentSha256", "endpoint", "fallback", "mentionedOpenIds", "msgType", "recordedAt", "renderer", "replyInThread",
    "shape", "target", "truncated", "uuid",
  ]);
  const stored = JSON.stringify(shape);
  for (const leak of ["t-tenant-access-token", "Bearer", "app-secret-value", "secret body", "authorization"]) {
    assert.ok(!stored.includes(leak), leak);
  }
  assert.equal(shape.contentSha256, feishuContentSha256(request.content));
  assert.deepEqual(shape.mentionedOpenIds, ["ou_a", "ou_b"]);
  assert.deepEqual([shape.endpoint, shape.replyInThread], ["reply", true]);
});

test("a stored record reads back only when it is exactly the record shape", () => {
  const shape = feishuRecordedShape(request, new Date("2026-12-02T00:00:00.000Z"));
  const record = { schema: FEISHU_PROVIDER_REQUEST_SCHEMA, shapes: [shape] };
  assert.deepEqual(parseFeishuProviderRequestRecord(record), record);
  assert.equal(parseFeishuProviderRequestRecord({ ...record, token: "x" }), null, "an extra top-level field");
  assert.equal(parseFeishuProviderRequestRecord({ ...record, shapes: [{ ...shape, content: request.content }] }), null, "a body");
  assert.equal(parseFeishuProviderRequestRecord({ ...record, shapes: [{ ...shape, replyInThread: false }] }), null, "an inconsistent shape");
  assert.equal(parseFeishuProviderRequestRecord({ ...record, shapes: [] }), null);
  // Both renderer versions read back (reader first: a v2 record from a newer worker can be resent as recorded, and
  // a v1 one from an older worker after v2 writes start); an unknown renderer does not.
  for (const renderer of ["feishu-outbound-render.v1", "feishu-outbound-render.v2"]) {
    const named = { ...record, shapes: [{ ...shape, renderer }] };
    assert.deepEqual(parseFeishuProviderRequestRecord(named), named, renderer);
  }
  assert.equal(parseFeishuProviderRequestRecord({ ...record, shapes: [{ ...shape, renderer: "feishu-outbound-render.v9" }] }), null);
});

test("a request renders with the renderer it names: new requests are v2 (the author as the title); v1 rebuilds its bold prefix byte for byte", () => {
  const snapshot = {
    authorName: "Bot_1", senderType: "agent", sanitizedText: "hi", feishuMentions: [], unsyncedAttachmentCount: 0,
    sourcePermalink: "https://app.raft.build/s/x/c/y/m/z",
  } as Partial<FeishuBridgeRenderSnapshot> as FeishuBridgeRenderSnapshot;
  const at = { snapshot, deliveryId: DELIVERY, mentionableOpenIds: new Set<string>(), shape: "create" as const, target: "oc_x", fallback: null };
  const v1Content = JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: "**Bot\\_1 (Agent)**：\nhi" }]] } });
  const v1 = renderFeishuSendRequest({ ...at, renderer: "feishu-outbound-render.v1" });
  assert.equal(v1.content, v1Content);
  assert.equal(feishuRecordedShape(v1, new Date()).renderer, "feishu-outbound-render.v1");
  const v2 = renderFeishuSendRequest({ ...at, renderer: "feishu-outbound-render.v2" });
  assert.equal(v2.content, JSON.stringify({ zh_cn: { title: "Bot_1 (Agent)", content: [[{ tag: "md", text: "hi" }]] } }));
  assert.equal(feishuRecordedShape(v2, new Date()).renderer, "feishu-outbound-render.v2");
  const current = renderFeishuSendRequest(at);
  assert.equal(current.renderer, "feishu-outbound-render.v2");
  assert.equal(current.content, v2.content);
});

test("requests: the endpoint and body per shape (5.4), and the uuids of the fallbacks (at most 50 characters)", () => {
  assert.equal(feishuSendPath({ shape: "create", target: "oc_x" }), "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(feishuSendPath({ shape: "reply", target: "om_root000001" }), "/open-apis/im/v1/messages/om_root000001/reply");
  assert.deepEqual(feishuSendBody({ ...request, shape: "create", target: "oc_x" }),
    { receive_id: "oc_x", msg_type: "post", content: request.content, uuid: DELIVERY });
  assert.deepEqual(feishuSendBody(request), { msg_type: "post", content: request.content, reply_in_thread: true, uuid: DELIVERY });
  assert.equal(feishuSendUuid(DELIVERY, "reply_without_thread"), `${DELIVERY}:r1`);
  assert.equal(feishuSendUuid(DELIVERY, "top_level"), `${DELIVERY}:t1`);
  assert.ok(feishuSendUuid(DELIVERY, "top_level").length <= 50);
});
