// An open Artifact page kept up to date (live.ts, core's socket/objectWatch.ts):
// `object:watch` joins a real socket to the Artifact's rooms only when its
// person reads the Artifact now, and the real write paths ping those rooms
// after their commit, and nobody else.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  artifactLinkId,
  artifactWebPaths,
  asArtifactId,
  OBJECT_CHANGED_EVENT,
  OBJECT_UNWATCH_EVENT,
  OBJECT_WATCH_EVENT,
  objectWatchRoom,
  SOCKET_NOT_SERVER_MEMBER_ERROR,
  type ObjectChangedEvent,
  type ObjectWatchAck,
} from "@botiverse/raft-shared";
import { accessTokenForTest } from "../../test/integration/credentials";
import { createAgent } from "../../services/agentService";
import { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } from "../../services/agentCredentialService";
import { addAgent, addHuman, createChannel } from "../../services/channelService";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "../../services/featureFlagService";
import { createApiTest } from "../../test/integration/apiTest";
import type { createSeed } from "../../test/integration/seed";
import { __answerFlagForTests } from "../../services/deploymentAnsweredFlags";
import { __resetAgentObjectWorkingForTests, clearAgentWorkingObjects } from "../../services/agentObjectWorking";
import { __setArtifactR2StoreForTests, type ArtifactR2Store } from "./blobStore";

const requireWeb = createRequire(new URL("../../../../web/package.json", import.meta.url));
const { io: clientIo } = requireWeb("socket.io-client");
const test = createApiTest();

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "artifact-live-tests-hmac-secret-0123456789");
});
afterEach(() => {
  vi.unstubAllEnvs();
  __setArtifactR2StoreForTests(undefined);
  __resetAgentObjectWorkingForTests();
});

const label = () => randomUUID().slice(0, 8);

function memoryR2(): ArtifactR2Store {
  const objects = new Map<string, Buffer>();
  return {
    async put(key, bytes) { objects.set(key, bytes); },
    async delete(key) { objects.delete(key); },
    async read() { return null; },
    async presign() { return null; },
  };
}

type Who = { userId: string; token: string; serverId: string };

async function call(app: { baseUrl: string }, method: string, path: string, who: Who, body?: unknown) {
  const res = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${who.token}`, "X-Server-Id": who.serverId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

async function agentCall(app: { baseUrl: string }, method: string, path: string, apiKey: string, body?: unknown) {
  const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

/**
 * A server with private #room (owner, reader, agent A) whose Artifact `page`
 * agent A published; `other` is a member of the server, not of #room, so
 * can't see it.
 */
async function seedWorld(seed: ReturnType<typeof createSeed>, app: { baseUrl: string }) {
  const owner = await seed.human();
  const reader = await seed.human();
  const other = await seed.human();
  const server = await seed.server({ owner, members: [reader, other] });
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  const agentA = await createAgent(server.id, `live-a-${label()}`, { runtime: "claude", model: "sonnet" });
  const room = await createChannel(server.id, `room-${label()}`, undefined, "private");
  for (const human of [owner, reader]) await addHuman(room.id, human.id);
  await addAgent(room.id, agentA.id);
  __setArtifactR2StoreForTests(memoryR2());
  const keyA = (await mintAgentCredential({ agentId: agentA.id, scopes: ["read", "send"], name: `live-${label()}`, issuedVia: "computer", createdByUserId: null })).apiKey;
  const created = await agentCall(app, "POST", "/artifacts/push", keyA, { target: `#${room.name}`, title: "Plan", files: [{ path: "index.md", content: "# plan v1" }] });
  assert.equal(created.status, 201, created.text);
  const page = asArtifactId(created.body.artifact.id as string);
  const as = async (userId: string): Promise<Who> => ({ userId, token: await accessTokenForTest(userId), serverId: server.id });
  return { server, room, agentA, keyA, page, who: { owner: await as(owner.id), reader: await as(reader.id), other: await as(other.id) } };
}

const waitEvent = <T>(socket: any, event: string, timeoutMs = 4_000) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${event}`)), timeoutMs);
  socket.once(event, (value: T) => { clearTimeout(timer); resolve(value); });
});

const waitChangedPart = (socket: any, part: ObjectChangedEvent["part"], timeoutMs = 4_000, tag = "") => new Promise<ObjectChangedEvent>((resolve, reject) => {
  const timer = setTimeout(() => {
    socket.off(OBJECT_CHANGED_EVENT, onEvent);
    reject(new Error(`no ${OBJECT_CHANGED_EVENT} part=${part}${tag ? ` (${tag})` : ""}`));
  }, timeoutMs);
  const onEvent = (value: ObjectChangedEvent) => {
    if (value?.part !== part) return;
    clearTimeout(timer);
    socket.off(OBJECT_CHANGED_EVENT, onEvent);
    resolve(value);
  };
  socket.on(OBJECT_CHANGED_EVENT, onEvent);
});

/** A connected socket of `who`'s, its rooms set up. */
async function connect(app: { baseUrl: string }, who: Who) {
  const socket = clientIo(app.baseUrl, { auth: { token: who.token, serverId: who.serverId }, transports: ["websocket"], autoConnect: false });
  const ready = waitEvent(socket, "rooms:joined");
  socket.connect();
  await ready;
  return socket;
}

const watch = (socket: any, id: string) => new Promise<ObjectWatchAck>((resolve) => socket.emit(OBJECT_WATCH_EVENT, { kind: "artifact", id }, resolve));
const roomsOf = (app: { io: any }, socket: any): Set<string> => app.io.sockets.sockets.get(socket.id)!.rooms;

test("object:watch joins nothing for a person who can't see the Artifact, and only that Artifact's rooms for one who can", async ({ app, seed }) => {
  const world = await seedWorld(seed, app);
  const outsider = await connect(app, world.who.other);
  const reader = await connect(app, world.who.reader);
  try {
    assert.deepEqual(await watch(outsider, world.page), { ok: false, code: "not_visible" });
    assert.ok(![...roomsOf(app, outsider)].some((room) => room.startsWith("object-watch:")), "no room joined");

    assert.deepEqual(await watch(reader, world.page), { ok: true, id: world.page, parts: ["comments", "version", "working", "followers"] });
    assert.ok(roomsOf(app, reader).has(objectWatchRoom("artifact", world.page, "comments")));
    assert.ok(roomsOf(app, reader).has(objectWatchRoom("artifact", world.page, "version")));
    assert.ok(roomsOf(app, reader).has(objectWatchRoom("artifact", world.page, "working")));
    // The short id (links' form) names the same Artifact: the ack answers its own id.
    assert.deepEqual(await watch(reader, artifactLinkId(world.page)), { ok: true, id: world.page, parts: ["comments", "version", "working", "followers"] });
    // Malformed, an unknown kind and an id that names nothing: refused alike, nothing joined.
    assert.deepEqual(await new Promise((resolve) => outsider.emit(OBJECT_WATCH_EVENT, { kind: "artifact" }, resolve)), { ok: false, code: "invalid" });
    assert.deepEqual(await new Promise((resolve) => outsider.emit(OBJECT_WATCH_EVENT, { kind: "nope", id: world.page }, resolve)), { ok: false, code: "not_visible" });
    assert.deepEqual(await watch(outsider, `pt_${randomUUID()}`), { ok: false, code: "not_visible" });
    assert.ok(![...roomsOf(app, outsider)].some((room) => room.startsWith("object-watch:")));
  } finally {
    outsider.disconnect();
    reader.disconnect();
  }
});

test("a comment's commit pings the Artifact's watchers with object:changed, never a socket that was refused; unwatch stops it", async ({ app, seed }) => {
  const world = await seedWorld(seed, app);
  const outsider = await connect(app, world.who.other);
  const reader = await connect(app, world.who.reader);
  try {
    assert.equal((await watch(outsider, world.page)).ok, false);
    assert.equal((await watch(reader, world.page)).ok, true);

    const outsiderHeard = assert.rejects(waitEvent(outsider, OBJECT_CHANGED_EVENT, 1_000), /no object:changed/);
    const pinged = waitChangedPart(reader, "comments", 4_000, "owner-comment");
    const posted = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "looks good" }], version: 1, target: { scope: "artifact" }, replyTo: null });
    assert.equal(posted.status, 201, posted.text);
    // Content-free: which Artifact and which part, nothing of the comment.
    assert.deepEqual(await pinged, { kind: "artifact", id: world.page, part: "comments" });
    await outsiderHeard;

    // An agent's comment (the agent API's path) pings too. Read first: a comment on the whole Artifact is held for others' unseen ones.
    assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    const agentPinged = waitChangedPart(reader, "comments", 4_000, "agent-comment");
    const said = await agentCall(app, "POST", `/artifacts/${world.page}/comments`, world.keyA, { body: "noted" });
    assert.equal(said.status, 201, said.text);
    assert.deepEqual(await agentPinged, { kind: "artifact", id: world.page, part: "comments" });

    // A new version: `version` (read first, as the hold asks).
    assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    const versioned = waitChangedPart(reader, "version");
    const pushed = await agentCall(app, "POST", "/artifacts/push", world.keyA, { artifact: world.page, base: 1, files: [{ path: "index.md", content: "# plan v2" }] });
    assert.equal(pushed.status, 201, pushed.text);
    assert.deepEqual(await versioned, { kind: "artifact", id: world.page, part: "version" });

    // Unwatched: nothing more.
    reader.emit(OBJECT_UNWATCH_EVENT, { kind: "artifact", id: world.page });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(![...roomsOf(app, reader)].some((room) => room.startsWith("object-watch:")), "unwatch leaves the rooms");
    const silent = assert.rejects(waitEvent(reader, OBJECT_CHANGED_EVENT, 1_000), /no object:changed/);
    assert.equal((await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "again" }], version: 1, target: { scope: "artifact" }, replyTo: null })).status, 201);
    await silent;
  } finally {
    outsider.disconnect();
    reader.disconnect();
  }
});

test("deleting the Artifact takes every socket out of its rooms", async ({ app, seed }) => {
  const world = await seedWorld(seed, app);
  const reader = await connect(app, world.who.reader);
  try {
    assert.equal((await watch(reader, world.page)).ok, true);
    const deleted = await call(app, "DELETE", artifactWebPaths.artifact(world.page), world.who.owner);
    assert.equal(deleted.status, 204, deleted.text);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(![...roomsOf(app, reader)].some((room) => room.startsWith("object-watch:")));
    // And watching it again is refused: it can't be read.
    assert.deepEqual(await watch(reader, world.page), { ok: false, code: "not_visible" });
  } finally {
    reader.disconnect();
  }
});

// Losing the Artifact with a membership: core's revokeSocketAccess closes the
// person's sockets after the removal's commit, and the rooms go with them
// (socket/objectWatch.ts); no watch outlives the removal.
for (const removal of ["channel", "server"] as const) {
  test(`removing a watcher from the Artifact's ${removal} closes their socket, rooms and all; they hear nothing more`, async ({ app, seed }) => {
    const world = await seedWorld(seed, app);
    const owner = await connect(app, world.who.owner);
    const reader = await connect(app, world.who.reader);
    // The reader's socket would reconnect by itself; asserted below on a socket of its own.
    reader.io.reconnection(false);
    let again: any = null;
    try {
      assert.equal((await watch(owner, world.page)).ok, true);
      assert.equal((await watch(reader, world.page)).ok, true);
      const readerSocketId = reader.id as string;
      assert.ok(roomsOf(app, reader).has(objectWatchRoom("artifact", world.page, "comments")));

      const closed = waitEvent(reader, "disconnect");
      const path = removal === "channel"
        ? `/api/channels/${world.room.id}/members/user/${world.who.reader.userId}`
        : `/api/servers/${world.server.id}/members/${world.who.reader.userId}`;
      const removed = await call(app, "DELETE", path, world.who.owner);
      assert.equal(removed.status, 200, removed.text);
      await closed;
      assert.equal(app.io.sockets.sockets.get(readerSocketId), undefined, "the watching socket is gone, and its rooms with it");
      assert.equal(app.io.sockets.adapter.rooms.get(objectWatchRoom("artifact", world.page, "comments"))?.has(readerSocketId) ?? false, false);

      // A comment after: the owner still hears it.
      const pinged = waitChangedPart(owner, "comments");
      const posted = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "after the removal" }], version: 1, target: { scope: "artifact" }, replyTo: null });
      assert.equal(posted.status, 201, posted.text);
      assert.deepEqual(await pinged, { kind: "artifact", id: world.page, part: "comments" });

      if (removal === "channel") {
        // Connected again (still a member of the server): watching it again is refused.
        again = await connect(app, world.who.reader);
        assert.deepEqual(await watch(again, world.page), { ok: false, code: "not_visible" });
        assert.ok(![...roomsOf(app, again)].some((room) => room.startsWith("object-watch:")));
      } else {
        // Not a member of the server any more: no socket for it at all.
        again = clientIo(app.baseUrl, { auth: { token: world.who.reader.token, serverId: world.server.id }, transports: ["websocket"], autoConnect: false, reconnection: false });
        const refused = waitEvent<Error>(again, "connect_error");
        again.connect();
        assert.equal((await refused).message, SOCKET_NOT_SERVER_MEMBER_ERROR);
      }
    } finally {
      owner.disconnect();
      reader.disconnect();
      again?.disconnect();
    }
  });
}

test("commenting marks online author agent working in presence, clears on reply/publish/turn-end, stays hidden from public-Artifact outsiders, and never marks offline/blocked or fast-reply agents (#proj-mobile:#377)", async ({ app, seed }) => {
  const world = await seedWorld(seed, app);
  const foreignUser = await seed.human();
  const foreignServer = await seed.server({ owner: foreignUser });
  const outsiderWho: Who = { userId: foreignUser.id, token: await accessTokenForTest(foreignUser.id), serverId: foreignServer.id };
  const orchestrator = app.app.get("agentOrchestrator") as { deliverMessage: (...args: unknown[]) => Promise<unknown> };

  // Make the Artifact public so foreignUser can view it as an outsider (version only, no comments/working).
  const widened = await call(app, "POST", artifactWebPaths.home(world.page), world.who.owner, { to: "public" });
  assert.equal(widened.status, 200, widened.text);

  const reader = await connect(app, world.who.reader);
  const outsider = await connect(app, outsiderWho);
  try {
    assert.deepEqual(await watch(reader, world.page), { ok: true, id: world.page, parts: ["comments", "version", "working", "followers"] });
    assert.deepEqual(await watch(outsider, world.page), { ok: true, id: world.page, parts: ["version"] });

    // 1. Offline / stopped / version-refused / held / external-inbox author agent -> NOT marked and NO working ping.
    for (const undelivered of [
      { status: "dropped", reason: "wake_failed" },
      { status: "dropped", reason: "wake_suppressed" },
      { status: "queued", reason: "delivery_held_inbox" },
      { status: "queued", reason: "external_inbox" },
    ]) {
      orchestrator.deliverMessage = async () => undelivered;
      const noWorkingPing = assert.rejects(waitChangedPart(reader, "working", 400), /no object:changed part=working/);
      const commentPing = waitChangedPart(reader, "comments", 4_000, `offline-${undelivered.reason}`);
      const cOffline = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: `ping while ${undelivered.reason}` }], version: 1, target: { scope: "artifact" }, replyTo: null });
      assert.equal(cOffline.status, 201, cOffline.text);
      await commentPing;
      await noWorkingPing;
      const offlinePresence = await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader);
      assert.equal(offlinePresence.status, 200, offlinePresence.text);
      assert.equal(offlinePresence.body.agentWorking, undefined);
      // Clear unread notice state by having agentA read comments before next attempt.
      assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    }

    // 2. Online author agent (wake_accepted) -> working ping & insider presence carries agentWorking; outsider stays isolated.
    orchestrator.deliverMessage = async () => ({ status: "queued", reason: "wake_accepted" });
    const outsiderSilent = assert.rejects(waitChangedPart(outsider, "working", 600), /no object:changed part=working/);
    const workingOn = waitChangedPart(reader, "working", 4_000, "online-working-on");
    const c1 = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "tighten intro" }], version: 1, target: { scope: "artifact" }, replyTo: null });
    assert.equal(c1.status, 201, c1.text);
    assert.deepEqual(await workingOn, { kind: "artifact", id: world.page, part: "working" });
    await outsiderSilent;

    const insiderPresence = await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader);
    assert.equal(insiderPresence.status, 200, insiderPresence.text);
    assert.equal(typeof insiderPresence.body.agentWorking?.since, "string");
    assert.equal(typeof insiderPresence.body.agentWorking?.expiresAt, "string");
    assert.ok(Date.parse(insiderPresence.body.agentWorking.expiresAt) > Date.parse(insiderPresence.body.agentWorking.since));

    // Outsider reading presence on the public Artifact never sees agentWorking.
    const outsiderPresence = await call(app, "GET", artifactWebPaths.presence(world.page), outsiderWho);
    assert.equal(outsiderPresence.status, 200, outsiderPresence.text);
    assert.equal(outsiderPresence.body.agentWorking, undefined);

    // 3. Author agent replies -> clears working and pings watchers.
    assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    const workingOffReply = waitChangedPart(reader, "working", 4_000, "reply-clear");
    const reply = await agentCall(app, "POST", `/artifacts/${world.page}/comments`, world.keyA, { body: "on it" });
    assert.equal(reply.status, 201, reply.text);
    assert.deepEqual(await workingOffReply, { kind: "artifact", id: world.page, part: "working" });
    assert.equal((await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader)).body.agentWorking, undefined);

    // 4. Author agent publishes v2 -> clears working and pings watchers.
    const workingBeforePublish = waitChangedPart(reader, "working", 4_000, "pre-publish-on");
    const c2 = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "ship v2" }], version: 1, target: { scope: "artifact" }, replyTo: null });
    assert.equal(c2.status, 201, c2.text);
    await workingBeforePublish;

    assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    const workingOffPublish = waitChangedPart(reader, "working", 4_000, "publish-clear");
    const pushed = await agentCall(app, "POST", "/artifacts/push", world.keyA, { artifact: world.page, base: 1, files: [{ path: "index.md", content: "# plan v2" }] });
    assert.equal(pushed.status, 201, pushed.text);
    assert.deepEqual(await workingOffPublish, { kind: "artifact", id: world.page, part: "working" });
    const afterPublish = await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader);
    assert.equal(afterPublish.body.agentWorking, undefined);

    // 5. Agent turn ending clears working and pings watchers.
    const workingAgain = waitChangedPart(reader, "working", 4_000, "turn-end-on");
    const c3 = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "one more tweak" }], version: 2, target: { scope: "artifact" }, replyTo: null });
    assert.equal(c3.status, 201, c3.text);
    await workingAgain;
    const workingOffTurn = waitChangedPart(reader, "working", 4_000, "turn-end-clear");
    assert.equal(await clearAgentWorkingObjects(world.agentA.id), 1);
    await workingOffTurn;
    const afterTurn = await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader);
    assert.equal(afterTurn.body.agentWorking, undefined);

    // 6. Fast-reply race: agent finishes/clears BEFORE deliverMessage resolves -> never hangs working.
    assert.equal((await agentCall(app, "GET", `/artifacts/${world.page}/comments`, world.keyA)).status, 200);
    orchestrator.deliverMessage = async () => {
      await clearAgentWorkingObjects(world.agentA.id);
      return { status: "queued", reason: "direct_dispatch" };
    };
    const noStaleWorking = assert.rejects(waitChangedPart(reader, "working", 400), /no object:changed part=working/);
    const cFast = await call(app, "POST", artifactWebPaths.comments(world.page), world.who.owner, { body: [{ type: "text", text: "super fast reply" }], version: 2, target: { scope: "artifact" }, replyTo: null });
    assert.equal(cFast.status, 201, cFast.text);
    await noStaleWorking;
    assert.equal((await call(app, "GET", artifactWebPaths.presence(world.page), world.who.reader)).body.agentWorking, undefined);
  } finally {
    reader.disconnect();
    outsider.disconnect();
  }
});
