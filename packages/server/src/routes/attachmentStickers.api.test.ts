import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { SyncChange, SyncChangesResponse } from "@botiverse/raft-shared";
import { STICKER_LIMITS } from "@botiverse/raft-shared/src/attachmentPresentation";
import { attachmentObjectCharges, attachmentObjectHolds, attachmentObjects, attachments } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";

// #proj-mobile:#667: a message attachment link may be shown as a sticker
// (`attachmentPresentations` on send, `presentation` on every payload), and a
// sticker already stored can be sent again without uploading it
// (POST /api/attachments/:id/reuse).

const test = createApiTest();

type Client = { get(path: string): Promise<Response>; request(path: string, init: RequestInit): Promise<Response> };
type WireAttachment = { id: string; mimeType: string; width: number | null; height: number | null; presentation?: string };
type WireMessage = { id: string; attachments: WireAttachment[] };

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function image(format: "png" | "webp" | "jpeg", width: number, height: number, options: { noise?: boolean; lossless?: boolean } = {}): Promise<Buffer> {
  const channels = 4;
  const input = options.noise
    ? sharp(Buffer.from(Array.from({ length: width * height * channels }, () => Math.floor(Math.random() * 256))), { raw: { width, height, channels } })
    : sharp({ create: { width, height, channels, background: { r: 240, g: 80, b: 40, alpha: 0.5 } } });
  if (format === "png") return input.png().toBuffer();
  if (format === "webp") return input.webp(options.lossless ? { lossless: true } : { quality: 95 }).toBuffer();
  return input.jpeg().toBuffer();
}

async function upload(client: Client, channelId: string, bytes: Buffer, filename: string, type: string): Promise<string> {
  const form = new FormData();
  form.append("channelId", channelId);
  form.append("files", new Blob([new Uint8Array(bytes)], { type }), filename);
  const res = await client.request("/api/attachments/upload", { method: "POST", body: form });
  assert.equal(res.status, 200, await res.clone().text());
  const { attachments: [attachment] } = await res.json() as { attachments: Array<{ id: string }> };
  return attachment!.id;
}

async function send(client: Client, body: Record<string, unknown>): Promise<Response> {
  return client.request("/api/messages", json("POST", { content: "sticker", ...body }));
}

async function sentMessage(res: Response): Promise<WireMessage> {
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as WireMessage;
}

async function listed(client: Client, channelId: string, messageId: string): Promise<WireMessage> {
  const res = await client.get(`/api/messages/channel/${channelId}?limit=50`);
  assert.equal(res.status, 200, await res.clone().text());
  const { messages } = await res.json() as { messages: WireMessage[] };
  const message = messages.find((row) => row.id === messageId);
  assert.ok(message, "the message is listed");
  return message;
}

async function refusalCode(res: Response): Promise<{ status: number; code: string }> {
  const body = await res.json() as { code?: string };
  return { status: res.status, code: body.code ?? "" };
}

test("a sticker send is accepted, its size read from the file, and echoed in the send answer, the history and sync", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);

  const syncStart = await client.get("/api/sync/changes");
  assert.equal(syncStart.status, 200, await syncStart.clone().text());
  const { cursor } = await syncStart.json() as SyncChangesResponse;

  const stickerId = await upload(client, channel.id, await image("webp", 512, 384), "wave.webp", "image/webp");
  const photoId = await upload(client, channel.id, await image("png", 64, 64), "photo.png", "image/png");
  const message = await sentMessage(await send(client, {
    channelId: channel.id,
    attachmentIds: [stickerId, photoId],
    attachmentPresentations: { [stickerId]: "sticker" },
  }));
  const [sticker, photo] = message.attachments;
  assert.equal(sticker?.id, stickerId);
  assert.equal(sticker?.presentation, "sticker");
  assert.equal(sticker?.width, 512, "the long edge was read from the WebP header and stored");
  assert.equal(sticker?.height, 384);
  assert.equal(photo?.id, photoId);
  assert.equal("presentation" in photo!, false, "an ordinary attachment carries no presentation key");

  const history = await listed(client, channel.id, message.id);
  assert.equal(history.attachments[0]?.presentation, "sticker");
  assert.equal("presentation" in history.attachments[1]!, false);

  // A new message reaches sync as its conversation going stale (the client
  // then reads history, above); a changed one comes back as the full row.
  const reacted = await client.request(`/api/messages/${message.id}/reactions`, json("POST", { emoji: "👍" }));
  assert.equal(reacted.status, 200, await reacted.clone().text());
  const round = await client.get(`/api/sync/changes?since=${encodeURIComponent(cursor)}`);
  assert.equal(round.status, 200, await round.clone().text());
  const roundBody = await round.json() as SyncChangesResponse;
  const change = roundBody.changes
    .find((c): c is Extract<SyncChange, { entity: "message" }> => c.entity === "message" && c.id === message.id);
  assert.ok(change && change.op === "upsert", JSON.stringify(roundBody.changes).slice(0, 2000));
  const row = change.row as unknown as WireMessage;
  assert.equal(row.attachments[0]?.presentation, "sticker");
  assert.equal("presentation" in row.attachments[1]!, false);

  const [stored] = await db.select({ presentation: attachments.presentation }).from(attachments).where(eq(attachments.id, stickerId));
  assert.equal(stored?.presentation, "sticker");
});

test("a send without attachmentPresentations is unchanged: no presentation anywhere, image sizes left as uploaded", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);
  const id = await upload(client, channel.id, await image("webp", 256, 256), "plain.webp", "image/webp");
  const message = await sentMessage(await send(client, { channelId: channel.id, attachmentIds: [id] }));
  assert.equal("presentation" in message.attachments[0]!, false);
  assert.equal("presentation" in (await listed(client, channel.id, message.id)).attachments[0]!, false);
  const [object] = await db.select({ width: attachmentObjects.width }).from(attachments)
    .innerJoin(attachmentObjects, eq(attachmentObjects.id, attachments.objectId)).where(eq(attachments.id, id));
  assert.equal(object?.width, null, "only a sticker send reads the header");
});

test("lossless and alpha WebP and PNG stickers are measured from their headers", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);
  for (const [bytes, name, type, width, height] of [
    [await image("webp", 300, 512, { lossless: true }), "lossless.webp", "image/webp", 300, 512],
    [await image("png", 512, 200), "wide.png", "image/png", 512, 200],
  ] as const) {
    const id = await upload(client, channel.id, bytes, name, type);
    const message = await sentMessage(await send(client, { channelId: channel.id, attachmentIds: [id], attachmentPresentations: { [id]: "sticker" } }));
    assert.deepEqual([message.attachments[0]?.width, message.attachments[0]?.height, message.attachments[0]?.presentation], [width, height, "sticker"], name);
  }
});

test("a sticker send refuses a non-image, a JPEG, an oversized file and a too-large image, and links nothing", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);

  const noisy = await image("png", 512, 512, { noise: true });
  assert.ok(noisy.length > STICKER_LIMITS.maxBytes, "the noise PNG is over the byte cap");
  const cases = [
    [await upload(client, channel.id, Buffer.from("not an image"), "note.txt", "text/plain"), "sticker_unsupported_type"],
    [await upload(client, channel.id, await image("jpeg", 128, 128), "photo.jpg", "image/jpeg"), "sticker_unsupported_type"],
    [await upload(client, channel.id, noisy, "big.png", "image/png"), "sticker_too_many_bytes"],
    [await upload(client, channel.id, await image("png", 600, 100), "banner.png", "image/png"), "sticker_dimensions_too_large"],
  ] as const;
  for (const [id, code] of cases) {
    const res = await send(client, { channelId: channel.id, attachmentIds: [id], attachmentPresentations: { [id]: "sticker" } });
    assert.deepEqual(await refusalCode(res), { status: 422, code }, code);
    const [row] = await db.select({ messageId: attachments.messageId }).from(attachments).where(eq(attachments.id, id));
    assert.equal(row?.messageId, null, "a refused send links nothing");
  }
  // The refused upload still sends as an ordinary attachment.
  const [banner] = cases[3];
  const ordinary = await sentMessage(await send(client, { channelId: channel.id, attachmentIds: [banner] }));
  assert.equal(ordinary.attachments[0]?.id, banner);
});

test("attachmentPresentations must name the send's own attachments with a known presentation", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);
  const id = await upload(client, channel.id, await image("png", 64, 64), "s.png", "image/png");
  for (const attachmentPresentations of [{ [randomUUID()]: "sticker" }, { [id]: "emoji" }, [id], "sticker"]) {
    const res = await send(client, { channelId: channel.id, attachmentIds: [id], attachmentPresentations });
    assert.deepEqual(await refusalCode(res), { status: 400, code: "invalid_request" }, JSON.stringify(attachmentPresentations));
  }
});

test("attachmentPresentations keys match attachment IDs case-insensitively, and the sticker rules still apply", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const client = http.as(owner, server);
  const stickerId = await upload(client, channel.id, await image("png", 128, 128), "s.png", "image/png");
  const sent = await sentMessage(await send(client, {
    channelId: channel.id,
    attachmentIds: [stickerId],
    attachmentPresentations: { [stickerId.toUpperCase()]: "sticker" },
  }));
  assert.equal(sent.attachments[0]?.presentation, "sticker", "an uppercase key marks the attachment");
  const jpegId = await upload(client, channel.id, await image("jpeg", 128, 128), "p.jpg", "image/jpeg");
  const refused = await send(client, {
    channelId: channel.id,
    attachmentIds: [jpegId],
    attachmentPresentations: { [jpegId.toUpperCase()]: "sticker" },
  });
  assert.deepEqual(await refusalCode(refused), { status: 422, code: "sticker_unsupported_type" }, "case never skips the rules");
});

async function sentSticker(client: Client, channelId: string): Promise<{ messageId: string; attachmentId: string }> {
  const id = await upload(client, channelId, await image("webp", 512, 512), "fav.webp", "image/webp");
  const message = await sentMessage(await send(client, { channelId, attachmentIds: [id], attachmentPresentations: { [id]: "sticker" } }));
  return { messageId: message.id, attachmentId: id };
}

async function reuse(client: Client, attachmentId: string, channelId: string, clientRequestId = randomUUID()): Promise<Response> {
  return client.request(`/api/attachments/${attachmentId}/reuse`, json("POST", { channelId, clientRequestId }));
}

test("reuse makes a new pending attachment on the same stored bytes, held and uncharged, sendable as a sticker", async ({ seed, db, http }) => {
  const author = await seed.human();
  const reader = await seed.human();
  const server = await seed.server({ owner: author, members: [reader] });
  const origin = await seed.channel({ server, members: [author, reader] });
  const elsewhere = await seed.channel({ server, members: [reader], visibility: "private" });
  const { attachmentId: sourceId } = await sentSticker(http.as(author, server), origin.id);
  const client = http.as(reader, server);

  const clientRequestId = randomUUID();
  const res = await reuse(client, sourceId, elsewhere.id, clientRequestId);
  assert.equal(res.status, 201, await res.clone().text());
  const { attachment } = await res.json() as { attachment: { id: string; filename: string; mimeType: string; sizeBytes: number } };
  assert.notEqual(attachment.id, sourceId);
  assert.equal(attachment.filename, "fav.webp");
  assert.equal(attachment.mimeType, "image/webp");

  const retry = await reuse(client, sourceId, elsewhere.id, clientRequestId);
  assert.equal(retry.status, 201);
  assert.equal((await retry.json() as { attachment: { id: string } }).attachment.id, attachment.id, "the same clientRequestId answers with the same attachment");
  assert.deepEqual(await refusalCode(await reuse(client, sourceId, origin.id, clientRequestId)), { status: 409, code: "UPLOAD_IDEMPOTENCY_CONFLICT" });

  const [source, copy] = await Promise.all([sourceId, attachment.id].map(async (id) =>
    (await db.select().from(attachments).where(eq(attachments.id, id)))[0]!));
  assert.equal(copy.objectId, source.objectId, "no new bytes: the same stored object");
  assert.equal(copy.channelId, elsewhere.id);
  assert.equal(copy.uploaderId, reader.id);
  assert.equal(copy.messageId, null);
  const charges = await db.select().from(attachmentObjectCharges).where(eq(attachmentObjectCharges.objectId, source.objectId));
  assert.equal(charges.length, 1, "no new quota charge");
  const pendingHold = await db.select().from(attachmentObjectHolds).where(and(
    eq(attachmentObjectHolds.objectId, source.objectId),
    eq(attachmentObjectHolds.holderId, attachment.id),
  ));
  assert.deepEqual(pendingHold.map((hold) => hold.holderType), ["upload_reservation"], "the pending reuse holds the bytes");

  const message = await sentMessage(await send(client, {
    channelId: elsewhere.id,
    attachmentIds: [attachment.id],
    attachmentPresentations: { [attachment.id]: "sticker" },
  }));
  assert.equal(message.attachments[0]?.id, attachment.id);
  assert.equal(message.attachments[0]?.presentation, "sticker");
  const holds = await db.select().from(attachmentObjectHolds).where(eq(attachmentObjectHolds.objectId, source.objectId));
  assert.deepEqual(
    holds.map((hold) => `${hold.holderType}:${hold.holderId}`).sort(),
    [`attachment:${sourceId}`, `attachment:${attachment.id}`].sort(),
    "each link holds the object: it is not collectable while either message keeps its sticker",
  );

  // The same bytes may also be sent as an ordinary image: the marker is per link.
  const again = await reuse(client, sourceId, elsewhere.id);
  const { attachment: plain } = await again.json() as { attachment: { id: string } };
  const ordinary = await sentMessage(await send(client, { channelId: elsewhere.id, attachmentIds: [plain.id] }));
  assert.equal("presentation" in ordinary.attachments[0]!, false);
});

test("reuse answers 404 for a source the caller cannot read now, naming nothing", async ({ seed, db, http }) => {
  const author = await seed.human();
  const outsider = await seed.human();
  const server = await seed.server({ owner: author, members: [outsider] });
  const secret = await seed.channel({ server, members: [author], visibility: "private" });
  const open = await seed.channel({ server, members: [author, outsider] });
  const target = await seed.channel({ server, members: [author, outsider] });
  const { attachmentId: privateId } = await sentSticker(http.as(author, server), secret.id);
  const { attachmentId: revokedId } = await sentSticker(http.as(author, server), open.id);
  await db.update(attachments).set({ revokedAt: new Date(), revokedById: author.id, revokedByType: "user", revokeReason: "test" })
    .where(eq(attachments.id, revokedId));
  const outsiderClient = http.as(outsider, server);

  const notFound = { status: 404, code: "ATTACHMENT_NOT_FOUND" };
  assert.deepEqual(await refusalCode(await reuse(outsiderClient, privateId, target.id)), notFound, "a private channel they are not in");
  assert.deepEqual(await refusalCode(await reuse(outsiderClient, revokedId, target.id)), notFound, "a revoked attachment");
  assert.deepEqual(await refusalCode(await reuse(outsiderClient, randomUUID(), target.id)), notFound, "no such attachment");

  // A private channel they left: readable before, not after. (A public
  // channel stays readable to every server member, as on the download route.)
  const left = await seed.channel({ server, members: [author, outsider], visibility: "private" });
  const { attachmentId: leftId } = await sentSticker(http.as(author, server), left.id);
  assert.equal((await reuse(outsiderClient, leftId, target.id)).status, 201, "valid-access witness");
  const leave = await outsiderClient.request(`/api/channels/${left.id}/leave`, { method: "POST" });
  assert.ok(leave.status < 300, await leave.clone().text());
  assert.deepEqual(await refusalCode(await reuse(outsiderClient, leftId, target.id)), notFound, "a channel they left");
});

test("reuse needs the upload route's right to post files in the target, and only takes stickers", async ({ seed, http }) => {
  const author = await seed.human();
  const reader = await seed.human();
  const server = await seed.server({ owner: author, members: [reader] });
  const shared = await seed.channel({ server, members: [author, reader] });
  const authorsOnly = await seed.channel({ server, members: [author], visibility: "private" });
  const archived = await seed.channel({ server, members: [author, reader], archivedAt: new Date() });
  const authorClient = http.as(author, server);
  const { attachmentId } = await sentSticker(authorClient, shared.id);
  const client = http.as(reader, server);

  const forbidden = { status: 403, code: "UPLOAD_FORBIDDEN" };
  assert.deepEqual(await refusalCode(await reuse(client, attachmentId, authorsOnly.id)), forbidden, "a private channel the caller is not in");
  assert.deepEqual(await refusalCode(await reuse(client, attachmentId, archived.id)), forbidden, "an archived channel");
  assert.deepEqual(await refusalCode(await reuse(client, attachmentId, randomUUID())), forbidden, "no such channel");

  const fileId = await upload(authorClient, shared.id, Buffer.from("a report"), "report.txt", "text/plain");
  await sentMessage(await send(authorClient, { channelId: shared.id, attachmentIds: [fileId] }));
  assert.deepEqual(await refusalCode(await reuse(client, fileId, shared.id)), { status: 422, code: "sticker_unsupported_type" }, "generic file reuse is out of scope");
  const bannerId = await upload(authorClient, shared.id, await image("png", 900, 300), "banner.png", "image/png");
  await sentMessage(await send(authorClient, { channelId: shared.id, attachmentIds: [bannerId] }));
  assert.deepEqual(await refusalCode(await reuse(client, bannerId, shared.id)), { status: 422, code: "sticker_dimensions_too_large" });

  for (const body of [{ channelId: shared.id }, { channelId: "nope", clientRequestId: randomUUID() }, { channelId: shared.id, clientRequestId: randomUUID(), extra: 1 }]) {
    const res = await client.request(`/api/attachments/${attachmentId}/reuse`, json("POST", body));
    assert.deepEqual(await refusalCode(res), { status: 400, code: "UPLOAD_INVALID_REQUEST" }, JSON.stringify(body));
  }
});

test("upload capabilities name the sticker limits, which is how a client tells a server that takes stickers", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const res = await http.as(owner, server).get("/api/attachments/upload-capabilities");
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { stickers?: unknown };
  assert.deepEqual(body.stickers, { maxBytes: 262_144, maxEdgePx: 512, mimeTypes: ["image/webp", "image/png"] });
});
