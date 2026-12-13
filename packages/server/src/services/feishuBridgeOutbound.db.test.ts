// Feishu bridge outbound (F5a; design "飞书 bridge MVP" 5, 8.3 F5;
// #botiverse-raft-IM-bridge:#73): Raft messages in a paired channel sent to
// the Feishu group through the real message send, the shared outbox and
// worker, and the Feishu runtime, against the fake Feishu server. Every row of
// 5.5's table, the request record (5.4), the fallbacks with their own uuid,
// an unknown outcome kept for review in its original place, the pair paused
// by Feishu's answer and stopping the next send at once, files sent as their
// own image / file messages after the body (②) and never as a transfer job,
// thread replies into the Raft root's Feishu thread and waiting inbound
// replies settled by an outbound root.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  attachmentObjects,
  attachments,
  externalActorProjections,
  externalAddressabilityProjections,
  externalDeliveryPartitions,
  externalMentionFacts,
  serverMembers,
  users,
  externalAttachmentTransferJobs,
  externalChannelBindings,
  externalDeliveryAttempts,
  externalMessageLinks,
  externalOutboundDeliveries,
  feishuThreadRootWaits,
  messages,
} from "../db/schema";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { withChannelDelivery } from "../test/orchestratorStub";
import { seedExternalOutboundRoutingBinding } from "../test/externalOutboundRoutingBinding";
import {
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests,
  installOrdinaryMessageOutboundRuntime,
  mintSlackBridgeReconciliationMarker,
  parseExternalOutboundFrozenSnapshot,
} from "./externalDeliveryOutboxService";
import { parseSlackBridgeFrozenSnapshot } from "./slackBridgeFrozenSnapshot";
import { __setExternalDeliveryAcceptedTransactionHookForTests } from "./externalDeliveryWorkerService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import {
  feishuContentSha256,
  feishuSentAttachmentCount,
  FEISHU_PROVIDER_REQUEST_SCHEMA,
  FEISHU_THREAD_GONE_NOTICE,
  parseFeishuProviderRequestRecord,
  renderFeishuSendRequest,
  type FeishuOutboundRendererVersion,
} from "./feishuBridgeOutboundRequest";
import { parseFeishuBridgeFrozenSnapshot } from "./feishuBridgeFrozenSnapshot";
import { createFeishuBridgeOutboundRuntime, type FeishuBridgeOutboundRuntime } from "./feishuBridgeOutboundRuntime";
import { broadcastAndDeliver } from "./messageService";
import { feishuBridgeMissingScopes } from "./feishuBridgeMissingScopes";
import type { StorageBackend } from "./storageService";

const CHAT = "oc_outbound01";

let fake: FakeFeishuServer;
let runtimes: FeishuBridgeOutboundRuntime[] = [];
/** ②: the files' bytes, as the process's storage would hold them. */
const storedFiles = new Map<string, Buffer>();
const memoryStorage = {
  async put(key: string, data: Buffer) { storedFiles.set(key, data); },
  async get(key: string) {
    const bytes = storedFiles.get(key);
    if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return Readable.from([bytes]);
  },
  async delete(key: string) { storedFiles.delete(key); },
} as StorageBackend;
beforeEach(async () => {
  storedFiles.clear();
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Outbound group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  __setExternalDeliveryAcceptedTransactionHookForTests(null);
  for (const runtime of runtimes) await runtime.stop();
  runtimes = [];
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  await fake.close();
});

interface Outbound {
  h: FeishuInboundHarness;
  runtime: FeishuBridgeOutboundRuntime;
  logs: string[];
  notices: string[];
  send(content: string, options?: { attachmentIds?: string[]; threadParentId?: string; mentions?: Array<{ id: string; name: string }>;
    /** Sent by this Agent of the channel instead of the owner. */
    agent?: { id: string; name: string } }): Promise<typeof messages.$inferSelect>;
  /** Ticks until the queue has nothing the runtime can move (bounded). */
  drain(): Promise<void>;
  delivery(messageId: string): Promise<typeof externalOutboundDeliveries.$inferSelect>;
  attempts(deliveryId: string): Promise<Array<typeof externalDeliveryAttempts.$inferSelect>>;
  sends(): FakeFeishuServer["requests"];
}

async function outbound(seed: Parameters<typeof createFeishuInboundHarness>[0], db: Parameters<typeof createFeishuInboundHarness>[1], options: {
  /** Wraps the runtime's Open API (e.g. to act while Feishu answers). */
  api?: (real: ReturnType<typeof createFeishuOpenApi>, h: FeishuInboundHarness) => ReturnType<typeof createFeishuOpenApi>;
  afterPrepare?: (deliveryId: string) => Promise<void>;
  beforeResendChecks?: (deliveryId: string) => Promise<void>;
  headsPerTick?: number;
} = {}): Promise<Outbound> {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const logs: string[] = [];
  const notices: string[] = [];
  const real = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const api = options.api ? options.api(real, h) : real;
  const runtime = createFeishuBridgeOutboundRuntime({
    db, api, tokens: h.runtime.tokens, reconciliationKey: "feishu-outbound-test", now: h.now, manualTicks: true,
    storage: memoryStorage, attachmentRetryWaitMs: () => 1,
    ...(options.afterPrepare ? { afterPrepareForTests: options.afterPrepare } : {}),
    ...(options.beforeResendChecks ? { beforeResendChecksForTests: options.beforeResendChecks } : {}),
    ...(options.headsPerTick ? { headsPerTick: options.headsPerTick } : {}),
    log: (line) => logs.push(line),
    onNotices: (rows) => { notices.push(...rows.map((row) => row.content)); },
  });
  runtime.start();
  runtimes.push(runtime);
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const [owner] = await db.select().from(users).where(eq(users.id, h.ownerId));
  return {
    h, runtime, logs, notices,
    async send(content, sendOptions = {}) {
      let channelId = h.channelId;
      if (sendOptions.threadParentId) {
        const { getOrCreateThreadForChannel } = await import("./channelService");
        const thread = await getOrCreateThreadForChannel(h.channelId, sendOptions.threadParentId, h.ownerId, "user");
        channelId = thread.id;
      }
      return broadcastAndDeliver(io, orchestrator, {
        channelId, content,
        ...(sendOptions.agent
          ? { senderType: "agent" as const, senderId: sendOptions.agent.id, senderName: sendOptions.agent.name }
          : { senderType: "user" as const, senderId: h.ownerId, senderName: owner!.name }),
        ...(sendOptions.attachmentIds ? { attachmentIds: sendOptions.attachmentIds } : {}),
        ...(sendOptions.mentions ? { mentions: sendOptions.mentions.map((mention) => ({ type: "external" as const, ...mention })) } : {}),
      });
    },
    async drain() {
      for (let round = 0; round < 6; round += 1) await runtime.runOnce();
    },
    async delivery(messageId) {
      const [row] = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.sourceMessageId, messageId));
      assert.ok(row, "the message was queued for Feishu");
      return row;
    },
    attempts: (deliveryId) => db.select().from(externalDeliveryAttempts).where(eq(externalDeliveryAttempts.deliveryId, deliveryId))
      .orderBy(asc(externalDeliveryAttempts.attemptNumber)),
    sends: () => fake.requests.filter((request) => request.route === "send" || request.route === "reply"),
  };
}

/** A text message's text, or a post's md text ("" for a post with only its title). */
const textOf = (content: string) => {
  const parsed = JSON.parse(content) as { text?: string; zh_cn?: { content: Array<Array<{ text: string }>> } };
  return parsed.text ?? parsed.zh_cn!.content[0]?.[0]?.text ?? "";
};
/** A post's title: the author. */
const titleOf = (content: string) => (JSON.parse(content) as { zh_cn: { title: string } }).zh_cn.title;

test("a top-level message is sent once to the group as a post titled with the author, accepted, linked, and its request recorded as metadata only", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const sent = await o.send("hello **Feishu** <at user_id=\"all\"></at>");
  const queued = await o.delivery(sent.id);
  assert.equal(queued.deliveryContractVersion, "feishu-bridge-delivery.v1");
  assert.equal(queued.renderSnapshotSchema, "feishu-bridge-render-snapshot.v1");
  assert.deepEqual((queued.renderSnapshot as { attachments: unknown[] }).attachments, []);
  await o.drain();
  assert.equal(fake.messages.length, 1);
  const [message] = fake.messages;
  assert.equal(message!.chatId, CHAT);
  assert.equal(message!.msgType, "post");
  assert.equal(message!.uuid, queued.id, "the first send's uuid is the delivery id");
  const text = textOf(message!.content);
  assert.equal(text, "hello **Feishu** &lt;at user_id=\"all\"&gt;&lt;/at&gt;", "no real @all can be injected");
  assert.ok(titleOf(message!.content).length > 0, "the author is the title");
  const accepted = await o.delivery(sent.id);
  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.providerMessageId, message!.messageId);
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, sent.id));
  assert.deepEqual([link!.provider, link!.outcomeState, link!.providerMessageId, link!.providerThreadId], ["feishu", "accepted", message!.messageId, null]);
  const [attempt] = await o.attempts(queued.id);
  const record = attempt!.providerRequest as { schema: string; shapes: Array<Record<string, unknown>> };
  assert.equal(record.schema, FEISHU_PROVIDER_REQUEST_SCHEMA);
  assert.deepEqual(Object.keys(record.shapes[0]!).sort(), [
    "contentSha256", "endpoint", "fallback", "mentionedOpenIds", "msgType", "recordedAt", "renderer", "replyInThread",
    "shape", "target", "truncated", "uuid",
  ]);
  assert.equal(record.shapes[0]!.target, CHAT);
  // Bohan (#44): no credential, header or body can be in the record.
  const stored = JSON.stringify(record);
  for (const token of fake.issuedTokens()) assert.ok(!stored.includes(token.token));
  for (const leak of ["hello", "Bearer", "authorization", "app_secret", o.h.credentials.appSecret, o.h.credentials.encryptKey, o.h.credentials.verificationToken]) {
    assert.ok(!stored.toLowerCase().includes(leak.toLowerCase()), leak);
  }
});

test("a Raft thread reply goes into the Feishu thread of its root (reply_in_thread to the root's message id), linked with that root as its thread", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const root = await o.send("root");
  await o.drain();
  const rootId = fake.messages[0]!.messageId;
  const reply = await o.send("a reply", { threadParentId: root.id });
  await o.drain();
  const sent = o.sends().at(-1)!;
  assert.equal(sent.route, "reply");
  assert.equal(sent.path, `/open-apis/im/v1/messages/${rootId}/reply`);
  assert.equal((sent.body as { reply_in_thread: boolean }).reply_in_thread, true);
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, reply.id));
  assert.equal(link!.providerThreadId, rootId);
  assert.equal((await o.delivery(reply.id)).state, "accepted");
});

async function file(o: Outbound, db: Parameters<typeof outbound>[1], name: string, options: {
  mimeType?: string; bytes?: Buffer; sizeBytes?: number; digest?: "right" | "wrong" | "none"; channelId?: string;
  /** Uploaded by this Agent instead of the owner. */
  agentId?: string;
} = {}) {
  const uploader = options.agentId ? { uploaderId: options.agentId, uploaderType: "agent" as const }
    : { uploaderId: o.h.ownerId, uploaderType: "user" as const };
  const bytes = options.bytes ?? Buffer.from(`bytes of ${name}`);
  const storageKey = `${o.h.serverId}/${randomUUID()}`;
  storedFiles.set(storageKey, bytes);
  const digest = options.digest ?? "none";
  const contentHash = digest === "none" ? null
    : digest === "right" ? createHash("sha256").update(bytes).digest("hex") : "0".repeat(64);
  const [object] = await db.insert(attachmentObjects).values({
    originServerId: o.h.serverId, ...uploader,
    storageKey, contentHash, mimeType: options.mimeType ?? "image/png", sizeBytes: options.sizeBytes ?? bytes.length,
  }).returning();
  const [row] = await db.insert(attachments).values({
    objectId: object!.id, messageId: null, pendingChannelId: options.channelId ?? o.h.channelId,
    channelId: options.channelId ?? o.h.channelId, ...uploader, filename: name,
  }).returning();
  return row!.id;
}

type RecordedFiles = Array<{ sourceAttachmentId: string; position: number; msgType: string | null; key: string | null; uuid: string | null;
  unsyncedReason: string | null; messageId: string | null; sendFailure: string | null }>;
const filesOf = async (o: Outbound, deliveryId: string) => {
  const attempts = await o.attempts(deliveryId);
  return (attempts.at(-1)!.providerRequest as { attachments?: RecordedFiles }).attachments;
};

test("② files: a message with text, an image and a pdf sends the body (no notice), then an image message and a file message in order, each with its own uuid; the record keeps keys and message ids, never a filename; no transfer job", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const pdf = Buffer.from("%PDF-1.4 tiny");
  const image = await file(o, db, "photo.png", { bytes: png, digest: "right" });
  const doc = await file(o, db, "../secret\u202e report \"q\".pdf", { mimeType: "application/pdf", bytes: pdf });
  const sent = await o.send("see the files", { attachmentIds: [image, doc] });
  const queued = await o.delivery(sent.id);
  const snapshot = queued.renderSnapshot as { attachments: Array<{ sourceAttachmentId: string }>; unsyncedAttachmentCount: number };
  assert.deepEqual(snapshot.attachments.map((entry) => entry.sourceAttachmentId), [image, doc]);
  assert.equal(snapshot.unsyncedAttachmentCount, 2);
  await o.drain();
  assert.equal((await db.select().from(externalAttachmentTransferJobs)).length, 0, "no transfer job of any provider");
  assert.deepEqual(fake.uploads.map((upload) => upload.route), ["image_upload", "file_upload"]);
  assert.deepEqual(fake.uploads[0]!.bytes, png);
  assert.deepEqual(fake.uploads[1]!.bytes, pdf);
  assert.equal(fake.uploads[1]!.fields.file_type, "pdf");
  assert.equal(fake.uploads[1]!.fields.file_name, "secret report q.pdf", "no directory part, control or quote characters");
  const [body, imageMessage, fileMessage] = fake.messages;
  assert.equal(fake.messages.length, 3);
  assert.match(textOf(body!.content), /see the files$/u, "no notice line: every file is sent");
  assert.deepEqual([imageMessage!.msgType, JSON.parse(imageMessage!.content)], ["image", { image_key: fake.uploads[0]!.key }]);
  assert.deepEqual([fileMessage!.msgType, JSON.parse(fileMessage!.content)], ["file", { file_key: fake.uploads[1]!.key }]);
  assert.deepEqual([imageMessage!.uuid, fileMessage!.uuid], [`${queued.id}:a0`, `${queued.id}:a1`]);
  assert.deepEqual([imageMessage!.chatId, fileMessage!.chatId, imageMessage!.rootId], [CHAT, CHAT, null]);
  const accepted = await o.delivery(sent.id);
  assert.deepEqual([accepted.state, accepted.providerMessageId], ["accepted", body!.messageId], "the delivery is the body's");
  const files = await filesOf(o, queued.id);
  assert.deepEqual(files, [
    { sourceAttachmentId: image, position: 0, msgType: "image", key: fake.uploads[0]!.key, uuid: `${queued.id}:a0`, unsyncedReason: null, messageId: imageMessage!.messageId, sendFailure: null },
    { sourceAttachmentId: doc, position: 1, msgType: "file", key: fake.uploads[1]!.key, uuid: `${queued.id}:a1`, unsyncedReason: null, messageId: fileMessage!.messageId, sendFailure: null },
  ]);
  const stored = JSON.stringify((await o.attempts(queued.id)).map((attempt) => attempt.providerRequest));
  for (const leak of ["photo", "report", "see the files"]) assert.ok(!stored.includes(leak), leak);
});

test("② files: an empty file, one over 30 MB and a source whose bytes are not the frozen ones stay in the notice line; a files-only message (the composer's placeholder, or no content) sends a post with only its author title, then its files", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const empty = await file(o, db, "empty.txt", { mimeType: "text/plain", bytes: Buffer.alloc(0), sizeBytes: 0 });
  const huge = await file(o, db, "huge.zip", { mimeType: "application/zip", sizeBytes: 31 * 1024 * 1024 });
  const changed = await file(o, db, "changed.png", { digest: "wrong" });
  const fine = await file(o, db, "fine.bin", { mimeType: "application/octet-stream" });
  const mixed = await o.send("mixed", { attachmentIds: [empty, huge, changed, fine] });
  await o.drain();
  const mixedId = (await o.delivery(mixed.id)).id;
  assert.match(textOf(fake.messages[0]!.content), /mixed\n\n（另有 3 个附件未同步，请在 Raft 查看：https:\/\/.+）$/u);
  assert.deepEqual((await filesOf(o, mixedId))!.map((entry) => entry.unsyncedReason), ["empty", "too_large", "source_mismatch", null]);
  assert.deepEqual(fake.uploads.map((upload) => upload.fields.file_type), ["stream"], "only the file Feishu can take is uploaded");
  assert.equal(fake.messages[1]!.msgType, "file");
  const filesOnly = await o.send("", { attachmentIds: [await file(o, db, "only.png")] });
  await o.drain();
  const [author, onlyImage] = fake.messages.slice(2);
  assert.deepEqual((JSON.parse(author!.content) as { zh_cn: { content: unknown[] } }).zh_cn.content, [], "the title alone, no notice");
  assert.ok(titleOf(author!.content).length > 0);
  assert.equal(onlyImage!.msgType, "image");
  assert.equal((await o.delivery(filesOnly.id)).state, "accepted");
  // What the web composer stores for files without words ("[1 attachment]", in the sender's language): the same
  // author line alone, never the placeholder (#botiverse-raft-IM-bridge:#81, cross 89aa22ce).
  for (const placeholder of ["[1 attachment]", "[2 个附件]"]) {
    const count = placeholder.startsWith("[1") ? 1 : 2;
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) ids.push(await file(o, db, `placeholder-${index}.png`));
    const before = fake.messages.length;
    const sent = await o.send(placeholder, { attachmentIds: ids });
    await o.drain();
    const queued = await o.delivery(sent.id);
    assert.equal((queued.renderSnapshot as { sanitizedText: string }).sanitizedText, "", "frozen without the placeholder");
    const [line, ...images] = fake.messages.slice(before);
    assert.equal(textOf(line!.content), "", placeholder);
    assert.ok(titleOf(line!.content).length > 0, placeholder);
    assert.ok(!textOf(line!.content).includes("attachment") && !textOf(line!.content).includes("附件"), placeholder);
    assert.deepEqual(images.map((message) => message.msgType), Array(count).fill("image"));
    assert.equal((await o.delivery(sent.id)).state, "accepted");
  }
  // Without files, or with a count the composer would not have written for these files (typed by hand, peng
  // #18182), the same words are what was written, and go as text.
  const before = fake.messages.length;
  await o.send("[1 attachment]");
  await o.drain();
  assert.match(textOf(fake.messages[before]!.content), /&#91;1 attachment&#93;$/u, "kept (escaped) when no file is there");
  const typed = await o.send("[2 attachments]", { attachmentIds: [await file(o, db, "one-of-one.png")] });
  await o.drain();
  assert.equal(((await o.delivery(typed.id)).renderSnapshot as { sanitizedText: string }).sanitizedText, "[2 attachments]");
  assert.match(textOf(fake.messages[before + 1]!.content), /&#91;2 attachments&#93;$/u, "kept beside one file");
  assert.equal(fake.messages[before + 2]!.msgType, "image");
  const spelled = await o.send("[01 attachment]", { attachmentIds: [await file(o, db, "spelled.png")] });
  await o.drain();
  assert.equal(((await o.delivery(spelled.id)).renderSnapshot as { sanitizedText: string }).sanitizedText, "[01 attachment]",
    "a spelling the composer never writes is kept");
  // Only the web composer writes the placeholder, and only for a person: an Agent's `[1 attachment]` (CLI, stdin)
  // is what it wrote and goes as text (peng #18182).
  const agentId = await o.h.addAgent("Filer");
  const byAgent = await o.send("[1 attachment]", { agent: { id: agentId, name: "Filer" }, attachmentIds: [await file(o, db, "agent.png", { agentId })] });
  await o.drain();
  assert.equal(((await o.delivery(byAgent.id)).renderSnapshot as { sanitizedText: string }).sanitizedText, "[1 attachment]",
    "an Agent's words are kept");
});

test("② files: a missing im:resource scope (99991672) sends the body with every file in the notice line, accepted; the owner's card reads the missing scope until an upload succeeds", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const connection = { registrationId: o.h.registrationId, installId: (await db.select().from(externalChannelBindings)
    .where(eq(externalChannelBindings.id, o.h.bindingId)))[0]!.installId };
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
  fake.injectFault("image_upload", { kind: "error_code", code: 99991672 });
  const sent = await o.send("no scope yet", { attachmentIds: [await file(o, db, "a.png"), await file(o, db, "b.pdf", { mimeType: "application/pdf" })] });
  await o.drain();
  assert.equal(fake.uploads.length, 0);
  assert.equal(fake.requests.filter((request) => request.route === "file_upload").length, 0, "after the scope is refused, no other upload is tried");
  assert.equal(fake.messages.length, 1);
  assert.match(textOf(fake.messages[0]!.content), /no scope yet\n\n（另有 2 个附件未同步/u);
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "accepted", "a missing scope is not a send failure");
  assert.deepEqual((await filesOf(o, delivery.id))!.map((entry) => entry.unsyncedReason), ["scope_missing", "scope_missing"]);
  assert.ok(o.logs.some((line) => line.includes("attachment_scope_missing")));
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:resource"]);
  // peng #17986: messages without files after it never clear it: only an attempt that really called the upload is
  // read (its record's `upload`), however many deliveries without one come after.
  for (let i = 0; i < 3; i += 1) await o.send(`text ${i}`);
  for (let tick = 0; tick < 12 && fake.messages.length < 4; tick += 1) await o.runtime.runOnce();
  assert.equal(fake.messages.length, 4);
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:resource"], "still the latest real upload result");
  // Its own read for the owner (the provisioning answer never carries it: an older page parses that strictly).
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  assert.deepEqual(await o.h.runtime.controlPlane.outboundNotes(as), { missingScopes: ["im:resource"], unsentFiles: [] });
  assert.ok(!("missingScopes" in await o.h.runtime.controlPlane.load(as)));
  await o.send("scope added", { attachmentIds: [await file(o, db, "c.png")] });
  await o.drain();
  assert.equal(fake.uploads.length, 1);
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), [], "a later upload that succeeds clears it");
  assert.deepEqual(await o.h.runtime.controlPlane.outboundNotes(as), { missingScopes: [], unsentFiles: [] });
});

test("② files: a thread reply's files go into the root's Feishu thread (reply_in_thread to the root), after the reply's body", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const root = await o.send("root");
  await o.drain();
  const rootId = fake.messages[0]!.messageId;
  await o.send("reply with a file", { threadParentId: root.id, attachmentIds: [await file(o, db, "in-thread.png")] });
  await o.drain();
  const [reply, image] = o.sends().slice(1);
  for (const request of [reply!, image!]) {
    assert.equal(request.path, `/open-apis/im/v1/messages/${rootId}/reply`);
    assert.equal(bodyOf(request).reply_in_thread, true);
  }
  assert.equal((image!.body as { msg_type: string }).msg_type, "image");
});

test("② files: an image Feishu refuses as an image (234011) is uploaded and sent as a file", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  fake.injectFault("image_upload", { kind: "error_code", code: 234011 });
  const sent = await o.send("gif", { attachmentIds: [await file(o, db, "odd.gif", { mimeType: "image/gif" }), await file(o, db, "second.png")] });
  await o.drain();
  assert.deepEqual(fake.uploads.map((upload) => [upload.route, upload.fields.file_type ?? null]),
    [["file_upload", "stream"], ["image_upload", null]], "the GIF went as a file, the next image as an image");
  const files = (await filesOf(o, (await o.delivery(sent.id)).id))!;
  assert.deepEqual(files.map((entry) => entry.msgType), ["file", "image"]);
  assert.ok(files.every((entry) => entry.messageId !== null));
});

test("② files: a file message refused for good is recorded with its reason and the next file still goes; one rate-limited is sent again with the same uuid; the delivery is the body's", async ({ seed, db }) => {
  let calls = 0;
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        // 1: the body; 2: the first file, refused (content rejected); 3: the second file, rate-limited once.
        if (calls === 2) return { transport: "response", httpStatus: 400, body: { code: 230028, msg: "rejected" } };
        if (calls === 3) return { transport: "response", httpStatus: 429, rateLimitReset: "1", body: { code: 99991400 } };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("files", { attachmentIds: [await file(o, db, "one.png"), await file(o, db, "two.png")] });
  await o.drain();
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "accepted");
  assert.equal(calls, 4);
  assert.equal(fake.messages.length, 2, "the body and the second file");
  assert.equal(fake.messages[1]!.uuid, `${delivery.id}:a1`);
  const files = (await filesOf(o, delivery.id))!;
  assert.deepEqual(files.map((entry) => [entry.messageId === null, entry.sendFailure]), [[true, "feishu_230028"], [false, null]]);
});

test("② files: an upload Feishu does not answer waits (30 s, then 60 s) with nothing sent and no upload meanwhile, the key of a file already uploaded kept; 5 minutes after the first failure the file stays in the notice line and the body goes", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  for (let i = 0; i < 20; i += 1) fake.injectFault("file_upload", { kind: "server_error" });
  const sent = await o.send("slow", { attachmentIds: [await file(o, db, "first.png"), await file(o, db, "second.pdf", { mimeType: "application/pdf" })] });
  const uploadTries = () => fake.requests.filter((request) => request.route === "image_upload" || request.route === "file_upload").length;
  await o.drain();
  assert.equal(o.sends().length, 0, "nothing sent while it waits");
  assert.equal(uploadTries(), 2, "the image uploaded, the pdf tried once");
  assert.equal((await o.delivery(sent.id)).state, "queued");
  assert.equal((await o.attempts((await o.delivery(sent.id)).id)).length, 0, "no attempt started");
  await o.drain();
  assert.equal(uploadTries(), 2, "within the wait, no I/O");
  o.h.advance(31_000);
  await o.drain();
  assert.equal(uploadTries(), 3, "only the pdf again: the image's key is kept");
  o.h.advance(31_000);
  await o.drain();
  assert.equal(uploadTries(), 3, "the second wait is 60 s");
  assert.equal(o.sends().length, 0);
  o.h.advance(5 * 60_000);
  await o.drain();
  assert.equal(uploadTries(), 4, "one last try past the budget");
  assert.equal(fake.messages.length, 2, "the body and the image");
  assert.match(textOf(fake.messages[0]!.content), /slow\n\n（另有 1 个附件未同步/u);
  assert.equal(fake.messages[1]!.msgType, "image");
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "accepted");
  assert.deepEqual((await filesOf(o, delivery.id))!.map((entry) => entry.unsyncedReason), [null, "upload_unavailable"]);
  assert.ok(o.logs.some((line) => line.includes("attachment_upload_gave_up")));
  assert.equal(o.logs.filter((line) => line.includes("outbound feishu_attachment_upload_unavailable")).length, 2, "each wait logged once, a look that keeps it logs nothing");
});

test("peng #17986: an upload told to wait an hour (429) does not hold the body: 5 minutes after the first failure the body goes with the file in the notice line, then the pair's next message; another replica keeps the same deadline", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  fake.injectFault("image_upload", { kind: "rate_limited", resetSeconds: 3600 });
  const sent = await o.send("waits for nobody", { attachmentIds: [await file(o, db, "a.png")] });
  const next = await o.send("next one");
  await o.drain();
  assert.equal(fake.uploads.length, 0);
  assert.equal(o.sends().length, 0);
  assert.match((await o.delivery(sent.id)).stateReason ?? "", /^feishu_attachment_wait:\d+:\d+:1:feishu_attachment_upload_rate_limited$/u);
  // This replica goes away; another one works the queue from here.
  await o.runtime.stop();
  const replicaB = createFeishuBridgeOutboundRuntime({
    db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: o.h.runtime.tokens,
    reconciliationKey: "feishu-outbound-test", now: o.h.now, manualTicks: true, storage: memoryStorage,
  });
  runtimes.push(replicaB);
  o.h.advance(4 * 60_000);
  for (let tick = 0; tick < 4; tick += 1) await replicaB.runOnce();
  assert.equal(o.sends().length, 0, "4 minutes in: still waiting");
  assert.equal(fake.requests.filter((request) => request.route === "image_upload").length, 1, "and nothing uploaded during Feishu's wait");
  o.h.advance(60_000 + 1_000);
  for (let tick = 0; tick < 6; tick += 1) await replicaB.runOnce();
  assert.equal(fake.requests.filter((request) => request.route === "image_upload").length, 1, "Feishu's wait still runs: not tried again");
  assert.equal(fake.messages.length, 2, "the body, then the next message");
  assert.match(textOf(fake.messages[0]!.content), /waits for nobody\n\n（另有 1 个附件未同步/u);
  assert.match(textOf(fake.messages[1]!.content), /next one$/u);
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "accepted");
  assert.deepEqual((await filesOf(o, delivery.id))!.map((entry) => entry.unsyncedReason), ["upload_unavailable"]);
  assert.equal((await o.delivery(next.id)).state, "accepted");
});

test("② files: a file removed from its message after it was queued is never uploaded and stays in the notice line", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const keep = await file(o, db, "keep.png");
  const gone = await file(o, db, "gone.png");
  const sent = await o.send("one removed", { attachmentIds: [keep, gone] });
  await db.update(attachments).set({ revokedAt: new Date(), revokedById: o.h.ownerId, revokedByType: "user" }).where(eq(attachments.id, gone));
  await o.drain();
  assert.equal(fake.uploads.length, 1);
  assert.match(textOf(fake.messages[0]!.content), /one removed\n\n（另有 1 个附件未同步/u);
  const delivery = await o.delivery(sent.id);
  assert.deepEqual((await filesOf(o, delivery.id))!.map((entry) => entry.unsyncedReason), [null, "source_removed"]);
});

test("② files: a body whose answer is lost is resent (auto-reconcile) as the same request, then its files with their own uuids; Feishu keeps one of each", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("answer lost", { attachmentIds: [await file(o, db, "a.png"), await file(o, db, "b.png", { sizeBytes: 11 * 1024 * 1024, bytes: Buffer.alloc(11 * 1024 * 1024, 1) })] });
  await o.runtime.runOnce();
  const unknown = await o.delivery(sent.id);
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(fake.messages.length, 1, "only the body: files go after an accepted body");
  await o.drain();
  const accepted = await o.delivery(sent.id);
  assert.deepEqual([accepted.state, accepted.stateReason], ["accepted", "provider_reconciled"]);
  assert.equal(fake.uploads.length, 2, "uploaded once, before the first attempt");
  assert.deepEqual(fake.messages.map((message) => message.msgType), ["post", "image", "file"], "an image over 10 MB is a file");
  assert.deepEqual(fake.messages.slice(1).map((message) => message.uuid), [`${accepted.id}:a0`, `${accepted.id}:a1`]);
  const [first, second] = o.sends();
  assert.deepEqual(bodyOf(second!), bodyOf(first!), "the body resent byte for byte");
  assert.ok((await filesOf(o, accepted.id))!.every((entry) => entry.messageId !== null));
});

test("Tenny #17986: a file removed after its upload is not sent as a message: once the body is out, and again when a lost body is resent", async ({ seed, db }) => {
  const revoke = (id: string) => db.update(attachments).set({ revokedAt: new Date(), revokedById: o.h.ownerId, revokedByType: "user" }).where(eq(attachments.id, id));
  let afterBody: (() => Promise<unknown>) | null = null;
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        const answer = await real.sendMessage(token, request, signal);
        const run = afterBody;
        afterBody = null;
        await run?.();
        return answer;
      },
    }),
  });
  const keep = await file(o, db, "keep.png");
  const gone = await file(o, db, "gone.png");
  const sent = await o.send("fresh", { attachmentIds: [keep, gone] });
  afterBody = () => revoke(gone);
  await o.drain();
  assert.equal(fake.uploads.length, 2, "both uploaded before the body");
  assert.deepEqual(fake.messages.map((message) => message.msgType), ["post", "image"], "the body and the file still there");
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "accepted");
  assert.deepEqual((await filesOf(o, delivery.id))!.map((entry) => [entry.unsyncedReason, entry.messageId === null, entry.sendFailure]),
    [[null, false, null], [null, true, "source_removed"]]);
  assert.ok(o.logs.some((line) => line.includes("attachment_source_removed")));

  await autoReconcile(db, true);
  const keep2 = await file(o, db, "keep2.png");
  const gone2 = await file(o, db, "gone2.png");
  fake.injectFault("send", { kind: "disconnect_after" });
  const lost = await o.send("lost", { attachmentIds: [keep2, gone2] });
  await o.runtime.runOnce();
  assert.equal((await o.delivery(lost.id)).state, "outcome_unknown");
  await revoke(gone2);
  await o.drain();
  const resent = await o.delivery(lost.id);
  assert.deepEqual([resent.state, resent.stateReason], ["accepted", "provider_reconciled"]);
  assert.deepEqual(fake.messages.slice(2).map((message) => message.msgType), ["post", "image"], "the resent body and only the file still there");
  assert.deepEqual((await filesOf(o, resent.id))!.map((entry) => entry.sendFailure), [null, "source_removed"]);
});

test("Tenny #17986: a message whose uploads are slow hands the tick back after about 30 s (its keys kept): another pair's message is sent in the same tick", async ({ seed, db }) => {
  const o = await outbound(seed, db, {
    api: (real, h) => ({
      ...real,
      async uploadImage(token, input) {
        h.advance(20_000);
        return real.uploadImage(token, input);
      },
    }),
  });
  fake.addChat({ chatId: "oc_outbound10", name: "second", external: false, chatType: "private", chatMode: "group", members: [] });
  const channel = await seed.channel({ server: { id: o.h.serverId } as never, members: [{ id: o.h.ownerId } as never] });
  await o.h.runtime.controlPlane.pair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, raftChannelId: channel.id, feishuChatId: "oc_outbound10" });
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.channelId, channel.id));
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const slow = await o.send("slow files", { attachmentIds: [await file(o, db, "1.png"), await file(o, db, "2.png"), await file(o, db, "3.png")] });
  const other = await broadcastAndDeliver(io, orchestrator, { channelId: channel.id, senderType: "user", senderId: o.h.ownerId, senderName: owner!.name, content: "other pair" });
  await o.runtime.runOnce();
  assert.equal(fake.uploads.length, 2, "two uploads (40 s), then the tick goes on");
  assert.notEqual((await o.delivery(slow.id)).state, "accepted");
  assert.equal((await o.delivery(other.id)).state, "accepted", "the other pair did not wait");
  await o.drain();
  assert.equal((await o.delivery(slow.id)).state, "accepted");
  assert.equal(fake.uploads.length, 3, "the first two were not uploaded again");
  assert.deepEqual(fake.messages.filter((message) => message.chatId === CHAT).map((message) => message.msgType), ["post", "image", "image", "image"]);
});

test("peng #17986: a file message told to wait 12 s keeps the delivery open (not accepted, the body not sent again); after the wait only the file goes, then the pair's next message", async ({ seed, db }) => {
  let calls = 0;
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        if (calls === 2) return { transport: "response", httpStatus: 429, rateLimitReset: "12", body: { code: 99991400 } };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("with a file", { attachmentIds: [await file(o, db, "a.png")] });
  const next = await o.send("after it");
  await o.drain();
  assert.equal(fake.messages.length, 1, "only the body so far");
  const waiting = await o.delivery(sent.id);
  assert.notEqual(waiting.state, "accepted");
  assert.notEqual((await o.delivery(next.id)).state, "accepted", "the pair's next message waits behind it");
  const [firstAttempt] = await o.attempts(waiting.id);
  const record = firstAttempt!.providerRequest as { body?: { messageId: string } };
  assert.equal(record.body?.messageId, fake.messages[0]!.messageId, "the body Feishu created is recorded");
  o.h.advance(13_000);
  for (let tick = 0; tick < 6; tick += 1) await o.runtime.runOnce();
  assert.deepEqual(fake.messages.map((message) => message.msgType), ["post", "image", "post"]);
  assert.equal(o.sends().filter((request) => bodyOf(request).uuid === waiting.id).length, 1, "the body was sent once");
  const accepted = await o.delivery(sent.id);
  assert.deepEqual([accepted.state, accepted.providerMessageId], ["accepted", fake.messages[0]!.messageId]);
  assert.equal(fake.messages[1]!.uuid, `${accepted.id}:a0`);
  assert.equal((await o.delivery(next.id)).state, "accepted");
});

test("Tenny #17986: a file message that keeps failing is followed up for at most 30 minutes: then it is given up, the delivery is accepted as its body, the pair's next message goes, and the owner's notes list it", async ({ seed, db }) => {
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        // Every file message: told to wait a minute (longer than a pass waits).
        if ((request.body as { msg_type?: string }).msg_type === "image") {
          return { transport: "response", httpStatus: 429, rateLimitReset: "60", body: { code: 99991400 } };
        }
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("with a stuck file", { attachmentIds: [await file(o, db, "stuck.png"), await file(o, db, "doc.pdf", { mimeType: "application/pdf" })] });
  const next = await o.send("after it");
  await o.drain();
  assert.notEqual((await o.delivery(sent.id)).state, "accepted");
  for (let minute = 0; minute < 31 && (await o.delivery(sent.id)).state !== "accepted"; minute += 1) {
    o.h.advance(61_000);
    for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  }
  const delivery = await o.delivery(sent.id);
  assert.deepEqual([delivery.state, delivery.providerMessageId], ["accepted", fake.messages[0]!.messageId]);
  const files = (await filesOf(o, delivery.id))!;
  assert.ok(files[0]!.sendFailure?.startsWith("gave_up:"), files[0]!.sendFailure ?? "none");
  assert.ok(files[1]!.sendFailure?.startsWith("gave_up:"), "the file behind it never went either");
  assert.ok(o.logs.some((line) => line.includes("attachment_follow_up_gave_up")));
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.equal((await o.delivery(next.id)).state, "accepted", "the pair's next message went");
  assert.equal(fake.messages.filter((message) => message.uuid === delivery.id).length, 1, "the body once");
  const notes = await o.h.runtime.controlPlane.outboundNotes({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(notes.unsentFiles.map((entry) => [entry.deliveryId, entry.raftChannelId, entry.files]), [[delivery.id, o.h.channelId, 2]]);
});

for (const flag of [false, true]) {
  test(`peng #17986: a file message whose answer is lost (it was created) is ${flag ? "resent once with its uuid (auto-reconcile on): Feishu keeps one" : "not sent again with auto-reconcile off: the delivery waits for a person and the next file waits too"}`, async ({ seed, db }) => {
    await autoReconcile(db, flag);
    let calls = 0;
    const o = await outbound(seed, db, {
      api: (real) => ({
        ...real,
        async sendMessage(token, request, signal) {
          calls += 1;
          // The first file message is created, its answer lost.
          if (calls === 2) fake.injectFault("send", { kind: "disconnect_after" });
          return real.sendMessage(token, request, signal);
        },
      }),
    });
    const sent = await o.send("files", { attachmentIds: [await file(o, db, "a.png"), await file(o, db, "b.png")] });
    await o.drain();
    const delivery = await o.delivery(sent.id);
    const aUuid = `${delivery.id}:a0`;
    const fileSends = () => o.sends().filter((request) => bodyOf(request).uuid !== delivery.id);
    if (!flag) {
      assert.equal(fileSends().length, 1, "no second file request");
      assert.deepEqual(fake.messages.map((message) => message.uuid), [delivery.id, aUuid]);
      assert.equal(delivery.state, "outcome_unknown");
      assert.match(delivery.stateReason ?? "", /auto_reconcile_off/u);
      return;
    }
    assert.deepEqual(fileSends().map((request) => bodyOf(request).uuid), [aUuid, aUuid, `${delivery.id}:a1`], "one resend, then the next file");
    assert.deepEqual(fake.messages.map((message) => message.uuid), [delivery.id, aUuid, `${delivery.id}:a1`], "Feishu keeps one of each");
    assert.deepEqual([delivery.state, delivery.stateReason], ["accepted", "provider_reconciled"]);
    const files = (await filesOf(o, delivery.id))!;
    assert.deepEqual(files.map((entry) => entry.messageId), [fake.messages[1]!.messageId, fake.messages[2]!.messageId]);
  });
}

test("peng #17986 rerun 1: a file message told to wait an hour: the head is looked at again when its 30 minutes end; the file is given up without another request (Feishu's wait kept), the delivery is accepted as its body, the next message goes and the owner's notes count it", async ({ seed, db }) => {
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        uuids.push((request.body as { uuid: string }).uuid);
        if ((request.body as { msg_type?: string }).msg_type === "image") {
          return { transport: "response", httpStatus: 429, rateLimitReset: "3600", body: { code: 99991400 } };
        }
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const start = o.h.now().getTime();
  const sent = await o.send("with a file", { attachmentIds: [await file(o, db, "a.png")] });
  const next = await o.send("after it");
  await o.drain();
  const waiting = await o.delivery(sent.id);
  assert.equal(waiting.state, "retry_wait");
  assert.ok(waiting.nextAttemptAt!.getTime() <= start + 30 * 60_000 + 5_000, `looked at again by the deadline, not in an hour: ${waiting.nextAttemptAt!.toISOString()}`);
  const fileRequests = () => uuids.filter((uuid) => uuid === `${waiting.id}:a0`).length;
  assert.equal(fileRequests(), 1);
  o.h.advance(29 * 60_000);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.notEqual((await o.delivery(sent.id)).state, "accepted", "Feishu's wait still runs");
  assert.equal(fileRequests(), 1);
  o.h.advance(60_000 + 1_000);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  const delivery = await o.delivery(sent.id);
  assert.deepEqual([delivery.state, delivery.providerMessageId], ["accepted", fake.messages[0]!.messageId]);
  assert.equal(fileRequests(), 1, "no request inside the hour Feishu asked for");
  assert.ok((await filesOf(o, delivery.id))![0]!.sendFailure?.startsWith("gave_up:"));
  assert.equal((await o.delivery(next.id)).state, "accepted", "the pair's next message went");
  const notes = await o.h.runtime.controlPlane.outboundNotes({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(notes.unsentFiles.map((entry) => [entry.deliveryId, entry.files]), [[delivery.id, 1]]);
});

test("peng #17986 rerun 2: a reconciling resend of a file reaches Feishu and is told to wait 12 s: it is used (unknown_again), no third request, and the delivery waits for a person", async ({ seed, db }) => {
  await autoReconcile(db, true);
  let calls = 0;
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        uuids.push((request.body as { uuid: string }).uuid);
        if (calls === 2) fake.injectFault("send", { kind: "disconnect_after" });
        if (calls === 3) return { transport: "response", httpStatus: 429, rateLimitReset: "12", body: { code: 99991400 } };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("a file", { attachmentIds: [await file(o, db, "a.png")] });
  await o.drain();
  const aUuid = `${(await o.delivery(sent.id)).id}:a0`;
  const aRequests = () => uuids.filter((uuid) => uuid === aUuid).length;
  assert.equal(aRequests(), 2, "the first request and one resend");
  o.h.advance(13_000);
  for (let tick = 0; tick < 4; tick += 1) await o.runtime.runOnce();
  assert.equal(aRequests(), 2, "no third request");
  const delivery = await o.delivery(sent.id);
  assert.equal(delivery.state, "outcome_unknown");
  assert.match(delivery.stateReason ?? "", /resent_without_receipt/u);
  assert.match((await filesOf(o, delivery.id))![0]!.sendFailure ?? "", /^unknown_again:\d+:feishu_/u);
});

test("peng #17986 rerun 3: a file's reconciliation window is counted from that file uuid's first possible send, not the body's", async ({ seed, db }) => {
  await autoReconcile(db, true);
  let calls = 0;
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        uuids.push((request.body as { uuid: string }).uuid);
        // The file message is told to wait 25 minutes; when it goes it is created and its answer lost; the first
        // reconciling resend never leaves (so the next one comes later).
        if (calls === 2) return { transport: "response", httpStatus: 429, rateLimitReset: "1500", body: { code: 99991400 } };
        if (calls === 3) fake.injectFault("send", { kind: "disconnect_after" });
        if (calls === 4) return { transport: "not_sent", reason: "fetch_failed" };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const start = o.h.now().getTime();
  const sent = await o.send("a file", { attachmentIds: [await file(o, db, "a.png")] });
  await o.drain();
  o.h.advance(25 * 60_000 + 1_000);
  await o.runtime.runOnce();
  const id = (await o.delivery(sent.id)).id;
  const aRequests = () => uuids.filter((uuid) => uuid === `${id}:a0`).length;
  assert.equal(aRequests(), 2);
  const marker = (await filesOf(o, id))![0]!.sendFailure ?? "";
  const firstSend = Number(/^unknown:(\d+):/u.exec(marker)?.[1]);
  assert.ok(firstSend >= start + 25 * 60_000, marker);
  await o.runtime.runOnce();
  assert.equal(aRequests(), 3, "a resend that never left");
  assert.equal((await filesOf(o, id))![0]!.sendFailure, marker, "still unknown, from the same first send");
  // 55 minutes after the body, 30 after the file's first send: still the file's window.
  o.h.advance(30 * 60_000);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.equal(aRequests(), 4, "resent with its uuid");
  const delivery = await o.delivery(sent.id);
  assert.deepEqual([delivery.state, delivery.providerMessageId], ["accepted", fake.messages[0]!.messageId]);
  assert.equal(fake.messages.filter((message) => message.uuid === `${id}:a0`).length, 1, "Feishu keeps one");
});

test("peng #17986 rerun 3: the file's own window passes 50 minutes after its first send: no automatic resend", async ({ seed, db }) => {
  await autoReconcile(db, true);
  let calls = 0;
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        uuids.push((request.body as { uuid: string }).uuid);
        if (calls === 2) fake.injectFault("send", { kind: "disconnect_after" });
        if (calls === 3) return { transport: "not_sent", reason: "fetch_failed" };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("a file", { attachmentIds: [await file(o, db, "a.png")] });
  await o.runtime.runOnce();
  await o.runtime.runOnce();
  const id = (await o.delivery(sent.id)).id;
  assert.equal(uuids.filter((uuid) => uuid === `${id}:a0`).length, 2, "the first request and a resend that never left");
  o.h.advance(50 * 60_000 + 1_000);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  const delivery = await o.delivery(sent.id);
  assert.equal(uuids.filter((uuid) => uuid === `${id}:a0`).length, 2);
  assert.notEqual(delivery.state, "accepted");
  assert.equal(delivery.stateReason, "feishu_pending_review:window_passed", "for a person");
});

test("peng #17986 rerun 4: a file follow-up that reuses a key it uploaded earlier does not clear a missing scope another pair's later upload found", async ({ seed, db }) => {
  let calls = 0;
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        uuids.push((request.body as { uuid: string }).uuid);
        if (calls === 2) return { transport: "response", httpStatus: 429, rateLimitReset: "12", body: { code: 99991400 } };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const connection = { registrationId: o.h.registrationId, installId: (await db.select().from(externalChannelBindings)
    .where(eq(externalChannelBindings.id, o.h.bindingId)))[0]!.installId };
  // Pair A: uploaded fine, its file message waits 12 s.
  const a = await o.send("pair A", { attachmentIds: [await file(o, db, "a.png")] });
  await o.drain();
  assert.notEqual((await o.delivery(a.id)).state, "accepted");
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
  // Pair B, later: its upload is refused for the scope.
  const second = await secondPair(o, seed, db, "oc_outbound12");
  fake.injectFault("image_upload", { kind: "error_code", code: 99991672 });
  o.h.advance(1_000);
  const b = await second.send("pair B", [await file(o, db, "b.png", { channelId: second.channelId })]);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.equal((await o.delivery(b.id)).state, "accepted");
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:resource"]);
  // Pair A's follow-up sends its file with the key from before: not an upload.
  o.h.advance(13_000);
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.equal((await o.delivery(a.id)).state, "accepted");
  assert.equal(fake.uploads.length, 1, "pair A's key was not uploaded again");
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:resource"], "still the latest real upload's result");
});

test("peng #17986 rerun 5: a file message Feishu keeps answering 230049 (passing): on the shared worker's last automatic attempt the file is given up, the delivery is accepted as its body and the pair's next message goes (no retry_wait nobody claims)", async ({ seed, db }) => {
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        uuids.push((request.body as { uuid: string }).uuid);
        if ((request.body as { msg_type?: string }).msg_type === "image") return { transport: "response", httpStatus: 400, body: { code: 230049 } };
        return real.sendMessage(token, request, signal);
      },
    }),
  });
  const sent = await o.send("with a file", { attachmentIds: [await file(o, db, "a.png")] });
  const next = await o.send("after it");
  await o.drain();
  for (let round = 0; round < 6 && (await o.delivery(sent.id)).state !== "accepted"; round += 1) {
    o.h.advance(5 * 60_000);
    for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  }
  const delivery = await o.delivery(sent.id);
  assert.deepEqual([delivery.state, delivery.providerMessageId], ["accepted", fake.messages[0]!.messageId]);
  assert.equal((await o.attempts(delivery.id)).length, 3, "settled on the third attempt, the last the worker makes by itself");
  assert.match((await filesOf(o, delivery.id))![0]!.sendFailure ?? "", /^gave_up:feishu_230049/u);
  assert.equal(uuids.filter((uuid) => uuid === delivery.id).length, 1, "the body once");
  for (let tick = 0; tick < 3; tick += 1) await o.runtime.runOnce();
  assert.equal((await o.delivery(next.id)).state, "accepted", "the pair's next message went");
  const notes = await o.h.runtime.controlPlane.outboundNotes({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(notes.unsentFiles.map((entry) => [entry.deliveryId, entry.files]), [[delivery.id, 1]]);
});

test("peng #17986 rerun 6: a reconciling resend that got the file's receipt but lost its lease before saving it is used up: another replica sends no third request and leaves the file for a person", async ({ seed, db }) => {
  await autoReconcile(db, true);
  let calls = 0;
  const uuids: string[] = [];
  const o = await outbound(seed, db, {
    api: (real, h) => ({
      ...real,
      async sendMessage(token, request, signal) {
        calls += 1;
        uuids.push((request.body as { uuid: string }).uuid);
        if (calls === 2) fake.injectFault("send", { kind: "disconnect_after" });
        const answer = await real.sendMessage(token, request, signal);
        // The reconciling resend: Feishu answers with the original, then this replica stalls past its lease.
        if (calls === 3) h.advance(30 * 60_000);
        return answer;
      },
    }),
  });
  const sent = await o.send("a file", { attachmentIds: [await file(o, db, "a.png")] });
  await o.runtime.runOnce();
  await o.runtime.runOnce();
  const id = (await o.delivery(sent.id)).id;
  assert.equal(uuids.filter((uuid) => uuid === `${id}:a0`).length, 2, "the first request and the one reconciling resend");
  await o.runtime.stop();
  const replicaB = createFeishuBridgeOutboundRuntime({
    db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: o.h.runtime.tokens,
    reconciliationKey: "feishu-outbound-test", now: o.h.now, manualTicks: true, storage: memoryStorage,
  });
  runtimes.push(replicaB);
  o.h.advance(60_000);
  for (let tick = 0; tick < 4; tick += 1) await replicaB.runOnce();
  const delivery = await o.delivery(sent.id);
  assert.equal(fake.requests.filter((request) => (request.route === "send" || request.route === "reply") && bodyOf(request).uuid === `${id}:a0`).length, 2, "no third request");
  assert.notEqual(delivery.state, "accepted");
  assert.match(delivery.stateReason ?? "", /feishu_pending_review:resent_without_receipt/u);
  assert.match((await filesOf(o, id))![0]!.sendFailure ?? "", /^unknown_again:\d+:/u);
});

/** Let the pair's queue move past `delivery` (as a person's skip would; F5b has the admin action). */
async function clearHead(db: Parameters<typeof outbound>[1], delivery: typeof externalOutboundDeliveries.$inferSelect) {
  await db.update(externalOutboundDeliveries).set({ state: "skipped", stateReason: null, nextAttemptAt: null })
    .where(eq(externalOutboundDeliveries.id, delivery.id));
  await db.update(externalDeliveryPartitions).set({ cursorPosition: delivery.partitionPosition })
    .where(and(eq(externalDeliveryPartitions.bindingId, delivery.bindingId), eq(externalDeliveryPartitions.bindingEpoch, delivery.bindingEpoch)));
}

/** One send answered by `fault`; the delivery after the tick. */
async function answered(o: Outbound, fault: Parameters<FakeFeishuServer["injectFault"]>[1]) {
  fake.injectFault("send", fault);
  const sent = await o.send(`fault ${randomUUID()}`);
  await o.runtime.runOnce();
  return o.delivery(sent.id);
}

test("5.5: rate limits wait for x-ogw-ratelimit-reset (5 s without it), 230049 is transient, and none of them pauses the pair", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const before = o.h.now().getTime();
  const limited = await answered(o, { kind: "rate_limited", resetSeconds: 7 });
  assert.equal(limited.state, "retry_wait");
  assert.ok(Math.abs(limited.nextAttemptAt!.getTime() - before - 7_000) < 3_000);
  await clearHead(db, limited);
  const chatLimited = await answered(o, { kind: "error_code", code: 230020, httpStatus: 400 });
  assert.equal(chatLimited.state, "retry_wait");
  const [attempt] = await o.attempts(chatLimited.id);
  assert.deepEqual([attempt!.outcome, attempt!.retryAfterMs], ["rate_limited", 5_000]);
  await clearHead(db, chatLimited);
  const sending = await answered(o, { kind: "error_code", code: 230049, httpStatus: 400 });
  assert.equal(sending.state, "retry_wait");
  assert.equal((await o.attempts(sending.id))[0]!.outcomeReason, "feishu_230049");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
  assert.equal(binding!.state, "active");
});

test("5.5: refusals that end the delivery (permissions, muted group, content, length) are dead with Feishu's code; the pair stays active", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  for (const code of [230006, 230027, 230018, 230035, 230022, 230028, 230025]) {
    // Each refusal is the head of the pair: a person skips it before the next (the queue keeps order).
    const dead = await answered(o, { kind: "error_code", code, httpStatus: 400 });
    assert.equal(dead.state, "dead", String(code));
    assert.equal((await o.attempts(dead.id))[0]!.outcomeReason, `feishu_${code}`);
    await clearHead(db, dead);
  }
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
  assert.equal(binding!.state, "active");
});

for (const [code, reason] of [[230002, "provider_bot_removed"], [232009, "provider_channel_deleted"]] as const) {
  test(`5.5: ${code} pauses the pair of this generation (${reason}) with its notice, and the pair's next send is stopped at once`, async ({ seed, db }) => {
    const o = await outbound(seed, db);
    const dead = await answered(o, { kind: "error_code", code, httpStatus: 400 });
    assert.equal(dead.state, "dead");
    const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
    assert.deepEqual([binding!.state, binding!.stateReason], ["paused", reason]);
    assert.equal(o.notices.length, 1);
    const before = o.sends().length;
    const next = await o.send("after the pause");
    await o.drain();
    assert.equal(o.sends().length, before, "nothing more is sent to Feishu");
    const queued = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.sourceMessageId, next.id));
    assert.equal(queued.length, 0, "a paused pair admits nothing");
  });
}

test("a pair paused while a message waits in its queue: the queued message is not sent (blocked by the current runtime), zero Feishu requests", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const queued = await o.send("queued before the pause");
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, o.h.bindingId));
  await o.drain();
  assert.equal(o.sends().length, 0);
  const delivery = await o.delivery(queued.id);
  assert.equal(delivery.state, "queued");
  assert.match(delivery.stateReason ?? "", /feishu_pair_inactive/u);
});

test("a token Feishu refuses is dropped and the send made once more with a fresh one", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await o.send("warm the token cache");
  await o.drain();
  const tokenRequests = () => fake.requests.filter((request) => request.route === "token").length;
  const before = tokenRequests();
  const accepted = await answered(o, { kind: "token_invalid" });
  assert.equal(accepted.state, "accepted");
  const [first, second] = o.sends().slice(-2);
  assert.equal((first!.body as { uuid: string }).uuid, (second!.body as { uuid: string }).uuid, "the same request, the same uuid");
  assert.equal(tokenRequests(), before + 1, "the cached token was dropped and a token fetched again");
});

test("5.5: a request that never left (connection refused) is transient; one answered 5xx or cut after sending is outcome unknown, kept for review: never sent again, never moved", async ({ seed, db }) => {
  const closed = await createFakeFeishuServer();
  const deadOrigin = closed.baseUrl;
  await closed.close();
  const o = await outbound(seed, db);
  // Not sent: a separate runtime whose Feishu origin refuses connections.
  const refused = createFeishuBridgeOutboundRuntime({
    db, api: createFeishuOpenApi({ region: "feishu", originOverride: deadOrigin }), tokens: o.h.runtime.tokens,
    reconciliationKey: "refused", now: o.h.now, manualTicks: true,
  });
  const notSent = await o.send("not sent");
  await refused.runOnce();
  const transient = await o.delivery(notSent.id);
  assert.equal(transient.state, "retry_wait");
  assert.match((await o.attempts(transient.id))[0]!.outcomeReason!, /^feishu_not_sent:/u);
  await db.update(externalOutboundDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(externalOutboundDeliveries.id, transient.id));
  await o.runtime.runOnce();
  assert.equal((await o.delivery(notSent.id)).state, "accepted");

  for (const fault of [{ kind: "server_error" } as const, { kind: "disconnect_after" } as const]) {
    const unknown = await answered(o, fault);
    assert.equal(unknown.state, "outcome_unknown", fault.kind);
    const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.deliveryId, unknown.id));
    assert.equal(link!.outcomeState, "unknown");
    const requests = o.sends().length;
    await o.drain();
    assert.equal(o.sends().length, requests, "an unknown outcome is not sent again by itself");
    assert.equal((await o.delivery(unknown.sourceMessageId)).state, "outcome_unknown");
    // The pair's queue waits behind it (order is kept): a person decides (F5b's admin actions).
    await clearHead(db, unknown);
  }
});

test("an unknown-outcome thread reply is never re-sent to the group top level", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const root = await o.send("root");
  await o.drain();
  fake.injectFault("reply", { kind: "disconnect_after" });
  const reply = await o.send("reply", { threadParentId: root.id });
  await o.drain();
  assert.equal((await o.delivery(reply.id)).state, "outcome_unknown");
  const topLevel = o.sends().filter((request) => request.route === "send");
  assert.equal(topLevel.length, 1, "only the root went to the group");
  assert.equal(o.sends().filter((request) => request.route === "reply").length, 1);
});

test("5.4 fallbacks: 230071 replies without a thread, 230011 / 230019 send to the group with the notice; each with a new uuid, recorded before it is sent", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const root = await o.send("root");
  await o.drain();
  const rootId = fake.messages[0]!.messageId;
  for (const [code, shape, suffix] of [[230071, "reply", ":r1"], [230011, "create", ":t1"], [230019, "create", ":t1"]] as const) {
    fake.injectFault("reply", { kind: "error_code", code, httpStatus: 400 });
    const reply = await o.send(`reply ${code}`, { threadParentId: root.id });
    await o.drain();
    const delivery = await o.delivery(reply.id);
    assert.equal(delivery.state, "accepted", String(code));
    const [attempt] = await o.attempts(delivery.id);
    const record = attempt!.providerRequest as { shapes: Array<{ shape: string; uuid: string; target: string; fallback: string | null }> };
    assert.equal(record.shapes.length, 2, "the first shape and the fallback, both recorded");
    assert.deepEqual([record.shapes[0]!.shape, record.shapes[0]!.uuid], ["reply_in_thread", delivery.id]);
    assert.deepEqual([record.shapes[1]!.shape, record.shapes[1]!.uuid], [shape, `${delivery.id}${suffix}`]);
    const last = o.sends().at(-1)!;
    assert.equal((last.body as { uuid: string }).uuid, `${delivery.id}${suffix}`);
    if (shape === "reply") {
      assert.equal(last.path, `/open-apis/im/v1/messages/${rootId}/reply`);
      assert.equal((last.body as { reply_in_thread: boolean }).reply_in_thread, false);
    } else {
      assert.equal(last.route, "send");
      assert.equal(textOf((last.body as { content: string }).content), `${FEISHU_THREAD_GONE_NOTICE}\n\nreply ${code}`);
    }
  }
});

test("disconnect: nothing more is sent", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const queued = await o.send("queued before the disconnect");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
  await o.h.runtime.controlPlane.disconnect({
    serverId: o.h.serverId, requestingUserId: o.h.ownerId, expectedRegistrationId: o.h.registrationId,
    expectedConnectionEpoch: binding!.connectionEpoch,
  });
  await o.drain();
  assert.equal(o.sends().length, 0);
  const rows = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.sourceMessageId, queued.id));
  assert.notEqual(rows[0]?.state, "accepted");
});

test("peng #73: a Feishu reply to a Raft-originated root arrives before the root's send is accepted; the acceptance settles its wait and the reply lands in the root's Raft thread, once", async ({ seed, db }) => {
  let replied = false;
  const o = await outbound(seed, db, {
    // While Feishu's answer to the root's send is on its way back, a Feishu member replies to that root.
    api: (real, h) => ({
      ...real,
      async sendMessage(token, request, signal) {
        const attempt = await real.sendMessage(token, request, signal);
        const rootId = attempt.transport === "response" ? ((attempt.body as { data?: { message_id?: string } }).data?.message_id ?? null) : null;
        if (rootId && !replied) {
          replied = true;
          await h.deliver(h.sender.messageReceived({
            messageId: `om_${randomUUID().replace(/-/gu, "")}`, chatId: CHAT, senderOpenId: "ou_replier01", content: { text: "feishu reply" }, rootId,
          }));
          await h.drain();
        }
        return attempt;
      },
    }),
  });
  const root = await o.send("a Raft root");
  await o.runtime.runOnce();
  assert.ok(replied);
  const [wait] = await db.select().from(feishuThreadRootWaits);
  assert.equal(wait!.state, "root_linked", "settled in the acceptance's transaction");
  await o.h.drain();
  const posted = await db.select().from(messages).where(eq(messages.content, "feishu reply"));
  assert.equal(posted.length, 1);
  const [rootRow] = await db.select().from(messages).where(eq(messages.id, root.id));
  assert.equal(posted[0]!.channelId, rootRow!.threadId, "in the root's Raft thread");
  await o.h.drain();
  assert.equal((await db.select().from(messages).where(eq(messages.content, "feishu reply"))).length, 1, "once");
});

test("log lines carry reason codes and row ids only: no message text, Feishu id, token or secret", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await o.send("secret words in the body");
  await answered(o, { kind: "error_code", code: 230006, httpStatus: 400 });
  await o.drain();
  const joined = o.logs.join("\n");
  assert.ok(o.logs.length > 0);
  for (const leak of ["secret words", CHAT, fake.app.tenantKey, ...fake.messages.map((message) => message.messageId),
    ...fake.issuedTokens().map((token) => token.token), o.h.credentials.appSecret]) {
    assert.ok(!joined.includes(leak), leak);
  }
});

const ZHANG = { openId: "ou_zhangsan0001", name: "张三" };
const LI = { openId: "ou_lisi00000001", name: "Li Si" };

/** The group's members listed and synced (F4b): their actors and this pair's rows. */
async function members(o: Outbound, db: Parameters<typeof outbound>[1], list: Array<{ openId: string; name: string }>) {
  fake.chats.get(CHAT)!.members = list.map((member) => ({ ...member, tenantKey: fake.app.tenantKey }));
  assert.equal(await o.h.inbound().memberSync!.syncPair(o.h.bindingId), "synced");
  const actors = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, o.h.registrationId));
  return new Map(actors.map((actor) => [actor.externalActorId, actor.id]));
}

const atTags = (content: string) => [...textOf(content).matchAll(/<at user_id="([^"]+)"><\/at>/gu)].map((match) => match[1]);

test("peng #73: a message picking two members whose rows have different revisions (one with a Chinese name), with no audience snapshot, records two facts and sends two real @ at their places", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const ids = await members(o, db, [ZHANG, LI]);
  // Li's row has moved on (its own revisions), Zhang's has not.
  await db.update(externalAddressabilityProjections).set({ memberRevision: 3, contextRevision: 3 })
    .where(eq(externalAddressabilityProjections.projectionId, ids.get(LI.openId)!));
  // The composer writes an external member as `@` + its display name without spaces (MessageInput).
  const sent = await o.send("🙂 @张三 and @LiSi, see this", {
    mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }, { id: ids.get(LI.openId)!, name: "LiSi" }],
  });
  const facts = await db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, sent.id));
  assert.deepEqual(facts.map((fact) => [fact.externalActorId, fact.memberRevision]).sort(), [[LI.openId, 3], [ZHANG.openId, 1]]);
  const snapshot = (await o.delivery(sent.id)).renderSnapshot as { feishuMentions: Array<{ start: number; end: number; handle: string }> };
  assert.deepEqual(snapshot.feishuMentions.map((span) => [span.handle, span.start]), [["@张三", 3], ["@LiSi", 11]]);
  await o.drain();
  assert.deepEqual(atTags(fake.messages[0]!.content), [ZHANG.openId, LI.openId]);
  assert.match(textOf(fake.messages[0]!.content), /🙂 <at user_id="ou_zhangsan0001"><\/at> and <at user_id="ou_lisi00000001"><\/at>, see this$/u);
  const [attempt] = await o.attempts((await o.delivery(sent.id)).id);
  assert.deepEqual((attempt!.providerRequest as { shapes: Array<{ mentionedOpenIds: string[] }> }).shapes[0]!.mentionedOpenIds, [LI.openId, ZHANG.openId].sort());
});

test("peng #73: an expired or departed member, another install's member of the same name, or a bare name: the message is sent and those places are plain text", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const ids = await members(o, db, [ZHANG, LI]);
  // Zhang's row expired; Li left (a newer removed row: never the older active one).
  await db.update(externalAddressabilityProjections).set({ observedAt: new Date(o.h.now().getTime() - 3_600_000), expiresAt: new Date(o.h.now().getTime() - 1_000) })
    .where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
  fake.chats.get(CHAT)!.members = [];
  o.h.advance(31 * 60_000);
  assert.equal(await o.h.inbound().memberSync!.syncPair(o.h.bindingId), "synced");
  // Another registration's member named 张三.
  const local = await createFakeFeishuServer({ app: { appId: "cli_otherinstall1" } });
  local.addChat({ chatId: "oc_otherchat01", name: "Other", external: false, chatType: "private", chatMode: "group", members: [{ ...ZHANG, tenantKey: local.app.tenantKey }] });
  try {
    const other = await createFeishuInboundHarness(seed, db, local, { chatId: "oc_otherchat01" });
    assert.equal(await other.inbound().memberSync!.syncPair(other.bindingId), "synced");
    const [foreign] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, other.registrationId));
    const sent = await o.send("@张三 @LiSi @张三", {
      mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }, { id: ids.get(LI.openId)!, name: "LiSi" }, { id: foreign!.id, name: "张三" }],
    });
    assert.equal((await db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, sent.id))).length, 0);
    const bare = await o.send("@张三 without a pick");
    // With feishu_bridge_v0 off for the server, no fact is written for a picked member who qualifies (Tenny #73).
    const { featureFlags } = await import("../db/schema");
    await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
    await db.update(externalAddressabilityProjections).set({ state: "active", observedAt: new Date(o.h.now().getTime() - 1_000), expiresAt: new Date(o.h.now().getTime() + 600_000) })
      .where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
    const switchedOff = await o.send("@张三 while off", { mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }] });
    assert.equal((await db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, switchedOff.id))).length, 0);
    await db.update(featureFlags).set({ defaultEnabled: true }).where(eq(featureFlags.key, "feishu_bridge_v0"));
    await o.drain();
    assert.equal(fake.messages.length, 2);
    for (const message of fake.messages) assert.deepEqual(atTags(message.content), []);
    assert.match(textOf(fake.messages[0]!.content), /@张三 @LiSi @张三$/u);
    assert.equal((await o.delivery(bare.id)).state, "accepted");
  } finally {
    await local.close();
  }
});

test("peng #73: a picked member who leaves after the send is prepared is plain text in what is sent (the record lists only who was @); the next message goes out normally", async ({ seed, db }) => {
  let ids = new Map<string, string>();
  let removeLi = true;
  const o = await outbound(seed, db, {
    afterPrepare: async () => {
      if (!removeLi) return;
      removeLi = false;
      await db.update(externalAddressabilityProjections).set({ state: "removed" })
        .where(eq(externalAddressabilityProjections.projectionId, ids.get(LI.openId)!));
    },
  });
  ids = await members(o, db, [ZHANG, LI]);
  const first = await o.send("@张三 @LiSi first", {
    mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }, { id: ids.get(LI.openId)!, name: "LiSi" }],
  });
  const second = await o.send("second");
  await o.drain();
  assert.deepEqual(atTags(fake.messages[0]!.content), [ZHANG.openId]);
  assert.match(textOf(fake.messages[0]!.content), /<\/at> @LiSi first$/u);
  const [attempt] = await o.attempts((await o.delivery(first.id)).id);
  assert.deepEqual((attempt!.providerRequest as { shapes: Array<{ mentionedOpenIds: string[] }> }).shapes[0]!.mentionedOpenIds, [ZHANG.openId]);
  assert.equal((await o.delivery(second.id)).state, "accepted");
});

test("peng #73: a sender no longer in the server: zero Feishu requests", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const sent = await o.send("from someone who then left");
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, o.h.serverId), eq(serverMembers.userId, o.h.ownerId)));
  await o.drain();
  assert.equal(o.sends().length, 0);
  assert.notEqual((await o.delivery(sent.id)).state, "accepted");
});

test("with Slack's runtime installed too, a Feishu pair's message consults only Feishu's; the same channel bound to two IMs bridges nowhere", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const slackCalls: string[] = [];
  installOrdinaryMessageOutboundRuntime({
    provider: "slack",
    authorizationResolver: async (request) => { slackCalls.push(request.sourceText); return null; },
    reconciliationMarkerMinter: ({ deliveryId }) => mintSlackBridgeReconciliationMarker("slack-side", deliveryId),
  });
  const feishuOnly = await o.send("to Feishu only");
  await o.drain();
  assert.deepEqual(slackCalls, []);
  assert.equal((await o.delivery(feishuOnly.id)).state, "accepted");
  await seedExternalOutboundRoutingBinding(db, { serverId: o.h.serverId, channelId: o.h.channelId, ownerId: o.h.ownerId, provider: "slack" });
  const nowhere = await o.send("two IMs on one channel");
  assert.equal((await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.sourceMessageId, nowhere.id))).length, 0);
  assert.deepEqual(slackCalls, []);
});

test("peng #73 windows: an exception after the request may have left, a fallback whose own outcome is unknown, and an acceptance whose write fails: each ends outcome unknown on the last recorded shape, never sent again", async ({ seed, db }) => {
  // The send throws after the request may have reached Feishu (the process died mid-request, as the worker sees it).
  let throwOnce = true;
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        const attempt = await real.sendMessage(token, request, signal);
        if (throwOnce) { throwOnce = false; throw new Error("process died"); }
        return attempt;
      },
    }),
  });
  const thrown = await o.send("thrown");
  await o.drain();
  const unknown = await o.delivery(thrown.id);
  assert.deepEqual([unknown.state, (await o.attempts(unknown.id))[0]!.outcomeReason], ["outcome_unknown", "provider_io_exception"]);
  assert.equal(fake.messages.length, 1);
  await clearHead(db, unknown);

  // A thread reply: 230071, then its fallback (reply without a thread, :r1) is cut after sending.
  const root = await o.send("root");
  await o.drain();
  fake.injectFault("reply", { kind: "error_code", code: 230071, httpStatus: 400 });
  fake.injectFault("reply", { kind: "disconnect_after" });
  const reply = await o.send("reply", { threadParentId: root.id });
  await o.drain();
  const fallbackUnknown = await o.delivery(reply.id);
  assert.equal(fallbackUnknown.state, "outcome_unknown");
  const record = (await o.attempts(fallbackUnknown.id))[0]!.providerRequest as { shapes: Array<{ shape: string; uuid: string }> };
  assert.deepEqual(record.shapes.map((shape) => [shape.shape, shape.uuid]), [
    ["reply_in_thread", fallbackUnknown.id], ["reply", `${fallbackUnknown.id}:r1`],
  ], "the last shape that may have been sent is the fallback's");
  const requests = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, requests);
  await clearHead(db, fallbackUnknown);

  // Feishu accepted, but the acceptance's transaction fails: nothing of it commits; the lease runs out and the
  // attempt is unknown, never sent again.
  __setExternalDeliveryAcceptedTransactionHookForTests(() => { throw new Error("write-back failed"); });
  const lost = await o.send("accepted but not written");
  await o.runtime.runOnce().catch(() => undefined);
  __setExternalDeliveryAcceptedTransactionHookForTests(null);
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, lost.id));
  assert.equal(link, undefined, "the link rolled back with the acceptance");
  const sentBefore = o.sends().length;
  o.h.advance(2 * 60_000);
  await o.drain();
  assert.equal(o.sends().length, sentBefore, "not sent again");
  assert.equal((await o.delivery(lost.id)).state, "outcome_unknown");
});

test("Release-QA (Bohan #44): a render snapshot masked to {release_qa: true} reads as no snapshot for either contract, and a masked Feishu delivery is not sent: zero requests, the worker blocks", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const sent = await o.send("plaintext that a QA copy must not hold");
  const delivery = await o.delivery(sent.id);
  const masked = { release_qa: true };
  await db.update(externalOutboundDeliveries).set({ renderSnapshot: masked }).where(eq(externalOutboundDeliveries.id, delivery.id));
  for (const contract of ["feishu-bridge-delivery.v1", "slack-bridge-delivery.v1"]) {
    const row = { ...delivery, deliveryContractVersion: contract, renderSnapshot: masked };
    assert.equal(parseExternalOutboundFrozenSnapshot(row), null, contract);
  }
  assert.equal(parseSlackBridgeFrozenSnapshot({ ...delivery, renderSnapshot: masked }), null);
  await o.drain();
  assert.equal(o.sends().length, 0);
  assert.equal((await o.delivery(sent.id)).state, "queued");
});

// ── peng #73 (review of 82c2d654) ──

const pause = (db: Parameters<typeof outbound>[1], bindingId: string) => db.update(externalChannelBindings)
  .set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, bindingId));

test("peng #73: a pause committed after a send is prepared stops it before its attempt; a pause after a refused first request stops the fresh-token resend and the fallback", async ({ seed, db }) => {
  let pauseAfterPrepare = true;
  const prepared = await outbound(seed, db, {
    afterPrepare: async () => {
      if (!pauseAfterPrepare) return;
      pauseAfterPrepare = false;
      await pause(db, prepared.h.bindingId);
    },
  });
  const held = await prepared.send("prepared, then paused");
  await prepared.drain();
  assert.equal(prepared.sends().length, 0, "no request");
  assert.notEqual((await prepared.delivery(held.id)).state, "accepted");
});

for (const [route, fault] of [["send", { kind: "token_invalid" }], ["reply", { kind: "error_code", code: 230071, httpStatus: 400 }]] as const) {
  test(`peng #73: a pause after the first request was refused (${route} ${fault.kind}) stops the second request of that attempt`, async ({ seed, db }) => {
    let armed = false;
    let requests = 0;
    const o = await outbound(seed, db, {
      api: (real, h) => ({
        ...real,
        async sendMessage(token, request, signal) {
          const attempt = await real.sendMessage(token, request, signal);
          requests += 1;
          if (armed) { armed = false; await pause(db, h.bindingId); }
          return attempt;
        },
      }),
    });
    let threadParentId: string | undefined;
    if (route === "reply") {
      const root = await o.send("root");
      await o.drain();
      threadParentId = root.id;
    }
    const before = requests;
    fake.injectFault(route, fault);
    armed = true;
    const sent = await o.send("refused, then paused", threadParentId ? { threadParentId } : {});
    await o.drain();
    assert.equal(requests - before, 1, "only the refused request went out");
    assert.notEqual((await o.delivery(sent.id)).state, "accepted");
  });
}

test("peng #73: a pair removed and made again for the same channel and group never sends the old pair's queue; the new pair's messages go out", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const old = await o.send("queued on the old pair");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
  await o.h.runtime.controlPlane.unpair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, bindingId: o.h.bindingId, expectedBindingEpoch: binding!.bindingEpoch });
  await o.h.runtime.controlPlane.pair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, raftChannelId: o.h.channelId, feishuChatId: CHAT });
  const [fresh] = await db.select().from(externalChannelBindings).where(and(eq(externalChannelBindings.channelId, o.h.channelId), eq(externalChannelBindings.providerConversationId, CHAT), eq(externalChannelBindings.state, "paused")));
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: fresh!.bindingEpoch + 1 }).where(eq(externalChannelBindings.id, fresh!.id));
  const current = await o.send("on the new pair");
  await o.drain();
  assert.equal(fake.messages.length, 1);
  assert.match(textOf(fake.messages[0]!.content), /on the new pair$/u);
  assert.notEqual((await o.delivery(old.id)).state, "accepted");
  assert.equal((await o.delivery(current.id)).state, "accepted");
});

test("peng #73: render takes each member's latest own row (a newer removed row beside an older active one is not a mention) and checks the person is active and not deactivated", async ({ seed, db }) => {
  let deactivateLi = false;
  let ids = new Map<string, string>();
  const o = await outbound(seed, db, {
    afterPrepare: async () => {
      if (!deactivateLi) return;
      deactivateLi = false;
      await db.update(externalActorProjections).set({ deactivated: true }).where(eq(externalActorProjections.id, ids.get(LI.openId)!));
    },
  });
  ids = await members(o, db, [ZHANG, LI]);
  // Zhang: a newer `removed` row (higher revision) next to the older active one.
  const [zhangRow] = await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
  await db.insert(externalAddressabilityProjections).values({ ...zhangRow!, id: randomUUID(), state: "removed", memberRevision: 2, contextRevision: 2 });
  deactivateLi = true;
  const sent = await o.send("@张三 @LiSi", { mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }, { id: ids.get(LI.openId)!, name: "LiSi" }] });
  const facts = await db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, sent.id));
  assert.deepEqual(facts.map((fact) => fact.externalActorId), [LI.openId], "no fact for Zhang (latest row removed)");
  await o.drain();
  assert.deepEqual(atTags(fake.messages[0]!.content), [], "Li was deactivated after preparing: plain text");
});

test("peng #73: 230071, then 230011 for the reply without a thread: the group top level with the notice (:t1), all three shapes recorded in one attempt", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const root = await o.send("root");
  await o.drain();
  fake.injectFault("reply", { kind: "error_code", code: 230071, httpStatus: 400 });
  fake.injectFault("reply", { kind: "error_code", code: 230011, httpStatus: 400 });
  const reply = await o.send("chained", { threadParentId: root.id });
  await o.drain();
  const delivery = await o.delivery(reply.id);
  assert.equal(delivery.state, "accepted");
  const attempts = await o.attempts(delivery.id);
  assert.equal(attempts.length, 1);
  const record = attempts[0]!.providerRequest as { shapes: Array<{ shape: string; uuid: string }> };
  assert.deepEqual(record.shapes.map((shape) => [shape.shape, shape.uuid]), [
    ["reply_in_thread", delivery.id], ["reply", `${delivery.id}:r1`], ["create", `${delivery.id}:t1`],
  ]);
  assert.match(textOf(fake.messages.at(-1)!.content), new RegExp(`${FEISHU_THREAD_GONE_NOTICE}\\n\\nchained$`, "u"));
});

async function pauseAndResume(db: Parameters<typeof outbound>[1], bindingId: string) {
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, bindingId));
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused", bindingEpoch: binding!.bindingEpoch + 1 })
    .where(eq(externalChannelBindings.id, bindingId));
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: binding!.bindingEpoch + 2 })
    .where(eq(externalChannelBindings.id, bindingId));
}

for (const [label, fault] of [["waiting to retry", { kind: "rate_limited", resetSeconds: 3600 }], ["outcome unknown", { kind: "disconnect_after" }]] as const) {
  test(`peng #73: a pair paused and resumed sends its earlier queue first; while the earlier head is ${label}, the resumed generation's message waits`, async ({ seed, db }) => {
    const o = await outbound(seed, db);
    fake.injectFault("send", fault);
    const earlier = await o.send("earlier");
    await o.runtime.runOnce();
    const head = await o.delivery(earlier.id);
    assert.notEqual(head.state, "accepted");
    await pauseAndResume(db, o.h.bindingId);
    const later = await o.send("later, in the resumed generation");
    await o.drain();
    assert.equal(o.sends().length, 1, "only the earlier head's own request");
    assert.equal((await o.delivery(later.id)).state, "queued");
    if (fault.kind === "rate_limited") {
      // Due now: the earlier one goes first, then the later one.
      await db.update(externalOutboundDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(externalOutboundDeliveries.id, head.id));
      await o.drain();
      assert.deepEqual(fake.messages.map((message) => textOf(message.content).split("\n").at(-1)), ["earlier", "later, in the resumed generation"]);
    }
  });
}

test("peng #73: pairs waiting on their own backoff never starve a ready pair (the tick looks only at heads it may claim, least recently touched first)", async ({ seed, db }) => {
  const o = await outbound(seed, db, { headsPerTick: 2 });
  const channels: string[] = [o.h.channelId];
  for (const chatId of ["oc_outbound02", "oc_outbound03"]) {
    fake.addChat({ chatId, name: chatId, external: false, chatType: "private", chatMode: "group", members: [] });
    const channel = await seed.channel({ server: { id: o.h.serverId } as never, members: [{ id: o.h.ownerId } as never] });
    await o.h.runtime.controlPlane.pair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, raftChannelId: channel.id, feishuChatId: chatId });
    await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.channelId, channel.id));
    channels.push(channel.id);
  }
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const sent = [];
  for (const channelId of channels) {
    sent.push(await broadcastAndDeliver(io, orchestrator, { channelId, senderType: "user", senderId: o.h.ownerId, senderName: owner!.name, content: `to ${channelId}` }));
  }
  // The first two pairs wait an hour on their own backoff.
  for (const message of sent.slice(0, 2)) {
    await db.update(externalOutboundDeliveries).set({
      state: "retry_wait", nextAttemptAt: new Date(Date.now() + 3_600_000), providerAttempts: 1, firstDispatchedAt: new Date(),
    }).where(eq(externalOutboundDeliveries.sourceMessageId, message.id));
  }
  await o.runtime.runOnce();
  assert.equal(fake.messages.length, 1);
  assert.equal((await o.delivery(sent[2]!.id)).state, "accepted", "the ready third pair was not starved");
});

test("peng #73: every message Raft accepts is bridged: 13,334 Chinese characters (40,002 bytes) are sent as a text message", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const long = "长".repeat(13_334);
  const sent = await o.send(long);
  await o.drain();
  assert.equal((await o.delivery(sent.id)).state, "accepted");
  assert.equal(fake.messages[0]!.msgType, "text");
  assert.ok(textOf(fake.messages[0]!.content).endsWith(long));
});

test("peng #73: after Feishu refused the first request, a source channel archived (or a sender gone) stops the next request of that attempt: zero further requests", async ({ seed, db }) => {
  const { channels } = await import("../db/schema");
  let archiveAfterFirst = false;
  let requests = 0;
  const o = await outbound(seed, db, {
    api: (real, h) => ({
      ...real,
      async sendMessage(token, request, signal) {
        const answer = await real.sendMessage(token, request, signal);
        requests += 1;
        if (archiveAfterFirst) {
          archiveAfterFirst = false;
          await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, h.channelId));
        }
        return answer;
      },
    }),
  });
  fake.injectFault("send", { kind: "token_invalid" });
  archiveAfterFirst = true;
  const sent = await o.send("refused, then the channel archived");
  await o.drain();
  assert.equal(requests, 1, "the fresh-token request was not sent");
  assert.notEqual((await o.delivery(sent.id)).state, "accepted");
});

test("peng #73: a fallback is rendered with who may be mentioned when it is recorded: a member removed after the reply's refusal is plain text in the :t1 request, and its record lists no @", async ({ seed, db }) => {
  let removeAfterReply = false;
  let ids = new Map<string, string>();
  const o = await outbound(seed, db, {
    api: (real) => ({
      ...real,
      async sendMessage(token, request, signal) {
        const answer = await real.sendMessage(token, request, signal);
        if (removeAfterReply && request.path.endsWith("/reply")) {
          removeAfterReply = false;
          await db.update(externalAddressabilityProjections).set({ state: "removed" })
            .where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
        }
        return answer;
      },
    }),
  });
  ids = await members(o, db, [ZHANG]);
  const root = await o.send("root");
  await o.drain();
  fake.injectFault("reply", { kind: "error_code", code: 230011, httpStatus: 400 });
  removeAfterReply = true;
  const reply = await o.send("@张三 in a gone thread", { threadParentId: root.id, mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }] });
  await o.drain();
  const delivery = await o.delivery(reply.id);
  assert.equal(delivery.state, "accepted");
  const replyRequest = o.sends().filter((request) => request.route === "reply").at(-1)!;
  assert.deepEqual(atTags((replyRequest.body as { content: string }).content), [ZHANG.openId], "the refused reply had the @");
  assert.deepEqual(atTags(fake.messages.at(-1)!.content), [], ":t1 has none");
  const record = (await o.attempts(delivery.id))[0]!.providerRequest as { shapes: Array<{ uuid: string; mentionedOpenIds: string[] }> };
  assert.deepEqual(record.shapes.map((shape) => shape.mentionedOpenIds), [[ZHANG.openId], []]);
});

test("peng #73: a pair whose head the worker cannot move (an accepted head missing its link) never starves another pair: with one head per tick the ready pair is sent within two ticks, and the blocked pair's cursor stays", async ({ seed, db }) => {
  const o = await outbound(seed, db, { headsPerTick: 1 });
  fake.addChat({ chatId: "oc_outbound09", name: "second", external: false, chatType: "private", chatMode: "group", members: [] });
  const channel = await seed.channel({ server: { id: o.h.serverId } as never, members: [{ id: o.h.ownerId } as never] });
  await o.h.runtime.controlPlane.pair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, raftChannelId: channel.id, feishuChatId: "oc_outbound09" });
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.channelId, channel.id));
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const stuck = await o.send("stuck head");
  const ready = await broadcastAndDeliver(io, orchestrator, { channelId: channel.id, senderType: "user", senderId: o.h.ownerId, senderName: owner!.name, content: "ready" });
  // The first pair's head reads as accepted with no link: the worker can neither send nor move past it.
  const stuckRow = await o.delivery(stuck.id);
  await db.update(externalOutboundDeliveries).set({
    state: "accepted", providerMessageId: "om_missing0001", acceptedAt: new Date(), providerAttempts: 1, firstDispatchedAt: new Date(),
  }).where(eq(externalOutboundDeliveries.id, stuckRow.id));
  for (let tick = 0; tick < 2; tick += 1) await o.runtime.runOnce();
  assert.equal((await o.delivery(ready.id)).state, "accepted", "the ready pair got its turn");
  const [partition] = await db.select().from(externalDeliveryPartitions).where(and(
    eq(externalDeliveryPartitions.bindingId, stuckRow.bindingId), eq(externalDeliveryPartitions.bindingEpoch, stuckRow.bindingEpoch)));
  assert.equal(partition!.cursorPosition, stuckRow.partitionPosition - 1, "the blocked pair's cursor did not move");
});

// ── F5b: reconciliation of an unknown outcome (5.6) ──

async function autoReconcile(db: Parameters<typeof outbound>[1], on: boolean) {
  const { featureFlags } = await import("../db/schema");
  await db.insert(featureFlags).values({
    key: "feishu_bridge_auto_reconcile_v0", randomizationUnit: "server", defaultEnabled: on, enabled: on, salt: "feishu-reconcile-test",
  }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on, enabled: on, killSwitch: false } });
}

const bodyOf = (request: FakeFeishuServer["requests"][number]) => request.body as { uuid: string; content: string; receive_id?: string; reply_in_thread?: boolean };

test("5.6: with auto-reconcile on, an unknown outcome is resent once as exactly the recorded request (same uuid, endpoint, target and body); Feishu's original message comes back and the delivery is accepted as reconciled", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("sent once, answer lost");
  await o.runtime.runOnce();
  assert.equal((await o.delivery(sent.id)).state, "outcome_unknown");
  await o.drain();
  const [first, second] = o.sends();
  assert.ok(second, "resent");
  assert.equal(second!.path, first!.path);
  assert.deepEqual(bodyOf(second!), bodyOf(first!), "byte for byte the same request");
  assert.equal(fake.messages.length, 1, "Feishu kept one message (the uuid)");
  const accepted = await o.delivery(sent.id);
  assert.deepEqual([accepted.state, accepted.stateReason, accepted.providerMessageId], ["accepted", "provider_reconciled", fake.messages[0]!.messageId]);
  assert.equal(o.sends().length, 2);
});

// ── Reader first (#18737): this worker meets attempt records a renderer-v2 worker wrote ──

/**
 * Rewrites the latest attempt record of a message as a worker writing `renderer` would have recorded it: each shape
 * names that renderer and the digest of its bytes (`digestOf`). The render inputs are first checked against the
 * record as written, so only the renderer differs. Returns the last shape's bytes under `renderer`. Runs of the real
 * v2 writer against this reader (separate revisions, one database) are peng's mixed-version harness, on #18737.
 */
async function recordAs(o: Outbound, db: Parameters<typeof outbound>[1], sourceId: string, renderer: FeishuOutboundRendererVersion,
  digestOf: (content: string) => string = feishuContentSha256) {
  const row = await o.delivery(sourceId);
  const attempt = (await o.attempts(row.id)).at(-1)!;
  const record = parseFeishuProviderRequestRecord(attempt.providerRequest)!;
  assert.ok(record, "a readable record");
  let content = "";
  const shapes = record.shapes.map((shape) => {
    const at = {
      snapshot: parseFeishuBridgeFrozenSnapshot(row)!, deliveryId: row.id, mentionableOpenIds: new Set(shape.mentionedOpenIds),
      shape: shape.shape, target: shape.target, fallback: shape.fallback, sentAttachmentCount: feishuSentAttachmentCount(record),
    };
    assert.equal(feishuContentSha256(renderFeishuSendRequest({ ...at, renderer: shape.renderer }).content), shape.contentSha256, "the inputs as recorded");
    content = renderFeishuSendRequest({ ...at, renderer }).content;
    return { ...shape, renderer, contentSha256: digestOf(content) };
  });
  await db.update(externalDeliveryAttempts).set({ providerRequest: { ...record, shapes } as unknown as Record<string, unknown> })
    .where(eq(externalDeliveryAttempts.id, attempt.id));
  return content;
}

test("reader first: an unknown outcome a v2 worker recorded is resent as v2's bytes and uuid, never held for review, and the pair's next message goes; a digest no renderer rebuilds waits for a person, zero requests", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const first = await o.send("first message");
  const next = await o.send("next message");
  await o.runtime.runOnce();
  assert.equal((await o.delivery(first.id)).state, "outcome_unknown");
  const v2Content = await recordAs(o, db, first.id, "feishu-outbound-render.v2");
  assert.ok(JSON.parse(v2Content).zh_cn.title, "v2 names the author in the title");
  await o.drain();
  const [sent, resend] = o.sends();
  assert.equal(bodyOf(resend!).uuid, bodyOf(sent!).uuid);
  assert.equal(bodyOf(resend!).content, v2Content, "rebuilt with the renderer the record names");
  const settled = await o.delivery(first.id);
  assert.deepEqual([settled.state, settled.stateReason], ["accepted", "provider_reconciled"]);
  assert.equal((await o.delivery(next.id)).state, "accepted", "the next message is not held behind a review");
  assert.equal(o.sends().length, 3);

  fake.injectFault("send", { kind: "disconnect_after" });
  const other = await o.send("not rebuildable");
  await o.runtime.runOnce();
  await recordAs(o, db, other.id, "feishu-outbound-render.v2", () => "0".repeat(64));
  const before = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, before);
  assert.match((await o.delivery(other.id)).stateReason ?? "", /feishu_pending_review:request_not_rebuildable/u);
});

test("v2 writes: an unknown outcome a v1 writer recorded (bold author line) is resent as v1's exact bytes and uuid, accepted as reconciled", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const old = await o.send("before the deploy");
  await o.runtime.runOnce();
  assert.equal((await o.delivery(old.id)).state, "outcome_unknown");
  const v1Content = await recordAs(o, db, old.id, "feishu-outbound-render.v1");
  assert.match(textOf(v1Content), /^\*\*.+\*\*：\nbefore the deploy$/u);
  await o.drain();
  const [first, resend] = o.sends();
  assert.equal(bodyOf(resend!).uuid, bodyOf(first!).uuid);
  assert.equal(bodyOf(resend!).content, v1Content, "v1's bytes, not a title");
  const settled = await o.delivery(old.id);
  assert.deepEqual([settled.state, settled.stateReason], ["accepted", "provider_reconciled"]);
});

for (const minutes of [0, 61]) {
  test(`reader first: a body a v2 worker created with its file rate-limited: after ${minutes} min 13 s this worker sends only the file, never the body again or a second upload`, async ({ seed, db }) => {
    const o = await outbound(seed, db, {
      api: (real) => ({
        ...real,
        async sendMessage(token, request, signal) {
          if ((request.body as { msg_type: string }).msg_type === "image") {
            return { transport: "response", httpStatus: 429, rateLimitReset: "12", body: { code: 99991400 } };
          }
          return real.sendMessage(token, request, signal);
        },
      }),
    });
    const sent = await o.send("one file", { attachmentIds: [await file(o, db, "report.png")] });
    await o.runtime.runOnce();
    const waiting = await o.delivery(sent.id);
    assert.equal(waiting.state, "retry_wait");
    const originalId = fake.messages[0]!.messageId;
    assert.equal((parseFeishuProviderRequestRecord((await o.attempts(waiting.id))[0]!.providerRequest)!).body?.messageId, originalId);
    await recordAs(o, db, sent.id, "feishu-outbound-render.v2");
    // Past Feishu's 1 h uuid window at 61 min: a second body would be a second message.
    const elapsed = minutes * 60_000 + 13_000;
    o.h.advance(elapsed);
    fake.advance(elapsed);
    // Another worker of this release, whose image sends go through.
    const retry = createFeishuBridgeOutboundRuntime({
      db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: o.h.runtime.tokens,
      reconciliationKey: "feishu-outbound-test", now: o.h.now, manualTicks: true, storage: memoryStorage, attachmentRetryWaitMs: () => 1,
    });
    runtimes.push(retry);
    await retry.runOnce();
    const accepted = await o.delivery(sent.id);
    assert.deepEqual({
      state: accepted.state, bodyRequests: o.sends().filter((request) => bodyOf(request).uuid === waiting.id).length,
      createdBodies: fake.messages.filter((message) => message.msgType === "post").length, uploads: fake.uploads.length,
      originalBodyLinked: accepted.providerMessageId === originalId,
    }, { state: "accepted", bodyRequests: 1, createdBodies: 1, uploads: 1, originalBodyLinked: true });
  });
}

test("5.6: an unknown outcome waits for a person when auto-reconcile is off, after 50 minutes, or after one resend without a receipt: zero further requests", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  // Off.
  fake.injectFault("send", { kind: "disconnect_after" });
  const off = await o.send("flag off");
  await o.drain();
  const offRow = await o.delivery(off.id);
  assert.equal(o.sends().length, 1);
  assert.match(offRow.stateReason ?? "", /feishu_pending_review:auto_reconcile_off/u);
  await clearHead(db, offRow);
  // Past the window.
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const late = await o.send("too late");
  await o.runtime.runOnce();
  o.h.advance(51 * 60_000);
  await o.drain();
  assert.equal(o.sends().length, 2);
  const lateRow = await o.delivery(late.id);
  assert.match(lateRow.stateReason ?? "", /feishu_pending_review:window_passed/u);
  await clearHead(db, lateRow);
  // A resend that brings no message_id back (Feishu refuses the repeated uuid): for a person, not dead, not again.
  fake.injectFault("send", { kind: "disconnect_after" });
  fake.injectFault("send", { kind: "server_error" });
  const twice = await o.send("resent, still no receipt");
  await o.drain();
  assert.equal(o.sends().length, 4, "the first send and one resend");
  const twiceRow = await o.delivery(twice.id);
  assert.equal(twiceRow.state, "outcome_unknown");
  assert.match(twiceRow.stateReason ?? "", /feishu_pending_review:resent_without_receipt/u);
  await clearHead(db, twiceRow);
  // A resend Feishu answers with an error (not the original message): unknown, for a person; not dead.
  fake.injectFault("send", { kind: "disconnect_after" });
  fake.injectFault("send", { kind: "error_code", code: 230099, httpStatus: 400 });
  const refused = await o.send("resend refused");
  await o.drain();
  const refusedRow = await o.delivery(refused.id);
  assert.equal(refusedRow.state, "outcome_unknown");
  assert.equal((await o.attempts(refusedRow.id))[1]!.outcomeReason, "feishu_resend_refused:feishu_230099");
  assert.equal(o.sends().length, 6);
});

test("5.6: an unknown thread reply is resent only to its thread (never to the group), and a resend whose @ lost its member waits for a person", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  const root = await o.send("root");
  await o.drain();
  fake.injectFault("reply", { kind: "disconnect_after" });
  const reply = await o.send("reply", { threadParentId: root.id });
  await o.drain();
  const replies = o.sends().filter((request) => request.route === "reply");
  assert.equal(replies.length, 2);
  assert.deepEqual(bodyOf(replies[1]!), bodyOf(replies[0]!));
  assert.equal(o.sends().filter((request) => request.route === "send").length, 1, "only the root went to the group");
  assert.equal((await o.delivery(reply.id)).state, "accepted");

  const ids = await members(o, db, [ZHANG]);
  fake.injectFault("send", { kind: "disconnect_after" });
  const mention = await o.send("@张三 hi", { mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }] });
  await o.runtime.runOnce();
  assert.deepEqual(atTags(o.sends().at(-1)!.body ? bodyOf(o.sends().at(-1)!).content : "{}"), [ZHANG.openId]);
  await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
  const before = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, before, "not resent as plain text under the same uuid");
  assert.match((await o.delivery(mention.id)).stateReason ?? "", /feishu_pending_review:mentions_changed/u);
});

test("a person's retry decision resends an unknown outcome once as its recorded request (auto-reconcile off); the decision is used once", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("retried by a person");
  await o.drain();
  const unknown = await o.delivery(sent.id);
  assert.match(unknown.stateReason ?? "", /feishu_pending_review/u);
  const { recordExternalDeliveryRetryDecision } = await import("./externalDeliveryWorkerService");
  const recorded = await db.transaction((executor) => recordExternalDeliveryRetryDecision({
    executor, bindingId: unknown.bindingId, bindingEpoch: unknown.bindingEpoch, deliveryId: unknown.id,
    expectedProviderAttempts: unknown.providerAttempts, actorId: o.h.ownerId, now: new Date(),
  }));
  assert.equal(recorded, true);
  await o.drain();
  assert.equal(o.sends().length, 2);
  assert.deepEqual(bodyOf(o.sends()[1]!), bodyOf(o.sends()[0]!));
  assert.equal((await o.delivery(sent.id)).state, "accepted");
});

test("peng #73: a Feishu reply waits for a Raft root whose first send's outcome is unknown; reconciliation brings the root's id back, its acceptance settles the wait and the reply lands in the root's thread; a wait of another generation for the same kind of root is not settled", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  const unknownRootWithReply = async (text: string) => {
    fake.injectFault("send", { kind: "disconnect_after" });
    const root = await o.send(text);
    await o.runtime.runOnce();
    assert.equal((await o.delivery(root.id)).state, "outcome_unknown");
    const rootId = fake.messages.at(-1)!.messageId;
    await o.h.deliver(o.h.sender.messageReceived({
      messageId: `om_${randomUUID().replace(/-/gu, "")}`, chatId: CHAT, senderOpenId: "ou_replier01", content: { text: `reply to ${text}` }, rootId,
    }));
    await o.h.drain();
    const [wait] = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.providerRootId, rootId));
    assert.equal(wait!.state, "waiting");
    return { root, wait: wait! };
  };
  const first = await unknownRootWithReply("root one");
  await o.drain();
  assert.equal((await o.delivery(first.root.id)).stateReason, "provider_reconciled");
  const [linked] = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, first.wait.id));
  assert.equal(linked!.state, "root_linked");
  await o.h.drain();
  const posted = await db.select().from(messages).where(eq(messages.content, "reply to root one"));
  const [rootRow] = await db.select().from(messages).where(eq(messages.id, first.root.id));
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.channelId, rootRow!.threadId);

  // Control: the same flow, but the waiting reply belongs to another generation of the pair.
  const second = await unknownRootWithReply("root two");
  await db.update(feishuThreadRootWaits).set({ bindingEpoch: second.wait.bindingEpoch + 1 }).where(eq(feishuThreadRootWaits.id, second.wait.id));
  await o.drain();
  assert.equal((await o.delivery(second.root.id)).stateReason, "provider_reconciled");
  const [untouched] = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, second.wait.id));
  assert.equal(untouched!.state, "waiting", "a root accepted in this generation does not settle another generation's wait");
});

// ── F5b: the admin read and a person's decisions (5.7; peng d2336793 §2) ──

test("admin read: 'sent, outcome unknown' (timed from the first send) apart from 'not sent, awaiting authorization' (timed from queueing); skip moves the queue on with no Feishu receipt; owner or admin only", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const o = await outbound(seed, db);
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  fake.injectFault("send", { kind: "disconnect_after" });
  const unknown = await o.send("answer lost");
  await o.drain();
  const unknownRow = await o.delivery(unknown.id);
  let { deliveries } = await admin.list(as);
  const [firstAttempt] = await o.attempts(unknownRow.id);
  assert.deepEqual(deliveries.map((issue) => [issue.deliveryId, issue.kind, issue.since]), [
    [unknownRow.id, "outcome_unknown", firstAttempt!.providerIoStartedAt.toISOString()],
  ]);
  // A member who is not an owner or admin can neither read nor decide.
  const member = await seed.human();
  const { serverMembers: members } = await import("../db/schema");
  await db.insert(members).values({ serverId: o.h.serverId, userId: member.id, role: "member" });
  await assert.rejects(admin.list({ serverId: o.h.serverId, requestingUserId: member.id }), (error: unknown) => error instanceof FeishuBridgeError && error.code === "not_authorized");
  // Skip: the queue moves on, the skipped message keeps no Feishu receipt, the next one goes out.
  const decision = { ...as, deliveryId: unknownRow.id, bindingId: unknownRow.bindingId, bindingEpoch: unknownRow.bindingEpoch, expectedProviderAttempts: unknownRow.providerAttempts, expectedLeaseGeneration: unknownRow.leaseGeneration, expectedKind: "outcome_unknown" as const, duplicateRiskAcknowledged: true, dataLossAcknowledged: true };
  await admin.skip(decision);
  await admin.skip(decision); // a double click: the same decision
  const next = await o.send("after the skip");
  await o.drain();
  assert.equal((await o.delivery(unknown.id)).state, "skipped");
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, unknown.id));
  assert.equal(link!.providerMessageId, null);
  assert.equal((await o.delivery(next.id)).state, "accepted");
  ({ deliveries } = await admin.list(as));
  assert.equal(deliveries.length, 0, "nothing waits on a person any more");
});

test("admin read: a message queued before the pair was paused is 'not sent, awaiting authorization'", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const o = await outbound(seed, db);
  const queued = await o.send("queued, then the pair paused");
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, o.h.bindingId));
  await o.drain();
  const row = await o.delivery(queued.id);
  const { deliveries } = await createFeishuDeliveryAdmin({ db }).list({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(deliveries.map((issue) => [issue.deliveryId, issue.kind, issue.since, issue.providerAttempts]), [
    [row.id, "awaiting_authorization", row.createdAt.toISOString(), 0],
  ]);
  assert.equal(o.sends().length, 0);
  // Tenny #73: the pair resumes, the head can be sent normally again; a skip from the old page is refused.
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.id, o.h.bindingId));
  const admin = createFeishuDeliveryAdmin({ db });
  await assert.rejects(admin.skip({
    serverId: o.h.serverId, requestingUserId: o.h.ownerId, deliveryId: row.id, bindingId: row.bindingId, bindingEpoch: row.bindingEpoch,
    expectedProviderAttempts: 0, expectedLeaseGeneration: (await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, row.id)))[0]!.leaseGeneration,
    expectedKind: "awaiting_authorization", dataLossAcknowledged: true,
  }), (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed");
  await db.update(externalOutboundDeliveries).set({ updatedAt: new Date(0) }).where(eq(externalOutboundDeliveries.id, row.id));
  await o.drain();
  assert.equal((await o.delivery(queued.id)).state, "accepted", "sent, not skipped");
});

test("a person's retry (from the admin read): resends the recorded request once; a double click is one decision; a stale page is refused", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const o = await outbound(seed, db);
  const admin = createFeishuDeliveryAdmin({ db });
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("retry me");
  await o.drain();
  const row = await o.delivery(sent.id);
  const decision = { serverId: o.h.serverId, requestingUserId: o.h.ownerId, deliveryId: row.id, bindingId: row.bindingId, bindingEpoch: row.bindingEpoch, expectedProviderAttempts: row.providerAttempts, expectedLeaseGeneration: row.leaseGeneration, expectedKind: "outcome_unknown" as const, duplicateRiskAcknowledged: true, dataLossAcknowledged: true };
  await assert.rejects(admin.retry({ ...decision, expectedProviderAttempts: row.providerAttempts + 1 }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed", "a stale page");
  await admin.retry(decision);
  await admin.retry(decision);
  assert.equal((await admin.list({ serverId: o.h.serverId, requestingUserId: o.h.ownerId })).deliveries[0]!.retryRequested, true);
  await o.drain();
  assert.equal(o.sends().length, 2, "one resend");
  assert.deepEqual(bodyOf(o.sends()[1]!), bodyOf(o.sends()[0]!));
  assert.equal((await o.delivery(sent.id)).state, "accepted");
  // The same choice after it was used: read back as that decision; nothing more is sent.
  await admin.retry(decision);
  await o.drain();
  assert.equal(o.sends().length, 2);
});

test("@ candidates (F5b): reading a Feishu-paired channel's members asks its pair's member sync to run, within the sync's 30-minute window; with no runtime nothing happens", async ({ seed, db }) => {
  const { installFeishuMemberRefresher, requestFeishuMemberRefresh, __resetFeishuMemberRefreshForTests, FEISHU_MEMBER_REFRESH_INTERVAL_MS } = await import("./feishuBridgeMemberRefresh");
  __resetFeishuMemberRefreshForTests();
  const o = await outbound(seed, db);
  fake.chats.get(CHAT)!.members = [{ ...ZHANG, tenantKey: fake.app.tenantKey }];
  const memberRequests = () => fake.requests.filter((request) => request.route === "members").length;
  requestFeishuMemberRefresh(o.h.channelId); // no refresher installed: nothing
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(memberRequests(), 0);
  let refreshes: Promise<void>[] = [];
  const release = installFeishuMemberRefresher((channelId) => {
    const run = o.h.inbound().refreshChannelMembers(channelId);
    refreshes.push(run);
    return run;
  });
  try {
    requestFeishuMemberRefresh(o.h.channelId);
    await Promise.all(refreshes);
    assert.equal(memberRequests(), 1, "the pair's members were listed");
    const actors = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, o.h.registrationId));
    assert.deepEqual(actors.map((actor) => actor.externalActorId), [ZHANG.openId]);
    refreshes = [];
    requestFeishuMemberRefresh(o.h.channelId);
    assert.equal(refreshes.length, 0, "the same channel again within five minutes: not even a database read");
    requestFeishuMemberRefresh(o.h.channelId, Date.now() + FEISHU_MEMBER_REFRESH_INTERVAL_MS + 1);
    await Promise.all(refreshes);
    assert.equal(refreshes.length, 1);
    assert.equal(memberRequests(), 1, "within the sync's 30-minute window: no second listing");
  } finally {
    release();
  }
});

// ── F5b review (peng #17850) ──

async function secondPair(o: Outbound, seed: Parameters<typeof outbound>[0], db: Parameters<typeof outbound>[1], chatId: string) {
  fake.addChat({ chatId, name: chatId, external: false, chatType: "private", chatMode: "group", members: [] });
  const channel = await seed.channel({ server: { id: o.h.serverId } as never, members: [{ id: o.h.ownerId } as never] });
  await o.h.runtime.controlPlane.pair({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, raftChannelId: channel.id, feishuChatId: chatId });
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.channelId, channel.id));
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  return {
    channelId: channel.id,
    send: (content: string, attachmentIds?: string[]) => broadcastAndDeliver(io, orchestrator, {
      channelId: channel.id, senderType: "user", senderId: o.h.ownerId, senderName: owner!.name, content, ...(attachmentIds ? { attachmentIds } : {}),
    }),
  };
}

test("peng #17850 admin: problems are chosen before the page limit and paged; acknowledgments are required; a private channel the admin is not in is neither listed nor decided", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const { channels, serverMembers: members } = await import("../db/schema");
  const o = await outbound(seed, db);
  const second = await secondPair(o, seed, db, "oc_outbound11");
  // Pair two: an unknown outcome. Pair one: a never-sent head its pair would send now (no problem), earlier in time.
  fake.injectFault("send", { kind: "disconnect_after" });
  const lost = await second.send("answer lost");
  await o.runtime.runOnce();
  const held = await o.send("normal, waiting its turn");
  await db.update(externalOutboundDeliveries).set({ createdAt: new Date(0) }).where(eq(externalOutboundDeliveries.sourceMessageId, held.id));
  const admin = createFeishuDeliveryAdmin({ db, pageSize: 1 });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const page = await admin.list(as);
  const lostRow = await o.delivery(lost.id);
  assert.deepEqual(page.deliveries.map((issue) => [issue.deliveryId, issue.kind]), [[lostRow.id, "outcome_unknown"]], "the problem, not the earlier normal head");
  const next = await admin.list({ ...as, after: page.nextAfter });
  assert.deepEqual(next.deliveries, []);
  const decision = { ...as, deliveryId: lostRow.id, bindingId: lostRow.bindingId, bindingEpoch: lostRow.bindingEpoch, expectedProviderAttempts: lostRow.providerAttempts, expectedLeaseGeneration: lostRow.leaseGeneration, expectedKind: "outcome_unknown" as const };
  for (const run of [() => admin.retry(decision), () => admin.skip(decision)]) {
    await assert.rejects(run(), (error: unknown) => error instanceof FeishuBridgeError && error.code === "invalid_request", "no acknowledgment");
  }
  // Another admin, not in the private channel.
  const other = await seed.human();
  await db.insert(members).values({ serverId: o.h.serverId, userId: other.id, role: "admin" });
  await db.update(channels).set({ type: "private" }).where(eq(channels.id, second.channelId));
  const { channelHumans } = await import("../db/schema");
  await db.delete(channelHumans).where(and(eq(channelHumans.channelId, second.channelId), eq(channelHumans.userId, other.id)));
  assert.deepEqual((await admin.list({ serverId: o.h.serverId, requestingUserId: other.id })).deliveries, []);
  await assert.rejects(admin.skip({ ...decision, requestingUserId: other.id, dataLossAcknowledged: true }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed");
});

test("peng #17850: once an attempt's outcome was unknown, a resend's rate limit keeps it 'sent, outcome unknown' (timed from that first send) and a resend's 230002 pauses the pair but never makes it dead", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  fake.injectFault("send", { kind: "rate_limited", resetSeconds: 600 });
  const sent = await o.send("unknown, then a rate limit");
  await o.drain();
  const row = await o.delivery(sent.id);
  assert.equal(row.state, "retry_wait");
  const [first] = await o.attempts(row.id);
  const { deliveries } = await createFeishuDeliveryAdmin({ db }).list({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(deliveries.map((issue) => [issue.deliveryId, issue.kind, issue.since]), [[row.id, "outcome_unknown", first!.providerIoStartedAt.toISOString()]]);
  // The rate-limited resend reached Feishu: the one automatic reconciliation is used; the rest is a person's.
  await db.update(externalOutboundDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(externalOutboundDeliveries.id, row.id));
  await o.drain();
  assert.equal(o.sends().length, 2, "no third request");
  assert.match((await o.delivery(sent.id)).stateReason ?? "", /feishu_pending_review:resent_without_receipt/u);
  await clearHead(db, (await o.delivery(sent.id)));
  fake.injectFault("send", { kind: "disconnect_after" });
  fake.injectFault("send", { kind: "error_code", code: 230002, httpStatus: 400 });
  const removed = await o.send("unknown, then the bot removed");
  await o.drain();
  assert.equal((await o.delivery(removed.id)).state, "outcome_unknown");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId));
  assert.equal(binding!.stateReason, "provider_bot_removed");
});

test("peng #17850: only the last shape that may have been sent is resent: a latest record that cannot be read means zero requests and review; a definite rate limit before the first unknown does not use the one reconciliation", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  await autoReconcile(db, true);
  // A definite 429 first, then the answer lost: one reconciliation still happens.
  fake.injectFault("send", { kind: "rate_limited", resetSeconds: 1 });
  fake.injectFault("send", { kind: "disconnect_after" });
  const once = await o.send("429, then lost");
  await o.runtime.runOnce();
  await db.update(externalOutboundDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(externalOutboundDeliveries.sourceMessageId, once.id));
  await o.drain();
  assert.equal(o.sends().length, 3, "429, lost, and one resend");
  assert.equal((await o.delivery(once.id)).stateReason, "provider_reconciled");
  // The latest record unreadable (another renderer version): nothing is sent from an older record.
  fake.injectFault("send", { kind: "disconnect_after" });
  const unreadable = await o.send("latest record unreadable");
  await o.runtime.runOnce();
  const row = await o.delivery(unreadable.id);
  const attempts = await o.attempts(row.id);
  const record = attempts.at(-1)!.providerRequest as { shapes: Array<Record<string, unknown>> };
  await db.update(externalDeliveryAttempts).set({ providerRequest: { ...record, shapes: record.shapes.map((shape) => ({ ...shape, renderer: "feishu-outbound-render.v9" })) } })
    .where(eq(externalDeliveryAttempts.id, attempts.at(-1)!.id));
  const before = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, before);
  assert.match((await o.delivery(unreadable.id)).stateReason ?? "", /feishu_pending_review:request_record_unreadable/u);
});

test("peng #17850: an automatic resend checks again before each request: the 50 minutes passing after preparation, or the flag turned off or the @ member removed while a fresh token is fetched, sends nothing more", async ({ seed, db }) => {
  // The window runs out between preparation and the attempt.
  let late = false;
  const o = await outbound(seed, db, { afterPrepare: async () => { if (late) { late = false; o.h.advance(40_000); } } });
  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  const windowed = await o.send("prepared at 49 minutes");
  await o.runtime.runOnce();
  o.h.advance(49 * 60_000 + 30_000);
  late = true;
  const before = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, before, "the attempt start saw the window passed");
  const windowedRow = await o.delivery(windowed.id);
  assert.match(windowedRow.stateReason ?? "", /feishu_pending_review/u, JSON.stringify([windowedRow.state, windowedRow.stateReason, o.logs.slice(-6)]));
});

for (const change of ["flag", "member"] as const) {
  test(`peng #17850: an automatic resend refused for its token, then the ${change === "flag" ? "flag turned off" : "@ member removed"} before the fresh-token request: no further request`, async ({ seed, db }) => {
    let armed = false;
    let ids = new Map<string, string>();
    const o = await outbound(seed, db, {
      api: (real) => ({
        ...real,
        async sendMessage(token, request, signal) {
          const answer = await real.sendMessage(token, request, signal);
          if (armed) {
            armed = false;
            if (change === "flag") await autoReconcile(db, false);
            else await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
          }
          return answer;
        },
      }),
    });
    await autoReconcile(db, true);
    ids = await members(o, db, [ZHANG]);
    fake.injectFault("send", { kind: "disconnect_after" });
    const sent = await o.send("@张三 lost", { mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }] });
    await o.runtime.runOnce();
    fake.injectFault("send", { kind: "token_invalid" });
    armed = true;
    await o.drain();
    assert.equal(o.sends().length, 2, "the lost send and the refused resend only");
    assert.equal((await o.delivery(sent.id)).state, "outcome_unknown");
  });
}

test("5.7 / peng #17850: a head quarantined after 24 hours of a paused pair, its pair resumed: an admin retry queues it again and it is sent once; quarantined again, the old page replays and a new page queues it again (Tenny #17850)", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const o = await outbound(seed, db);
  const sent = await o.send("held a day");
  const row = await o.delivery(sent.id);
  await db.update(externalOutboundDeliveries).set({ state: "quarantined", stateReason: "authority_quarantined:feishu_pair_inactive" }).where(eq(externalOutboundDeliveries.id, row.id));
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const [issue] = (await admin.list(as)).deliveries;
  assert.deepEqual([issue!.kind, issue!.leaseGeneration], ["failed", row.leaseGeneration]);
  const decision = { ...as, deliveryId: row.id, bindingId: row.bindingId, bindingEpoch: row.bindingEpoch, expectedProviderAttempts: 0, expectedLeaseGeneration: issue!.leaseGeneration, expectedKind: "failed" as const, duplicateRiskAcknowledged: true };
  await assert.rejects(admin.retry({ ...decision, expectedLeaseGeneration: issue!.leaseGeneration + 1 }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed", "a generation the page did not show");
  // Two identical clicks at once: one decision, both answered (the lookup is under the partition lock; peng #17850).
  await Promise.all([admin.retry(decision), admin.retry(decision)]);
  await admin.retry(decision); // the same click again: the same decision, read back
  const { externalDeliveryOperatorDecisions } = await import("../db/schema");
  const decisions = await db.select().from(externalDeliveryOperatorDecisions).where(eq(externalDeliveryOperatorDecisions.deliveryId, row.id));
  assert.equal(decisions.length, 1, "one decision, recorded and settled with the requeue");
  assert.deepEqual([decisions[0]!.actorId, decisions[0]!.action, decisions[0]!.duplicateRiskAcknowledged, decisions[0]!.consumedAt !== null],
    [o.h.ownerId, "retry_in_place", true, true]);
  // Quarantined again before it was sent (the worker's claims moved the generation on; the attempt count is still 0).
  const requeued = await o.delivery(sent.id);
  assert.equal(requeued.state, "queued");
  await db.update(externalOutboundDeliveries).set({ state: "quarantined", stateReason: "authority_quarantined:feishu_pair_inactive", leaseGeneration: requeued.leaseGeneration + 2 })
    .where(eq(externalOutboundDeliveries.id, row.id));
  // The old page: its decision read back, nothing queued; its skip (another admin's page from the first quarantine)
  // is refused and leaves no decision (peng #17850).
  await admin.retry(decision);
  assert.equal((await o.delivery(sent.id)).state, "quarantined");
  await assert.rejects(admin.skip({ ...decision, dataLossAcknowledged: true }), (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed");
  assert.equal((await db.select().from(externalDeliveryOperatorDecisions).where(and(eq(externalDeliveryOperatorDecisions.deliveryId, row.id), eq(externalDeliveryOperatorDecisions.action, "skip")))).length, 0);
  // A page read after the second quarantine: a new decision, queued again.
  const [again] = (await admin.list(as)).deliveries;
  assert.deepEqual([again!.deliveryId, again!.kind, again!.providerAttempts, again!.leaseGeneration], [row.id, "failed", 0, requeued.leaseGeneration + 2]);
  const second = { ...decision, expectedLeaseGeneration: again!.leaseGeneration };
  await admin.retry(second);
  await admin.retry(second); // a double click on the new page
  assert.equal((await o.delivery(sent.id)).state, "queued");
  const both = await db.select().from(externalDeliveryOperatorDecisions).where(eq(externalDeliveryOperatorDecisions.deliveryId, row.id));
  assert.deepEqual(both.map((one) => one.consumedLeaseGeneration).sort((a, b) => a! - b!), [row.leaseGeneration + 1, requeued.leaseGeneration + 3], "two separate decisions");
  await o.drain();
  assert.equal((await o.delivery(sent.id)).state, "accepted");
  assert.equal(o.sends().length, 1);
  await admin.retry(decision); // and after it was sent: each page is still its own decision
  await admin.retry(second);
  assert.equal(o.sends().length, 1);
});

test("peng #17850: a never-sent head whose source channel was archived while its pair stays active is listed 'not sent, awaiting authorization'", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { channels } = await import("../db/schema");
  const o = await outbound(seed, db);
  const sent = await o.send("then the channel archived");
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, o.h.channelId));
  await o.drain();
  assert.equal(o.sends().length, 0);
  const row = await o.delivery(sent.id);
  const { deliveries } = await createFeishuDeliveryAdmin({ db }).list({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  assert.deepEqual(deliveries.map((issue) => [issue.deliveryId, issue.kind]), [[row.id, "awaiting_authorization"]]);
});

test("Tenny #17850: the list's page cursor keeps the database's microseconds: paging one or two at a time returns every problem exactly once; a malformed cursor is refused", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const { sql: raw } = await import("drizzle-orm");
  const o = await outbound(seed, db);
  const pairs = [{ send: (content: string) => o.send(content) }];
  for (const chatId of ["oc_outbound21", "oc_outbound22"]) pairs.push(await secondPair(o, seed, db, chatId));
  const ids: string[] = [];
  for (const [index, pair] of pairs.entries()) {
    const message = await pair.send(`failed ${index}`);
    const row = await o.delivery(message.id);
    ids.push(row.id);
    // Quarantined, queued at times that differ only below the millisecond (and one equal to the millisecond).
    await db.execute(raw`UPDATE external_outbound_deliveries SET state = 'quarantined', created_at = ${`2026-12-01 10:00:00.12${index}4${index}6+00`}::timestamptz WHERE id = ${row.id}::uuid`);
  }
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  for (const pageSize of [1, 2]) {
    const admin = createFeishuDeliveryAdmin({ db, pageSize });
    const seen: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await admin.list({ ...as, after });
      seen.push(...result.deliveries.map((issue) => issue.deliveryId));
      after = result.nextAfter;
      if (!after) break;
    }
    assert.deepEqual([...seen].sort(), [...ids].sort(), `page size ${pageSize}: no duplicate, none missing`);
  }
  await assert.rejects(createFeishuDeliveryAdmin({ db }).list({ ...as, after: "2026-12-01T10:00:00Z|x" }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "invalid_request");
});

// F6c (peng #botiverse-raft-IM-bridge:#74): what the channel read shows anyone who opens the channel, from
// the real queue: nothing while messages flow, "blocked" once the head's outcome is unknown, with only a
// status and a time (no delivery id, attempt or decision).
test("the channel read carries a Feishu pair's held queue as a safe summary", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const { attachExternalBridgeMetadata } = await import("./channelService");
  const read = async () => (await attachExternalBridgeMetadata([{ id: o.h.channelId }]))[0]!;
  const fine = await o.send("flows");
  await o.drain();
  assert.equal((await o.delivery(fine.id)).state, "accepted");
  assert.equal((await read()).bridge?.outbound, undefined, "nothing while messages flow");

  const unknown = await answered(o, { kind: "disconnect_after" });
  assert.equal(unknown.state, "outcome_unknown");
  const bridge = (await read()).bridge!;
  assert.equal(bridge.provider, "feishu");
  assert.equal(bridge.state, "active");
  assert.deepEqual(Object.keys(bridge.outbound ?? {}).sort(), ["since", "status"]);
  assert.equal(bridge.outbound?.status, "stalled");
  assert.ok(!JSON.stringify(bridge).includes(unknown.id), "no delivery id");
});

/** The channel read anyone who opens the channel gets, and the owner's delivery list, for the same pair (F6c, peng #17858). */
async function memberAndOwnerViews(o: Outbound, db: Parameters<typeof outbound>[1]) {
  const { attachExternalBridgeMetadata } = await import("./channelService");
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const [channel] = await attachExternalBridgeMetadata([{ id: o.h.channelId }]);
  const { deliveries } = await createFeishuDeliveryAdmin({ db }).list({ serverId: o.h.serverId, requestingUserId: o.h.ownerId });
  return { outbound: channel!.bridge?.outbound, deliveries };
}

test("peng #17858: a head whose outcome is unknown keeps the channel blocked after the pair is paused and resumed, while the resumed generation's message waits behind it", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  fake.injectFault("send", { kind: "disconnect_after" });
  const earlier = await o.send("earlier, its answer lost");
  await o.drain();
  const head = await o.delivery(earlier.id);
  const [attempt] = await o.attempts(head.id);
  await pauseAndResume(db, o.h.bindingId);
  const later = await o.send("later, in the resumed generation");
  await o.drain();
  assert.equal(o.sends().length, 1, "only the earlier head's own request");
  assert.equal((await o.delivery(later.id)).state, "queued");
  const views = await memberAndOwnerViews(o, db);
  assert.deepEqual(views.deliveries.map((issue) => [issue.deliveryId, issue.kind, issue.since]), [
    [head.id, "outcome_unknown", attempt!.providerIoStartedAt.toISOString()],
  ]);
  assert.deepEqual(views.outbound, { status: "stalled", since: attempt!.providerIoStartedAt.toISOString() });
});

test("peng #17858: a sender who left the server holds the queue: the channel shows waiting since queueing, as the owner's list does, and nothing once the sender is back", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  const sent = await o.send("from someone who then left");
  const [membership] = await db.select().from(serverMembers)
    .where(and(eq(serverMembers.serverId, o.h.serverId), eq(serverMembers.userId, o.h.ownerId)));
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, o.h.serverId), eq(serverMembers.userId, o.h.ownerId)));
  await o.drain();
  assert.equal(o.sends().length, 0);
  const row = await o.delivery(sent.id);
  // The sender was the owner: another admin reads the owner's list.
  const { attachExternalBridgeMetadata } = await import("./channelService");
  const [channel] = await attachExternalBridgeMetadata([{ id: o.h.channelId }]);
  assert.deepEqual(channel!.bridge?.outbound, { status: "waiting", reason: "connection", since: row.createdAt.toISOString() });
  const admin = await seed.human();
  await db.insert(serverMembers).values({ serverId: o.h.serverId, userId: admin.id, role: "admin" });
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { deliveries } = await createFeishuDeliveryAdmin({ db }).list({ serverId: o.h.serverId, requestingUserId: admin.id });
  assert.deepEqual(deliveries.map((issue) => [issue.deliveryId, issue.kind, issue.since]), [[row.id, "awaiting_authorization", row.createdAt.toISOString()]]);
  await db.insert(serverMembers).values(membership!);
  const [back] = await attachExternalBridgeMetadata([{ id: o.h.channelId }]);
  assert.equal(back!.bridge?.outbound, undefined, "the worker would send it now: not waiting");
});

test("peng #17858: the channel's 'since' is the first unknown outcome in either order: a rate limit, then a lost answer; a lost answer, then a rate-limited reconciliation", async ({ seed, db }) => {
  const o = await outbound(seed, db);
  fake.injectFault("send", { kind: "rate_limited", resetSeconds: 600 });
  fake.injectFault("send", { kind: "disconnect_after" });
  const limitedFirst = await o.send("rate limited, then its answer lost");
  await o.drain();
  let row = await o.delivery(limitedFirst.id);
  assert.equal(row.state, "retry_wait");
  await db.update(externalOutboundDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(externalOutboundDeliveries.id, row.id));
  await o.drain();
  const [limited, lost] = await o.attempts(row.id);
  assert.deepEqual([limited!.outcome, lost!.outcome], ["rate_limited", "outcome_unknown"]);
  assert.ok(lost!.providerIoStartedAt > limited!.providerIoStartedAt);
  let views = await memberAndOwnerViews(o, db);
  assert.deepEqual(views.outbound, { status: "stalled", since: lost!.providerIoStartedAt.toISOString() }, "from the lost answer, not the rate limit");
  assert.deepEqual(views.deliveries.map((issue) => issue.since), [lost!.providerIoStartedAt.toISOString()]);
  await clearHead(db, await o.delivery(limitedFirst.id));

  await autoReconcile(db, true);
  fake.injectFault("send", { kind: "disconnect_after" });
  fake.injectFault("send", { kind: "rate_limited", resetSeconds: 600 });
  const lostFirst = await o.send("answer lost, then the reconciliation rate limited");
  await o.drain();
  row = await o.delivery(lostFirst.id);
  assert.equal(row.state, "retry_wait", "backing off before the next reconciliation");
  const [first] = await o.attempts(row.id);
  views = await memberAndOwnerViews(o, db);
  assert.deepEqual(views.outbound, { status: "stalled", since: first!.providerIoStartedAt.toISOString() }, "still blocked while it backs off");
  assert.deepEqual(views.deliveries.map((issue) => [issue.deliveryId, issue.kind]), [[row.id, "outcome_unknown"]]);
});

/** `db`, counting the queries started through it (select, execute). */
function countingQueries(db: Parameters<typeof outbound>[1]) {
  let count = 0;
  const executor = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      if (property === "select" || property === "selectDistinct" || property === "execute") {
        return (...args: unknown[]) => { count += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { executor, count: () => count };
}

test("peng #17858: the channel summary checks never-sent heads in a fixed set of queries, one pair or six, a sender gone or back, and answers as the worker's own check", async ({ seed, db }) => {
  const { listFeishuPairOutboundHolds } = await import("./feishuBridgeQueueSummary");
  const { feishuDeliveriesSendableNow, feishuDeliverySendableNow } = await import("./feishuBridgeOutboundRuntime");
  const { parseFeishuBridgeFrozenSnapshot } = await import("./feishuBridgeFrozenSnapshot");
  const { channels } = await import("../db/schema");
  const o = await outbound(seed, db);
  const more: Array<Awaited<ReturnType<typeof secondPair>>> = [];
  for (let n = 0; n < 5; n += 1) more.push(await secondPair(o, seed, db, `oc_outbound2${n}`));
  const bindingIds = [o.h.bindingId];
  for (const pair of more) {
    const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.channelId, pair.channelId));
    bindingIds.push(binding!.id);
  }
  // One ordinary message queued per pair, none sent yet (no tick).
  const sent = [await o.send("queued 0")];
  for (const [index, pair] of more.entries()) sent.push(await pair.send(`queued ${index + 1}`));
  const snapshots: NonNullable<ReturnType<typeof parseFeishuBridgeFrozenSnapshot>>[] = [];
  for (const message of sent) snapshots.push(parseFeishuBridgeFrozenSnapshot(await o.delivery(message.id))!);
  const holds = async (ids: string[]) => {
    const counting = countingQueries(db);
    const result = await listFeishuPairOutboundHolds(counting.executor as typeof db, ids);
    return { result, queries: counting.count() };
  };
  const sameAsWorker = async (label: string) => {
    const single: boolean[] = [];
    for (const snapshot of snapshots) single.push(await feishuDeliverySendableNow(db, snapshot, new Date()));
    assert.deepEqual(await feishuDeliveriesSendableNow(db, snapshots), single, label);
    return single;
  };

  const one = await holds(bindingIds.slice(0, 1));
  const six = await holds(bindingIds);
  assert.equal(six.result.size, 0, "queued normally: nothing held");
  assert.equal(six.queries, one.queries, `the same queries for one head and six (${one.queries})`);
  assert.deepEqual(await sameAsWorker("all sendable"), [true, true, true, true, true, true]);

  const [membership] = await db.select().from(serverMembers)
    .where(and(eq(serverMembers.serverId, o.h.serverId), eq(serverMembers.userId, o.h.ownerId)));
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, o.h.serverId), eq(serverMembers.userId, o.h.ownerId)));
  const gone = await holds(bindingIds);
  assert.deepEqual([...gone.result.values()].map((hold) => hold.status), Array(6).fill("waiting"), "every head waits for its sender");
  assert.equal(gone.queries, one.queries, "still the same queries");
  assert.deepEqual(await sameAsWorker("sender gone"), Array(6).fill(false));

  await db.insert(serverMembers).values(membership!);
  const back = await holds(bindingIds);
  assert.equal(back.result.size, 0, "the sender back: nothing held");
  assert.equal(back.queries, one.queries);

  // Mixed: one pair paused, another channel archived; the rest still go out.
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, bindingIds[1]!));
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, more[1]!.channelId));
  assert.deepEqual(await sameAsWorker("paused and archived"), [true, false, false, true, true, true]);
});

// peng #17892: two admins deciding on one head from equally fresh pages. The first decision stands; the other kind
// is refused as a page that changed (409 feishu_state_changed), in either order and when both run at once; the same
// decision again is still a replay. The head is never both retried and skipped.
test("peng #17892: a retry and a skip on one head: the first stands, the second is refused, in either order and at once", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const { externalDeliveryOperatorDecisions } = await import("../db/schema");
  const o = await outbound(seed, db);
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const other = await seed.human();
  await db.insert(serverMembers).values({ serverId: o.h.serverId, userId: other.id, role: "admin" });
  const asOther = { serverId: o.h.serverId, requestingUserId: other.id };
  const stateChanged = (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed";
  const lostHead = async (text: string) => {
    fake.injectFault("send", { kind: "disconnect_after" });
    const sent = await o.send(text);
    await o.drain();
    const row = await o.delivery(sent.id);
    assert.equal(row.state, "outcome_unknown");
    return {
      deliveryId: row.id, bindingId: row.bindingId, bindingEpoch: row.bindingEpoch, expectedProviderAttempts: row.providerAttempts,
      expectedLeaseGeneration: row.leaseGeneration, expectedKind: "outcome_unknown" as const,
    };
  };
  const decisionsOn = async (deliveryId: string) => (await db.select().from(externalDeliveryOperatorDecisions)
    .where(eq(externalDeliveryOperatorDecisions.deliveryId, deliveryId))).map((row) => row.action).sort();

  // Retry first: the other admin's skip from the same page is refused; the retry again is the same decision.
  const first = await lostHead("retry first");
  await admin.retry({ ...as, ...first, duplicateRiskAcknowledged: true });
  await assert.rejects(admin.skip({ ...asOther, ...first, dataLossAcknowledged: true }), stateChanged, "a skip on top of a retry");
  await admin.retry({ ...as, ...first, duplicateRiskAcknowledged: true });
  assert.deepEqual(await decisionsOn(first.deliveryId), ["retry_in_place"]);
  const listed = (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === first.deliveryId)!;
  assert.deepEqual([listed.retryRequested, listed.skipRequested], [true, false]);
  await clearHead(db, (await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, first.deliveryId)))[0]!);

  // Skip first: the other admin's retry is refused.
  const second = await lostHead("skip first");
  await admin.skip({ ...as, ...second, dataLossAcknowledged: true });
  await assert.rejects(admin.retry({ ...asOther, ...second, duplicateRiskAcknowledged: true }), stateChanged, "a retry on top of a skip");
  assert.deepEqual(await decisionsOn(second.deliveryId), ["skip"]);
  await clearHead(db, (await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, second.deliveryId)))[0]!);

  // Both at once: exactly one is recorded, the other is refused.
  const third = await lostHead("both at once");
  const results = await Promise.allSettled([
    admin.retry({ ...as, ...third, duplicateRiskAcknowledged: true }),
    admin.skip({ ...asOther, ...third, dataLossAcknowledged: true }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1, "one decision stands");
  const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.ok(stateChanged(refused.reason), "the other is refused as a changed page");
  assert.equal((await decisionsOn(third.deliveryId)).length, 1);
});

test("peng #17905: a person's retry the worker refuses before sending (a mentioned member left) gives the head back: the latest page can skip it and the queue moves on; the page from before the refusal can't", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const o = await outbound(seed, db);
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const ids = await members(o, db, [ZHANG]);
  fake.injectFault("send", { kind: "disconnect_after" });
  const mention = await o.send("@张三 hi", { mentions: [{ id: ids.get(ZHANG.openId)!, name: "张三" }] });
  await o.drain();
  const pageOf = async () => (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === head.id)!;
  const head = await o.delivery(mention.id);
  const shown = await pageOf();
  assert.equal(shown.kind, "outcome_unknown");
  const coordinates = (issue: typeof shown) => ({
    deliveryId: issue.deliveryId, bindingId: issue.bindingId, bindingEpoch: issue.bindingEpoch, expectedProviderAttempts: issue.providerAttempts,
    expectedLeaseGeneration: issue.leaseGeneration, expectedKind: issue.kind,
  });
  await admin.retry({ ...as, ...coordinates(shown), duplicateRiskAcknowledged: true });
  const requested = await pageOf();
  assert.equal(requested.retryRequested, true, "waiting on the worker");
  // A skip from a page as fresh as the retry's is still refused: the retry waits on the worker.
  await assert.rejects(admin.skip({ ...as, ...coordinates(requested), dataLossAcknowledged: true }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed");

  // The member leaves before the worker runs: it refuses the resend, sends nothing, and marks the head for review.
  await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, ids.get(ZHANG.openId)!));
  const before = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, before, "nothing sent");
  assert.match((await o.delivery(mention.id)).stateReason ?? "", /feishu_pending_review:mentions_changed/u);
  const latest = await pageOf();
  assert.equal(latest.retryRequested, false, "the head is a person's again");
  assert.notEqual(latest.leaseGeneration, requested.leaseGeneration, "the worker's look is a new generation of the head");
  await assert.rejects(admin.skip({ ...as, ...coordinates(requested), dataLossAcknowledged: true }),
    (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed", "the page from before the refusal");
  await admin.skip({ ...as, ...coordinates(latest), dataLossAcknowledged: true });
  const next = await o.send("after the skip");
  // The refused head waits 10 minutes before the worker looks again; then the skip is used.
  o.h.advance(11 * 60_000);
  await o.drain();
  assert.equal((await o.delivery(mention.id)).state, "skipped");
  assert.equal((await o.delivery(next.id)).state, "accepted", "the queue moved on");
});

test("peng #17905: after a refused resend, the latest page's first decision stands (retry then skip, skip then retry: the second is 409), an older page reads back its own decision, and a passing block keeps a retry", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { FeishuBridgeError } = await import("./feishuBridgeControlPlane");
  const { externalDeliveryOperatorDecisions } = await import("../db/schema");
  const o = await outbound(seed, db);
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const other = await seed.human();
  await db.insert(serverMembers).values({ serverId: o.h.serverId, userId: other.id, role: "admin" });
  const asOther = { serverId: o.h.serverId, requestingUserId: other.id };
  const stateChanged = (error: unknown) => error instanceof FeishuBridgeError && error.code === "state_changed";
  const coordinates = (issue: Awaited<ReturnType<typeof admin.list>>["deliveries"][number]) => ({
    deliveryId: issue.deliveryId, bindingId: issue.bindingId, bindingEpoch: issue.bindingEpoch, expectedProviderAttempts: issue.providerAttempts,
    expectedLeaseGeneration: issue.leaseGeneration, expectedKind: issue.kind,
  });
  const pageOf = async (deliveryId: string) => (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === deliveryId)!;
  const decisionsOn = async (deliveryId: string) => (await db.select().from(externalDeliveryOperatorDecisions)
    .where(eq(externalDeliveryOperatorDecisions.deliveryId, deliveryId))).map((row) => [row.action, row.consumedAt !== null]);
  const ids = await members(o, db, [ZHANG]);
  const zhang = ids.get(ZHANG.openId)!;
  // A mention whose answer is lost, a person's retry, then the member leaves: the worker refuses the resend.
  const refusedHead = async (text: string) => {
    await db.update(externalAddressabilityProjections).set({ state: "active" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
    fake.injectFault("send", { kind: "disconnect_after" });
    const sent = await o.send(text, { mentions: [{ id: zhang, name: "张三" }] });
    await o.drain();
    const row = await o.delivery(sent.id);
    const before = await pageOf(row.id);
    await admin.retry({ ...as, ...coordinates(before), duplicateRiskAcknowledged: true });
    await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
    await o.drain();
    assert.match((await o.delivery(sent.id)).stateReason ?? "", /feishu_pending_review:mentions_changed/u);
    return { before, latest: await pageOf(row.id) };
  };

  // Retry first from the latest page, then the other admin's skip from the same page: the skip is refused.
  const a = await refusedHead("@张三 first");
  assert.equal(a.latest.retryRequested, false);
  assert.deepEqual(await decisionsOn(a.latest.deliveryId), [["retry_in_place", true]], "the refused retry is used up, with no attempt");
  await admin.retry({ ...as, ...coordinates(a.latest), duplicateRiskAcknowledged: true });
  assert.equal((await pageOf(a.latest.deliveryId)).retryRequested, true, "a new retry, not the refused one again");
  await assert.rejects(admin.skip({ ...asOther, ...coordinates(a.latest), dataLossAcknowledged: true }), stateChanged);
  // The page from before the refusal reads back its own (refused) retry: no new decision.
  await admin.retry({ ...as, ...coordinates(a.before), duplicateRiskAcknowledged: true });
  assert.equal((await decisionsOn(a.latest.deliveryId)).length, 2);
  await clearHead(db, (await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, a.latest.deliveryId)))[0]!);

  // Skip first from the latest page, then the other admin's retry: the retry is refused, and the queue moves on.
  const b = await refusedHead("@张三 second");
  await admin.skip({ ...as, ...coordinates(b.latest), dataLossAcknowledged: true });
  await assert.rejects(admin.retry({ ...asOther, ...coordinates(b.latest), duplicateRiskAcknowledged: true }), stateChanged);
  const next = await o.send("after the skip");
  o.h.advance(11 * 60_000);
  await o.drain();
  assert.equal((await o.delivery(next.id)).state, "accepted");

  // A passing block (the pair paused) is not a refusal: the person's retry waits and is used once the pair is back.
  await db.update(externalAddressabilityProjections).set({ state: "active" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
  fake.injectFault("send", { kind: "disconnect_after" });
  const c = await o.send("plain, answer lost");
  await o.drain();
  const cRow = await o.delivery(c.id);
  await admin.retry({ ...as, ...coordinates(await pageOf(cRow.id)), duplicateRiskAcknowledged: true });
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, o.h.bindingId));
  const sends = o.sends().length;
  await o.drain();
  assert.equal(o.sends().length, sends);
  assert.deepEqual(await decisionsOn(cRow.id), [["retry_in_place", false]], "still waiting");
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.id, o.h.bindingId));
  o.h.advance(11 * 60_000);
  await o.drain();
  assert.equal(o.sends().length, sends + 1, "resent once");
  assert.deepEqual(await decisionsOn(cRow.id), [["retry_in_place", true]]);
});

test("peng #17905: a replica that lost the head to another (lease taken over) never uses up a retry a person asked for since; that retry is sent once the cause is gone", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { externalDeliveryOperatorDecisions } = await import("../db/schema");
  let armed = false;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  // Replica A stalls as its resend starts its checks, holding the head.
  const o = await outbound(seed, db, {
    beforeResendChecks: async () => {
      if (!armed) return;
      armed = false;
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    },
  });
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const coordinates = (issue: Awaited<ReturnType<typeof admin.list>>["deliveries"][number]) => ({
    deliveryId: issue.deliveryId, bindingId: issue.bindingId, bindingEpoch: issue.bindingEpoch, expectedProviderAttempts: issue.providerAttempts,
    expectedLeaseGeneration: issue.leaseGeneration, expectedKind: issue.kind,
  });
  const ids = await members(o, db, [ZHANG]);
  const zhang = ids.get(ZHANG.openId)!;
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("@张三 hi", { mentions: [{ id: zhang, name: "张三" }] });
  await o.drain();
  const headId = (await o.delivery(sent.id)).id;
  const pageOf = async () => (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === headId)!;
  const decisions = async () => (await db.select().from(externalDeliveryOperatorDecisions)
    .where(eq(externalDeliveryOperatorDecisions.deliveryId, headId)).orderBy(externalDeliveryOperatorDecisions.createdAt));
  await admin.retry({ ...as, ...coordinates(await pageOf()), duplicateRiskAcknowledged: true });
  armed = true;
  const replicaA = o.runtime.runOnce();
  await inside;
  // The member leaves; A's lease runs out and replica B takes the head over and refuses the first retry.
  await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
  o.h.advance(61_000);
  const replicaB = createFeishuBridgeOutboundRuntime({
    db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: o.h.runtime.tokens,
    reconciliationKey: "feishu-outbound-test", now: o.h.now, manualTicks: true,
  });
  // Not started: replica A already admits messages in this process; B only works the queue.
  runtimes.push(replicaB);
  await replicaB.runOnce();
  const [first] = await decisions();
  assert.ok(first!.consumedAt, "B used up the first retry");
  // A person asks again from the latest page; then A comes back and refuses with its old claim: nothing changes.
  const latest = await pageOf();
  assert.equal(latest.retryRequested, false);
  await admin.retry({ ...as, ...coordinates(latest), duplicateRiskAcknowledged: true });
  release();
  await replicaA;
  const [, second] = await decisions();
  assert.ok(second && second.consumedAt === null, "the second retry is still the person's");
  assert.equal((await pageOf()).retryRequested, true);
  // The member is back and the wait is over: the second retry resends the message once.
  await db.update(externalAddressabilityProjections).set({ state: "active" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
  const sends = o.sends().length;
  o.h.advance(11 * 60_000);
  await replicaB.runOnce();
  await o.drain();
  assert.equal(o.sends().length, sends + 1, "resent once");
  assert.ok((await decisions())[1]!.consumedAt, "used by its attempt");
});

for (const stage of ["prepare", "request record"] as const) {
  test(`peng #17905: with auto-reconcile on, a person's resend refused at ${stage} hands the head back for review in the same step: a replica taking over sends nothing without a new decision`, async ({ seed, db }) => {
    const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
    const { externalDeliveryOperatorDecisions } = await import("../db/schema");
    let zhang = "";
    let removeOnPrepare = false;
    const o = await outbound(seed, db, {
      // The member leaves between preparation and the attempt's request record (the second refusal point).
      afterPrepare: async () => {
        if (!removeOnPrepare) return;
        removeOnPrepare = false;
        await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
      },
    });
    const admin = createFeishuDeliveryAdmin({ db });
    const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
    zhang = (await members(o, db, [ZHANG])).get(ZHANG.openId)!;
    await autoReconcile(db, false);
    fake.injectFault("send", { kind: "disconnect_after" });
    const sent = await o.send("@张三 hi", { mentions: [{ id: zhang, name: "张三" }] });
    await o.drain();
    const headId = (await o.delivery(sent.id)).id;
    const page = (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === headId)!;
    await admin.retry({
      ...as, deliveryId: page.deliveryId, bindingId: page.bindingId, bindingEpoch: page.bindingEpoch, expectedProviderAttempts: page.providerAttempts,
      expectedLeaseGeneration: page.leaseGeneration, expectedKind: page.kind, duplicateRiskAcknowledged: true,
    });
    await autoReconcile(db, true);
    if (stage === "prepare") {
      await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
    } else {
      removeOnPrepare = true;
    }
    const sends = o.sends().length;
    await o.runtime.runOnce();
    // One step: the retry used up with no attempt, and the head back for review with the reason, the lease released.
    const head = await o.delivery(sent.id);
    assert.notEqual(head.state, "dispatching");
    assert.equal(head.leaseOwner, null);
    assert.match(head.stateReason ?? "", /feishu_pending_review:mentions_changed/u);
    const [decision] = await db.select().from(externalDeliveryOperatorDecisions).where(eq(externalDeliveryOperatorDecisions.deliveryId, headId));
    assert.ok(decision!.consumedAt, "used up");
    // The member comes back; another replica, later, with auto-reconcile on: nothing goes out without a person.
    await db.update(externalAddressabilityProjections).set({ state: "active" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
    const later = await o.send("later");
    o.h.advance(61_000);
    const replicaB = createFeishuBridgeOutboundRuntime({
      db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: o.h.runtime.tokens,
      reconciliationKey: "feishu-outbound-test", now: o.h.now, manualTicks: true,
    });
    runtimes.push(replicaB);
    o.h.advance(11 * 60_000);
    for (let round = 0; round < 4; round += 1) await replicaB.runOnce();
    assert.equal(o.sends().length, sends, "no resend and nothing after it");
    assert.equal((await o.delivery(later.id)).state, "queued");
    assert.equal((await admin.list(as)).deliveries.find((issue) => issue.deliveryId === headId)?.retryRequested, false);
  });
}

test("peng, Tenny #17905: a refusal whose own lease ran out (nobody took over yet) changes nothing; the next claim refuses with its own generation", async ({ seed, db }) => {
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { externalDeliveryOperatorDecisions } = await import("../db/schema");
  let armed = false;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const o = await outbound(seed, db, {
    beforeResendChecks: async () => {
      if (!armed) return;
      armed = false;
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    },
  });
  const admin = createFeishuDeliveryAdmin({ db });
  const as = { serverId: o.h.serverId, requestingUserId: o.h.ownerId };
  const zhang = (await members(o, db, [ZHANG])).get(ZHANG.openId)!;
  fake.injectFault("send", { kind: "disconnect_after" });
  const sent = await o.send("@张三 hi", { mentions: [{ id: zhang, name: "张三" }] });
  await o.drain();
  const headId = (await o.delivery(sent.id)).id;
  const page = (await admin.list(as)).deliveries.find((issue) => issue.deliveryId === headId)!;
  await admin.retry({
    ...as, deliveryId: page.deliveryId, bindingId: page.bindingId, bindingEpoch: page.bindingEpoch, expectedProviderAttempts: page.providerAttempts,
    expectedLeaseGeneration: page.leaseGeneration, expectedKind: page.kind, duplicateRiskAcknowledged: true,
  });
  armed = true;
  const stalled = o.runtime.runOnce();
  await inside;
  const claimed = await o.delivery(sent.id);
  assert.equal(claimed.state, "dispatching");
  await db.update(externalAddressabilityProjections).set({ state: "removed" }).where(eq(externalAddressabilityProjections.projectionId, zhang));
  o.h.advance(61_000);
  release();
  await stalled;
  const [unchanged] = await db.select().from(externalDeliveryOperatorDecisions).where(eq(externalDeliveryOperatorDecisions.deliveryId, headId));
  assert.equal(unchanged!.consumedAt, null, "the expired claim used up nothing");
  const after = await o.delivery(sent.id);
  assert.deepEqual([after.state, after.leaseGeneration], ["dispatching", claimed.leaseGeneration], "and wrote nothing back");
  // The next claim (a new generation) refuses it properly.
  await o.runtime.runOnce();
  const [refused] = await db.select().from(externalDeliveryOperatorDecisions).where(eq(externalDeliveryOperatorDecisions.deliveryId, headId));
  assert.ok(refused!.consumedAt);
  assert.ok(refused!.consumedLeaseGeneration! > claimed.leaseGeneration);
  const head = await o.delivery(sent.id);
  assert.notEqual(head.state, "dispatching");
  assert.match(head.stateReason ?? "", /feishu_pending_review:mentions_changed/u);
});

// F7 (#botiverse-raft-IM-bridge:#80): support's read-only health check reports what the card and the channel show,
// counts F5b's problems over every page without a person's identity, and carries no message text or Feishu id.
test("ops:feishu-bridge-health: connection, pairs with the members' outbound summary, problems by kind over every page, inbound by state; no text or Feishu id", async ({ seed, db }) => {
  const { readFeishuBridgeHealth } = await import("./feishuBridgeHealth");
  const { createFeishuDeliveryAdmin } = await import("./feishuBridgeDeliveryAdmin");
  const { describeFeishuBridgeHealthFailure, feishuBridgeHealthDatabaseUrl, parseFeishuBridgeHealthArgs } = await import("../../scripts/feishu-bridge-health");
  const o = await outbound(seed, db);
  fake.injectFault("send", { kind: "disconnect_after" });
  const lost = await o.send("a secret plan, answer lost");
  await o.drain();
  const row = await o.delivery(lost.id);
  const report = await readFeishuBridgeHealth(db, o.h.serverId, new Date());
  assert.equal(report.connections.length, 1);
  assert.deepEqual([report.connections[0]!.registrationState, report.connections[0]!.installState], ["active", "active"]);
  assert.equal(report.pairs.length, 1);
  assert.equal(report.pairs[0]!.state, "active");
  assert.deepEqual(report.pairs[0]!.outbound?.status, "stalled");
  assert.deepEqual(report.deliveryIssues, { awaiting_authorization: 0, outcome_unknown: 1, failed: 0 });
  const text = JSON.stringify(report);
  for (const hidden of ["a secret plan", CHAT, row.id]) assert.ok(!text.includes(hidden), `no ${hidden}`);
  // The count walks every page, as the list does (one problem per page here, with empty pages between).
  const paged = await createFeishuDeliveryAdmin({ db, pageSize: 1 }).countIssues(o.h.serverId);
  assert.deepEqual(paged, report.deliveryIssues);
  // A disconnected connection keeps its history in the report, but no callback proof (peng #80).
  const { externalAppIngressEndpoints } = await import("../db/schema");
  await db.update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() }).where(eq(externalAppIngressEndpoints.registrationId, o.h.registrationId));
  assert.ok((await readFeishuBridgeHealth(db, o.h.serverId, new Date())).connections[0]!.callbackVerifiedAt, "verified while connected");
  await o.h.runtime.controlPlane.disconnect({
    serverId: o.h.serverId, requestingUserId: o.h.ownerId,
    expectedRegistrationId: o.h.registrationId, expectedConnectionEpoch: report.connections[0]!.connectionEpoch!,
  });
  const gone = (await readFeishuBridgeHealth(db, o.h.serverId, new Date())).connections[0]!;
  assert.notEqual(gone.registrationState, "active");
  assert.equal(gone.callbackVerifiedAt, null);
  // Connected again: the report shows the current install, as the card does, not the revoked one (peng #80).
  const { fakeAppCredentials } = await import("../test/feishuBridgeFixture");
  const { response } = await o.h.runtime.controlPlane.connect({ serverId: o.h.serverId, requestingUserId: o.h.ownerId, request: { ...fakeAppCredentials(fake) } });
  const again = (await readFeishuBridgeHealth(db, o.h.serverId, new Date())).connections.find((c) => c.registrationId === response.connection!.registrationId)!;
  assert.deepEqual([again.registrationState, again.installState, again.connectionEpoch], ["active", "active", response.connection!.connectionEpoch]);
  // An older install of the registration, revoked, with a higher epoch (a reconnect may start a new install at epoch 1):
  // still the current one is reported.
  const { externalAppInstalls } = await import("../db/schema");
  const [current] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.id, again.installId!));
  const { id: _id, ...rest } = current!;
  await db.insert(externalAppInstalls).values({
    ...rest, state: "revoked", stateReason: "manager_unbound_workspace", disconnectedAt: new Date(), connectionEpoch: current!.connectionEpoch + 5,
    createdAt: new Date(current!.createdAt.getTime() - 60_000),
    providerAuthorityId: `${current!.providerAuthorityId}-old`,
  });
  const withHistory = (await readFeishuBridgeHealth(db, o.h.serverId, new Date())).connections.find((c) => c.registrationId === again.registrationId)!;
  assert.deepEqual([withHistory.installId, withHistory.installState], [again.installId, "active"]);
  assert.ok(!JSON.stringify(await readFeishuBridgeHealth(db, o.h.serverId, new Date())).includes(fakeAppCredentials(fake).appId), "no Feishu App ID");
  assert.deepEqual(parseFeishuBridgeHealthArgs(["--server", o.h.serverId]), { serverId: o.h.serverId });
  assert.throws(() => parseFeishuBridgeHealthArgs(["--server", "nope"]));
  // Only a PostgreSQL server, refused before anything connects: a pglite:// directory is never created (peng #80).
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pgliteDir = join(mkdtempSync(join(tmpdir(), "feishu-health-")), "db");
  assert.throws(() => feishuBridgeHealthDatabaseUrl(`pglite://${pgliteDir}`), /postgres/u);
  assert.throws(() => feishuBridgeHealthDatabaseUrl(undefined));
  assert.equal(existsSync(pgliteDir), false);
  assert.equal(feishuBridgeHealthDatabaseUrl("postgres://reader@replica:5432/raft"), "postgres://reader@replica:5432/raft");
  // Failures never print an error's message: a database error's carries the SQL and its bound parameters (peng #80).
  const queryError = Object.assign(new Error(`Failed query: select * from external_channel_bindings where provider_conversation_id = $1
params: ${CHAT},tenant-key-secret`), { cause: Object.assign(new Error("permission denied for table external_channel_bindings"), { code: "42501" }) });
  const described = describeFeishuBridgeHealthFailure(queryError);
  assert.match(described, /SQLSTATE 42501/u);
  for (const hidden of [CHAT, "tenant-key-secret", "select", "external_channel_bindings"]) assert.ok(!described.includes(hidden), `no ${hidden}`);
  assert.match(describeFeishuBridgeHealthFailure(new Error(`connect ECONNREFUSED ${CHAT}`)), /^unexpected Error: /u);
  assert.ok(!describeFeishuBridgeHealthFailure(new Error(`boom ${CHAT}`)).includes(CHAT));
  // The real command, both streams: an unreachable server prints one bounded line, nothing of the URL, no JSON.
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", "scripts/feishu-bridge-health.ts", "--server", o.h.serverId], {
    cwd: new URL("../..", import.meta.url).pathname,
    env: { ...process.env, DATABASE_URL: "postgres://reader:pw-secret-123@127.0.0.1:1/raft", PG_MAX_CONNECTIONS: "2", PG_POOL_PREWARM: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /\[FEISHU_HEALTH_FAILED\] unexpected Error: check DATABASE_URL/u);
  for (const hidden of ["pw-secret-123", "reader", "127.0.0.1"]) assert.ok(!run.stderr.includes(hidden), `stderr has no ${hidden}`);
});
