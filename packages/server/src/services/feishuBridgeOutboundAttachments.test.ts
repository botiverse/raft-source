// ② Raft → 飞书 files (#botiverse-raft-IM-bridge:#81): how each file goes, the name Feishu shows, the uuid, the
// recorded entry read back strictly, and the upload calls against the fake Feishu server (classification only;
// never the body or Feishu's message text).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, test } from "vitest";

import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import {
  FEISHU_ATTACHMENTS_PER_MESSAGE,
  FEISHU_FILE_MAX_BYTES,
  FEISHU_IMAGE_MAX_BYTES,
  feishuAttachmentContent,
  feishuAttachmentUuid,
  feishuFileType,
  feishuFileUnknownMarker,
  feishuFileUnknownSince,
  feishuUploadFileName,
  parseFeishuRecordedAttachments,
  planFeishuAttachment,
} from "./feishuBridgeOutboundAttachments";
import { parseFeishuProviderRequestRecord } from "./feishuBridgeOutboundRequest";

describe("planFeishuAttachment", () => {
  test.each([
    ["photo.jpg", "image/jpeg", 1024, { kind: "image" }],
    ["photo.png", "image/png; charset=binary", FEISHU_IMAGE_MAX_BYTES, { kind: "image" }],
    ["photo.png", "image/png", FEISHU_IMAGE_MAX_BYTES + 1, { kind: "file", fileType: "stream" }],
    ["drawing.svg", "image/svg+xml", 1024, { kind: "file", fileType: "stream" }],
    ["report.PDF", "application/octet-stream", 1024, { kind: "file", fileType: "pdf" }],
    ["sheet", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 1024, { kind: "file", fileType: "xls" }],
    ["notes.docx", "application/octet-stream", 1024, { kind: "file", fileType: "doc" }],
    ["deck.pptx", "", 1024, { kind: "file", fileType: "ppt" }],
    ["clip.mp4", "video/mp4", FEISHU_FILE_MAX_BYTES, { kind: "file", fileType: "mp4" }],
    ["voice.opus", "audio/opus", 1024, { kind: "file", fileType: "opus" }],
    ["big.zip", "application/zip", FEISHU_FILE_MAX_BYTES + 1, { kind: "unsynced", reason: "too_large" }],
    ["empty.txt", "text/plain", 0, { kind: "unsynced", reason: "empty" }],
  ])("%s (%s, %i bytes)", (filename, mimeType, sizeBytes, expected) => {
    assert.deepEqual(planFeishuAttachment({ filename, mimeType, sizeBytes }, 0), expected);
  });

  test("past the per-message limit a file stays in the notice line", () => {
    const file = { filename: "a.png", mimeType: "image/png", sizeBytes: 10 };
    assert.deepEqual(planFeishuAttachment(file, FEISHU_ATTACHMENTS_PER_MESSAGE - 1), { kind: "image" });
    assert.deepEqual(planFeishuAttachment(file, FEISHU_ATTACHMENTS_PER_MESSAGE), { kind: "unsynced", reason: "over_file_limit" });
  });

  test("file types fall back to stream", () => {
    assert.equal(feishuFileType("archive.tar.gz", "application/gzip"), "stream");
    assert.equal(feishuFileType("x", "application/pdf"), "pdf");
  });
});

describe("feishuUploadFileName", () => {
  test.each([
    ["report.pdf", "report.pdf"],
    ["../../etc/passwd", "passwd"],
    ["C:\\Users\\me\\plan.xlsx", "plan.xlsx"],
    ["evil\u202Efdp.exe", "evilfdp.exe"],
    ["line\nbreak\t.txt", "linebreak.txt"],
    ["say \"hi\".txt", "say hi.txt"],
    ["...hidden", "file.hidden"],
    ["..", "file"],
    ["", "file"],
    ["   ", "file"],
    [".pdf", "file.pdf"],
  ])("%j → %j", (input, expected) => {
    assert.equal(feishuUploadFileName(input), expected);
  });

  test("bounded to 200 units, the extension kept, never splitting a surrogate pair", () => {
    const name = feishuUploadFileName(`${"😀".repeat(150)}.pdf`);
    assert.ok(name.length <= 200);
    assert.ok(name.endsWith(".pdf"));
    assert.equal(name, `${"😀".repeat(98)}.pdf`);
  });
});

describe("recorded files", () => {
  const id = randomUUID();
  const sent = {
    sourceAttachmentId: randomUUID(), position: 0, msgType: "image", key: "img_v3_abc", uuid: feishuAttachmentUuid(id, 0),
    unsyncedReason: null, messageId: null, sendFailure: null,
  };
  const unsynced = {
    sourceAttachmentId: randomUUID(), position: 1, msgType: null, key: null, uuid: null,
    unsyncedReason: "upload_refused:feishu_234011", messageId: null, sendFailure: null,
  };

  test("the uuid fits Feishu's 50 characters", () => {
    assert.ok(feishuAttachmentUuid(randomUUID(), FEISHU_ATTACHMENTS_PER_MESSAGE - 1).length <= 50);
  });

  test("read back only when each entry is exactly one, in position order", () => {
    assert.ok(parseFeishuRecordedAttachments([sent, unsynced]));
    assert.ok(parseFeishuRecordedAttachments([{ ...sent, messageId: "om_123", sendFailure: null }, unsynced]));
    for (const broken of [
      [unsynced, sent],
      [{ ...sent, filename: "a.png" }],
      [{ ...sent, key: null }],
      [{ ...sent, key: "bad key" }],
      [{ ...unsynced, key: "img_v3_abc" }],
      [{ ...unsynced, unsyncedReason: "because" }],
      [sent, { ...unsynced, sourceAttachmentId: sent.sourceAttachmentId }],
      [{ ...sent, sendFailure: "x".repeat(161) }],
      "not a list",
    ]) assert.equal(parseFeishuRecordedAttachments(broken), null, JSON.stringify(broken));
  });

  test("a request record with files reads back; one with a broken files entry or another key does not", () => {
    const shape = {
      endpoint: "create", shape: "create", target: "oc_1", uuid: id, msgType: "post", replyInThread: null,
      contentSha256: "0".repeat(64), mentionedOpenIds: [], truncated: false, fallback: null,
      renderer: "feishu-outbound-render.v1", recordedAt: new Date().toISOString(),
    };
    const base = { schema: "feishu-provider-request.v1", shapes: [shape] };
    assert.ok(parseFeishuProviderRequestRecord(base));
    assert.ok(parseFeishuProviderRequestRecord({ ...base, attachments: [sent] }));
    assert.equal(parseFeishuProviderRequestRecord({ ...base, attachments: [{ ...sent, position: 3 }] }), null);
    assert.equal(parseFeishuProviderRequestRecord({ ...base, files: [sent] }), null);
    // The body Feishu created, kept while files are still to go: only with the files, ids checked.
    assert.ok(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], body: { messageId: "om_1", threadId: null } }));
    assert.ok(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], body: { messageId: "om_1", threadId: "omt_1" } }));
    assert.equal(parseFeishuProviderRequestRecord({ ...base, body: { messageId: "om_1", threadId: null } }), null);
    assert.equal(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], body: { messageId: "bad id", threadId: null } }), null);
    assert.equal(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], body: { messageId: "om_1", threadId: null, extra: 1 } }), null);
  });

  test("a record's upload result reads back only with files, one of two results and a time", () => {
    const shape = {
      endpoint: "create", shape: "create", target: "oc_1", uuid: id, msgType: "post", replyInThread: null,
      contentSha256: "0".repeat(64), mentionedOpenIds: [], truncated: false, fallback: null,
      renderer: "feishu-outbound-render.v1", recordedAt: new Date().toISOString(),
    };
    const base = { schema: "feishu-provider-request.v1", shapes: [shape] };
    const at = new Date().toISOString();
    assert.ok(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], upload: { result: "ok", at } }));
    assert.ok(parseFeishuProviderRequestRecord({ ...base, attachments: [sent, unsynced], upload: { result: "scope_missing", at } }));
    for (const upload of [{ result: "refused", at }, { result: "ok" }, { result: "ok", at: "soon" }, { result: "ok", at, extra: 1 }, null]) {
      assert.equal(parseFeishuProviderRequestRecord({ ...base, attachments: [sent], upload }), null, JSON.stringify(upload));
    }
    assert.equal(parseFeishuProviderRequestRecord({ ...base, upload: { result: "ok", at } }), null, "only with files");
  });

  test("an unknown file's marker keeps its first possible send", () => {
    assert.equal(feishuFileUnknownMarker(false, 1_700_000_000_123, "feishu_no_response:timeout"), "unknown:1700000000123:feishu_no_response:timeout");
    assert.equal(feishuFileUnknownMarker(true, 5, "feishu_99991400"), "unknown_again:5:feishu_99991400");
    assert.equal(feishuFileUnknownSince("unknown:1700000000123:feishu_no_response:timeout"), 1_700_000_000_123);
    assert.equal(feishuFileUnknownSince("unknown_again:5:feishu_99991400"), 5);
    for (const other of [null, "unknown:feishu_attempt_lost", "gave_up:x", "feishu_230002"]) assert.equal(feishuFileUnknownSince(other), null);
    assert.ok(feishuFileUnknownMarker(false, Date.now(), "x".repeat(300)).length <= 160);
  });

  test("message content names only the key", () => {
    assert.equal(feishuAttachmentContent({ msgType: "image", key: "img_1" }), "{\"image_key\":\"img_1\"}");
    assert.equal(feishuAttachmentContent({ msgType: "file", key: "file_1" }), "{\"file_key\":\"file_1\"}");
  });
});

describe("uploads (fake Feishu)", () => {
  let fake: FakeFeishuServer;
  let token: string;
  beforeEach(async () => {
    fake = await createFakeFeishuServer();
    const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
    const issued = await api.requestTenantToken({ appId: fake.app.appId, appSecret: fake.app.appSecret });
    assert.equal(issued.kind, "token");
    token = (issued as { token: string }).token;
  });
  afterEach(async () => { await fake.close(); });

  test("an image and a file upload return their keys; the multipart fields are Feishu's", async () => {
    const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
    const image = await api.uploadImage(token, { bytes: Buffer.from([1, 2, 3]) });
    const file = await api.uploadFile(token, { fileType: "pdf", fileName: "a.pdf", bytes: Buffer.from("pdf") });
    assert.deepEqual(image, { ok: true, key: fake.uploads[0]!.key });
    assert.deepEqual(file, { ok: true, key: fake.uploads[1]!.key });
    assert.deepEqual(fake.uploads[0]!.fields, { image_type: "message" });
    assert.deepEqual(fake.uploads[1]!.fields, { file_type: "pdf", file_name: "a.pdf" });
    assert.equal(fake.uploads[1]!.partFilename, "a.pdf");
    assert.ok(fake.requests.filter((request) => request.route !== "token").every((request) => request.authorization === `Bearer ${token}`));
  });

  test.each([
    [{ kind: "error_code", code: 99991672 } as const, { ok: false, kind: "scope_missing", code: 99991672 }],
    [{ kind: "error_code", code: 234011 } as const, { ok: false, kind: "refused", code: 234011 }],
    [{ kind: "token_invalid" } as const, { ok: false, kind: "token_invalid", code: 99991663 }],
    [{ kind: "rate_limited", resetSeconds: 3 } as const, { ok: false, kind: "rate_limited", code: 99991400, rateLimitReset: "3" }],
    [{ kind: "server_error" } as const, { ok: false, kind: "unavailable", code: 1000003 }],
    [{ kind: "disconnect_before" } as const, { ok: false, kind: "unavailable", code: null }],
  ])("%j → %j", async (fault, expected) => {
    const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
    fake.injectFault("image_upload", fault);
    assert.deepEqual(await api.uploadImage(token, { bytes: Buffer.from([1]) }), expected);
  });
});
