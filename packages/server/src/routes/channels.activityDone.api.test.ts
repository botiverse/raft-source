// #triage:#632: a person's Done / undone of an Activity row reaches their other
// devices as one `activity_done:updated` (shared ActivityDoneUpdatedEvent),
// after the write committed: two real sockets of one person, as two devices.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ACTIVITY_DONE_UPDATED_EVENT, type ActivityDoneUpdatedEvent } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { createMessage } from "../services/messageService";
import { findOrCreateUserDM } from "../services/channelService";
import { RECEIVER_STATE_PUSH_ENABLED_ENV } from "../services/receiverStatePushService";
import { seedThreadFixture, headers, channelDoneBody, threadDoneBody, type Fixtures } from "./channels.api.fixtures";

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { io: clientIo } = requireWeb("socket.io-client");
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Device = { socket: any; heard: ActivityDoneUpdatedEvent[]; next: () => Promise<ActivityDoneUpdatedEvent> };

async function device(baseUrl: string, f: Fixtures, token = f.ownerToken): Promise<Device> {
  const socket = clientIo(baseUrl, { auth: { token, serverId: f.serverId }, transports: ["websocket"], autoConnect: false });
  const heard: ActivityDoneUpdatedEvent[] = [];
  const waiting: Array<(event: ActivityDoneUpdatedEvent) => void> = [];
  socket.on(ACTIVITY_DONE_UPDATED_EVENT, (event: ActivityDoneUpdatedEvent) => {
    heard.push(event);
    waiting.shift()?.(event);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no rooms:joined")), 4_000);
    socket.once("rooms:joined", () => { clearTimeout(timer); resolve(); });
    socket.connect();
  });
  let taken = 0;
  const next = () => {
    const index = taken++;
    if (heard[index]) return Promise.resolve(heard[index]!);
    return new Promise<ActivityDoneUpdatedEvent>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${ACTIVITY_DONE_UPDATED_EVENT}`)), 4_000);
      waiting.push((event) => { clearTimeout(timer); resolve(event); });
    });
  };
  return { socket, heard, next };
}

async function post(baseUrl: string, f: Fixtures, path: string, body: unknown, token = f.ownerToken) {
  const response = await fetch(`${baseUrl}/api/channels/${path}`, { method: "POST", headers: headers(token, f.serverId), body: JSON.stringify(body) });
  assert.equal(response.status, 200, await response.clone().text());
}

async function listedIds(baseUrl: string, f: Fixtures, ids: string[]): Promise<string[]> {
  const response = await fetch(`${baseUrl}/api/channels/inbox?ids=${ids.join(",")}`, { headers: headers(f.ownerToken, f.serverId) });
  const body = await response.json() as { items?: Array<{ channelId?: string; threadChannelId?: string }> };
  return (body.items ?? []).map((item) => item.threadChannelId ?? item.channelId!);
}

test("Done and undone of a channel and a thread row reach the person's other device, once each, after the commit", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  await createMessage(f.parentChannelId, "user", f.memberBId, "for the owner");
  await createMessage(f.threadId, "user", f.memberBId, "a reply");
  const a = await device(app.baseUrl, f);
  const b = await device(app.baseUrl, f);
  const other = await device(app.baseUrl, f, f.memberBToken);
  try {
    const channelDone = await channelDoneBody(f.parentChannelId);
    // Read the row in the handler, as a device would: the Done is already visible.
    const afterCommit = b.next().then(async (event) => ({ event, listed: await listedIds(app.baseUrl, f, [f.parentChannelId]) }));
    await post(app.baseUrl, f, "inbox/done", channelDone);
    const channelSeen = await afterCommit;
    assert.deepEqual(channelSeen.event, { serverId: f.serverId, rowKind: "channel", rowId: f.parentChannelId, done: true, position: channelDone.throughActivitySeq });
    assert.deepEqual(channelSeen.listed, [], "the row is already Done when the event arrives");

    await post(app.baseUrl, f, "inbox/undone", { channelId: f.parentChannelId });
    assert.deepEqual(await b.next(), { serverId: f.serverId, rowKind: "channel", rowId: f.parentChannelId, done: false, position: null });
    assert.deepEqual(await listedIds(app.baseUrl, f, [f.parentChannelId]), [f.parentChannelId], "undone: the row reads back by id");

    const threadDone = await threadDoneBody(f.threadId);
    await post(app.baseUrl, f, "threads/done", threadDone);
    assert.deepEqual(await b.next(), { serverId: f.serverId, rowKind: "thread", rowId: f.threadId, done: true, position: threadDone.throughActivitySeq });
    await post(app.baseUrl, f, "threads/undone", { threadChannelId: f.threadId });
    assert.deepEqual(await b.next(), { serverId: f.serverId, rowKind: "thread", rowId: f.threadId, done: false, position: null });

    // The device that acted hears the same four (its handler must be a no-op there); nobody else hears any.
    assert.equal(a.heard.length, 4);
    assert.deepEqual(a.heard, b.heard);
    assert.deepEqual(other.heard, []);
  } finally {
    for (const d of [a, b, other]) d.socket.disconnect();
  }
});

test("a DM row is named dm; a Done refused sends nothing; the receiver-state switch silences it", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const dm = (await findOrCreateUserDM(f.serverId, f.ownerId, f.memberBId))!;
  await createMessage(dm.id, "user", f.memberBId, "hi");
  const b = await device(app.baseUrl, f);
  try {
    const body = await channelDoneBody(dm.id);
    // Past the latest message: 409, no event.
    const refused = await fetch(`${app.baseUrl}/api/channels/inbox/done`, {
      method: "POST",
      headers: headers(f.ownerToken, f.serverId),
      body: JSON.stringify({ ...body, throughActivitySeq: String(BigInt(body.throughActivitySeq) + 5n) }),
    });
    assert.equal(refused.status, 409);
    await post(app.baseUrl, f, "inbox/done", body);
    assert.deepEqual(await b.next(), { serverId: f.serverId, rowKind: "dm", rowId: dm.id, done: true, position: body.throughActivitySeq });
    assert.equal(b.heard.length, 1, "the refused Done sent nothing");

    process.env[RECEIVER_STATE_PUSH_ENABLED_ENV] = "false";
    await post(app.baseUrl, f, "inbox/undone", { channelId: dm.id });
    delete process.env[RECEIVER_STATE_PUSH_ENABLED_ENV];
    await post(app.baseUrl, f, "inbox/done", await channelDoneBody(dm.id));
    assert.deepEqual(await b.next(), { serverId: f.serverId, rowKind: "dm", rowId: dm.id, done: true, position: body.throughActivitySeq });
    assert.equal(b.heard.length, 2, "switched off, the undone sent nothing");
  } finally {
    delete process.env[RECEIVER_STATE_PUSH_ENABLED_ENV];
    b.socket.disconnect();
  }
});
