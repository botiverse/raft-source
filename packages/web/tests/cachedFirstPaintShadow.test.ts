/**
 * boot/cachedFirstPaint/shadow: Raft Desktop's cached first paint, step 0 (#proj-desktop:#72): encrypted write,
 * boot read + decrypt, report only; cleared with the person; never written from what it read.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { DesktopCachedFirstPaintBridge, DesktopCachedFirstPaintKey } from "@botiverse/raft-shared";
import { createCachedFirstPaint, CACHED_FIRST_PAINT_MAX_AUTH_AGE_MS } from "../src/boot/cachedFirstPaint/shadow";
import type { CachedBootTarget, CachedFirstPaintDeps, CachedPaintLateAttrs, LandedPage } from "../src/boot/cachedFirstPaint/shadow";
import type { CachedFirstPaintStore, CachedMessageRecord, CachedPrincipalRecord, CachedSegmentRecord } from "../src/boot/cachedFirstPaint/store";
import { useMessageStore } from "../src/store/messageStore";

const ENV = "https://api.raft.invalid";
const HOUR = 3_600_000;

function memoryStore() {
  const segments: CachedSegmentRecord[] = [];
  const messages: CachedMessageRecord[] = [];
  const principals: CachedPrincipalRecord[] = [];
  const calls: string[] = [];
  const sameServer = (a: { environmentId: string; serverId: string; principalId: string }, e: string, s: string, p: string) => a.environmentId === e && a.serverId === s && a.principalId === p;
  const removeWhere = <T>(list: T[], drop: (item: T) => boolean) => {
    for (let index = list.length - 1; index >= 0; index -= 1) if (drop(list[index]!)) list.splice(index, 1);
  };
  const store: CachedFirstPaintStore = {
    async exists() {
      return true;
    },
    async readPage(e, s, p) {
      calls.push("readPage");
      const segment = segments.find((x) => sameServer(x, e, s, p));
      return segment ? structuredClone({ segment, messages: messages.filter((x) => sameServer(x, e, s, p)) }) : null;
    },
    async replacePage(page) {
      calls.push("replacePage");
      const { environmentId: e, serverId: s, principalId: p } = page.segment;
      removeWhere(segments, (x) => sameServer(x, e, s, p));
      removeWhere(messages, (x) => sameServer(x, e, s, p));
      segments.push(structuredClone(page.segment));
      messages.push(...structuredClone(page.messages));
    },
    async authCheckedAt(e, p) {
      return principals.find((x) => x.environmentId === e && x.principalId === p)?.authCheckedAt ?? null;
    },
    async setAuthCheckedAt(record) {
      removeWhere(principals, (x) => x.environmentId === record.environmentId && x.principalId === record.principalId);
      principals.push({ ...record });
    },
    async listPrincipals() {
      const seen = new Map<string, { environmentId: string; principalId: string }>();
      for (const { environmentId, principalId } of [...segments, ...principals]) seen.set(`${environmentId} ${principalId}`, { environmentId, principalId });
      return [...seen.values()];
    },
    async deletePrincipal(p) {
      calls.push(`deletePrincipal:${p}`);
      removeWhere(segments, (x) => x.principalId === p);
      removeWhere(messages, (x) => x.principalId === p);
      removeWhere(principals, (x) => x.principalId === p);
    },
    async deleteSavedBefore(cutoff) {
      const old = segments.filter((x) => x.savedAt < cutoff);
      for (const segment of old) {
        removeWhere(segments, (x) => x === segment);
        removeWhere(messages, (x) => sameServer(x, segment.environmentId, segment.serverId, segment.principalId));
      }
    },
  };
  return { store, segments, messages, principals, calls };
}

/** Main's keys as the preload hands them over: fresh bytes on every ask. */
function fakeBridge(options: { enabled?: boolean; noKey?: boolean } = {}) {
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  const handedOut: Uint8Array<ArrayBuffer>[] = [];
  const destroyed: string[] = [];
  const bridge: DesktopCachedFirstPaintBridge = {
    enabled: options.enabled ?? true,
    async key(environmentId, principalId, create): Promise<DesktopCachedFirstPaintKey> {
      if (options.noKey) return { status: "no_key" };
      const name = `${environmentId}|${principalId}`;
      if (!keys.has(name)) {
        if (!create) return { status: "none" };
        keys.set(name, crypto.getRandomValues(new Uint8Array(32)));
      }
      const copy = new Uint8Array(keys.get(name)!);
      handedOut.push(copy);
      return { status: "ok", key: copy };
    },
    async destroyKey(environmentId, principalId) {
      destroyed.push(principalId);
      keys.delete(`${environmentId}|${principalId}`);
    },
  };
  return { bridge, keys, handedOut, destroyed };
}

interface World {
  now: number;
  confirmed: string | null;
  generations: Map<string, number>;
  timers: Array<() => void>;
}

function deps(store: CachedFirstPaintStore, bridge: DesktopCachedFirstPaintBridge | null, world: World): CachedFirstPaintDeps {
  return {
    store,
    bridge: () => bridge,
    environmentId: () => ENV,
    now: () => world.now,
    sinceNavigation: () => 420,
    userGeneration: (p) => world.generations.get(p) ?? 0,
    confirmedPerson: () => world.confirmed,
    serverConfirmed: () => true,
    setTimer: (run) => {
      world.timers.push(run);
      return world.timers.length;
    },
    clearTimer: () => {},
  };
}

function newWorld(): World {
  return { now: 1_000 * HOUR, confirmed: "u1", generations: new Map(), timers: [] };
}

function message(seq: number, extra: Record<string, unknown> = {}) {
  return { id: `m${seq}`, seq, channelId: "c1", senderType: "user", senderId: "u2", content: `secret body ${seq}`, createdAt: "2026-12-04T09:00:00.000Z", ...extra };
}

function landed(rows: unknown[], extra: Partial<LandedPage> = {}): LandedPage {
  return { serverId: "s1", principalId: "u1", scopeKind: "channel", scopeId: "c1", rows, hasMore: false, historyLimited: false, ...extra };
}

const target = (extra: Partial<CachedBootTarget> = {}) => async (): Promise<CachedBootTarget> => ({ principalId: "u1", tokenExpired: false, serverId: "s1", conversationId: "c1", ...extra });

/** A launch that saw the page and wrote it. */
async function writePage(store: CachedFirstPaintStore, bridge: DesktopCachedFirstPaintBridge, world: World, rows: unknown[]) {
  const writer = createCachedFirstPaint(deps(store, bridge, world));
  await writer.authChecked("u1");
  writer.pageLanded(landed(rows));
  await writer.flush();
  return writer;
}

test("encrypted at rest: rows hold no plaintext body, and the next boot decrypts them (shadow_ready, nothing shown)", async () => {
  const { store, messages, segments } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1), message(2, { bodyRevision: "2" })]);
  assert.equal(messages.length, 2);
  assert.equal(segments.length, 1);
  assert.deepEqual(
    { ...segments[0], savedAt: 0, verifiedAtMs: 0 },
    { environmentId: ENV, serverId: "s1", principalId: "u1", consumerId: "desktop.boot-first-paint.v1", scopeKind: "channel", scopeId: "c1", lowSeq: 1, highSeq: 2, reachesOldest: true, headAtVerify: true, verifiedAtMs: 0, source: "latest", savedAt: 0 },
  );
  for (const record of messages) {
    // The plain fields hold neither the body nor the sender. The ciphertext is
    // random bytes, so only the long body text is looked for in it: a short id
    // like "u2" turns up in random bytes now and then (#triage:#777).
    const { data, iv: _iv, ...plain } = record;
    const visible = JSON.stringify(plain);
    assert.ok(!visible.includes("secret body"), "the body is only in the ciphertext");
    assert.ok(!visible.includes("u2"), "so is the sender");
    assert.ok(!new TextDecoder().decode(data).includes("secret body"), "the ciphertext is not the plain body");
  }
  assert.deepEqual(messages.map((r) => [r.id, r.seq, r.bodyRevision]), [["m1", 1, null], ["m2", 2, "2"]]);

  world.now += 2 * HOUR;
  const reader = createCachedFirstPaint(deps(store, bridge, world));
  await reader.boot("conversation", target());
  reader.pageLanded(landed([message(1), message(2, { bodyRevision: "2" }), message(3)]));
  assert.deepEqual(reader.bootAttrs("latest"), {
    cached_paint: "shadow_ready",
    cached_paint_ms: 420,
    cached_age_bucket: "<1d",
    cached_diff: "appended",
    cached_start_ms: 420,
    cached_key_ms: 0,
    cached_read_ms: 0,
    cached_decrypt_ms: 0,
    cached_build_ms: 0,
    cached_rows: 2,
  });
});

test("the key is imported non-extractable and the bytes main handed over are zeroed", async () => {
  const { store } = memoryStore();
  const { bridge, handedOut } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1)]);
  assert.ok(handedOut.length > 0);
  for (const bytes of handedOut) assert.ok(bytes.every((byte) => byte === 0), "no raw key bytes left in the page");
  // What the module does with them, on its own: a non-extractable key cannot be read back.
  const { importCachedFirstPaintKey } = await import("../src/boot/cachedFirstPaint/crypto");
  const key = await importCachedFirstPaintKey(crypto.getRandomValues(new Uint8Array(32)));
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("raw", key));
});

test("a record moved under another conversation's or person's key columns does not decrypt (miss_decrypt)", async () => {
  const { store, messages } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1)]);
  messages[0]!.seq = 7;
  const reader = createCachedFirstPaint(deps(store, bridge, world));
  await reader.boot("conversation", target());
  assert.equal(reader.bootAttrs("latest").cached_paint, "miss_decrypt");
});

test("no OS encryption (safeStorage unavailable, Linux basic_text): skipped_no_key, and nothing is ever written", async () => {
  const { store, calls } = memoryStore();
  const { bridge } = fakeBridge({ noKey: true });
  const world = newWorld();
  const shadow = createCachedFirstPaint(deps(store, bridge, world));
  await shadow.boot("conversation", target());
  await shadow.authChecked("u1");
  shadow.pageLanded(landed([message(1)]));
  await shadow.flush();
  assert.equal(shadow.bootAttrs("latest").cached_paint, "skipped_no_key");
  assert.ok(!calls.includes("replacePage"));
});

test("forget (sign-out, 401, refresh refused, another person) deletes the rows and destroys the key; a read after it finds nothing", async () => {
  const { store, segments, messages, principals } = memoryStore();
  const fake = fakeBridge();
  const world = newWorld();
  const shadow = await writePage(store, fake.bridge, world, [message(1), message(2)]);
  assert.equal(messages.length, 2);
  world.generations.set("u1", 1);
  await shadow.forget("u1");
  assert.deepEqual([segments.length, messages.length, principals.length], [0, 0, 0], "rows, segment and auth record deleted");
  assert.deepEqual(fake.destroyed, ["u1"], "key destroyed");
  assert.equal(fake.keys.size, 0);
  const reader = createCachedFirstPaint(deps(store, fake.bridge, world));
  await reader.boot("conversation", target());
  assert.equal(reader.bootAttrs("latest").cached_paint, "miss_none");
});

test("forget drops a page that landed but was not written yet, and destroys the key even when the delete fails", async () => {
  const { store, calls } = memoryStore();
  const fake = fakeBridge();
  const world = newWorld();
  const shadow = createCachedFirstPaint(deps(store, fake.bridge, world));
  await shadow.authChecked("u1");
  shadow.pageLanded(landed([message(1)]));
  world.generations.set("u1", 1);
  await shadow.forget("u1");
  for (const run of world.timers.splice(0)) run();
  await shadow.flush();
  assert.ok(!calls.includes("replacePage"), "the waiting page is gone with the person");

  const failing = { ...store, deletePrincipal: async () => { throw new Error("IndexedDB gone"); } };
  const other = createCachedFirstPaint(deps(failing, fake.bridge, world));
  await other.forget("u1");
  assert.deepEqual(fake.destroyed, ["u1", "u1"]);
});

test("a forget during the boot discards what would have been shown (discarded_auth)", async () => {
  const { store } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1)]);
  const reader = createCachedFirstPaint(deps(store, bridge, world));
  await reader.boot("conversation", target());
  world.generations.set("u1", 1);
  await reader.forget("u1");
  assert.equal(reader.bootAttrs("latest").cached_paint, "discarded_auth");
});

test("never writes what it read: a boot that decrypted the page and saw no fresh page writes nothing", async () => {
  const { store, calls } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1), message(2)]);
  calls.length = 0;
  const reader = createCachedFirstPaint(deps(store, bridge, world));
  await reader.boot("conversation", target());
  await reader.authChecked("u1");
  for (const run of world.timers.splice(0)) run();
  await reader.flush();
  assert.equal(reader.bootAttrs("latest").cached_paint, "shadow_ready");
  assert.deepEqual(calls.filter((call) => call === "replacePage"), []);
});

test("a fresh page waits for /auth/me to confirm its person, then is written; another person's confirmation drops it", async () => {
  const { store, calls } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  world.confirmed = null;
  const shadow = createCachedFirstPaint(deps(store, bridge, world));
  shadow.pageLanded(landed([message(1)]));
  for (const run of world.timers.splice(0)) run();
  await shadow.flush();
  assert.ok(!calls.includes("replacePage"), "not before /auth/me");
  world.confirmed = "u1";
  await shadow.authChecked("u1");
  assert.ok(calls.includes("replacePage"));

  calls.length = 0;
  world.confirmed = "u9";
  shadow.pageLanded(landed([message(2)]));
  await shadow.flush();
  assert.ok(!calls.includes("replacePage"), "a page read for u1 never lands under u9");
});

test("a thread or unknown conversation kind is never written", async () => {
  const { store, calls } = memoryStore();
  const { bridge } = fakeBridge();
  const shadow = createCachedFirstPaint(deps(store, bridge, newWorld()));
  shadow.pageLanded(landed([message(1)], { scopeKind: null }));
  await shadow.flush();
  assert.ok(!calls.includes("replacePage"));
});

test("misses and skips: another conversation, stale auth, expired token, flag off, a link or remembered position", async () => {
  const { store } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1)]);
  const paintOf = async (landing: "conversation" | "link", t: Partial<CachedBootTarget>, b: DesktopCachedFirstPaintBridge | null = bridge, kind: "latest" | "remembered" = "latest") => {
    const shadow = createCachedFirstPaint(deps(store, b, world));
    await shadow.boot(landing, target(t));
    return shadow.bootAttrs(kind).cached_paint;
  };
  assert.equal(await paintOf("conversation", { conversationId: "c2" }), "miss_key");
  assert.equal(await paintOf("conversation", { serverId: "s2" }), "miss_none");
  assert.equal(await paintOf("conversation", { tokenExpired: true }), "skipped_expired_token");
  assert.equal(await paintOf("link", {}), "skipped_link");
  assert.equal(await paintOf("conversation", {}, bridge, "remembered"), "skipped_link");
  assert.equal(await paintOf("conversation", {}, fakeBridge({ enabled: false }).bridge), "skipped_flag");
  assert.equal(await paintOf("conversation", {}, null), "skipped_flag");
  world.now += CACHED_FIRST_PAINT_MAX_AUTH_AGE_MS + 1;
  assert.equal(await paintOf("conversation", {}), "miss_stale", "7 days since /auth/me last succeeded");
  // No stored session: nothing to read, and everything kept goes.
  assert.equal(await paintOf("conversation", { principalId: null }), "miss_none");
  assert.equal(await paintOf("conversation", {}), "miss_none");
});

test("cached_diff at boot: an edit or a retraction in the fresh page is changed; the same page is same", async () => {
  for (const [fresh, expected] of [
    [[message(1), message(2)], "same"],
    [[message(1), message(2, { editedAt: "2026-12-04T10:00:00.000Z" })], "changed"],
    [[message(1), message(2, { deletedAt: "2026-12-04T10:00:00.000Z" })], "changed"],
  ] as const) {
    const { store } = memoryStore();
    const { bridge } = fakeBridge();
    const world = newWorld();
    await writePage(store, bridge, world, [message(1), message(2)]);
    const reader = createCachedFirstPaint(deps(store, bridge, world));
    // The fresh page can land before the cached rows are ready: compared once both are there.
    const booting = reader.boot("conversation", target());
    reader.pageLanded(landed([...fresh]));
    await booting;
    assert.equal(reader.bootAttrs("latest").cached_diff, expected);
  }
});

test("at boot, everyone else's rows and keys go, and so do pages older than 30 days", async () => {
  const { store, segments } = memoryStore();
  const fake = fakeBridge();
  const world = newWorld();
  await writePage(store, fake.bridge, world, [message(1)]);
  const other = createCachedFirstPaint(deps(store, fake.bridge, { ...world, confirmed: "u2" }));
  await other.authChecked("u2");
  other.pageLanded(landed([message(1)], { principalId: "u2" }));
  await other.flush();
  assert.equal(segments.length, 2);
  const boot = createCachedFirstPaint(deps(store, fake.bridge, world));
  await boot.boot("conversation", target());
  assert.deepEqual(segments.map((s) => s.principalId), ["u1"]);
  assert.deepEqual(fake.destroyed, ["u2"]);
  world.now += 31 * 24 * HOUR;
  await createCachedFirstPaint(deps(store, fake.bridge, world)).boot("conversation", target());
  assert.equal(segments.length, 0);
});

test("nothing it reads or writes reaches the message store", async () => {
  const before = JSON.stringify(useMessageStore.getState());
  let writes = 0;
  const unsubscribe = useMessageStore.subscribe(() => {
    writes += 1;
  });
  const { store } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1), message(2)]);
  const reader = createCachedFirstPaint(deps(store, bridge, world));
  await reader.boot("conversation", target());
  reader.pageLanded(landed([message(1), message(2), message(3)]));
  await reader.flush();
  assert.equal(reader.bootAttrs("latest").cached_paint, "shadow_ready");
  unsubscribe();
  assert.equal(writes, 0, "no write to the message store");
  assert.equal(JSON.stringify(useMessageStore.getState()), before);
});

test("the cached first paint's modules import no store that could take its rows", () => {
  const dir = path.resolve(__dirname, "../src/boot/cachedFirstPaint");
  for (const file of readdirSync(dir)) {
    const source = readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, /from "[^"]*store\/messageStore"/, `${file} must not import messageStore`);
    assert.doesNotMatch(source, /from "[^"]*store\/(?:threadStore|inboxStore|channelReadState)[^"]*"/, file);
    // Only the index wires it to the app, and it only reads the auth, server and channel stores.
    if (file !== "index.ts") assert.doesNotMatch(source, /from "[^"]*\/store\//, `${file} stays free of the app's stores`);
  }
});

test("flag off (Stable): nothing is read or written, and the database is not even opened unless an earlier launch made it", async () => {
  const { store, calls } = memoryStore();
  let listed = 0;
  const untouched: CachedFirstPaintStore = { ...store, exists: async () => false, listPrincipals: async () => { listed += 1; return []; } };
  const shadow = createCachedFirstPaint(deps(untouched, fakeBridge({ enabled: false }).bridge, newWorld()));
  await shadow.boot("conversation", target());
  shadow.pageLanded(landed([message(1)]));
  await shadow.authChecked("u1");
  await shadow.flush();
  assert.equal(shadow.bootAttrs("latest").cached_paint, "skipped_flag");
  assert.deepEqual(calls, []);
  assert.equal(listed, 0);
});

/** A clock in ms since navigation start that the test moves, and a store whose page read waits until released. */
function slowRead(store: CachedFirstPaintStore, clock: { nav: number }) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: CachedFirstPaintStore = {
    ...store,
    async readPage(e, s, p) {
      await gate;
      clock.nav += 900;
      return store.readPage(e, s, p);
    },
  };
  return { slow, release };
}

test("each read step's duration is on boot timing's fields: key, IndexedDB read, decrypt, build", async () => {
  const { store } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1), message(2)]);
  const clock = { nav: 100 };
  const timed: CachedFirstPaintStore = {
    ...store,
    async readPage(e, s, p) {
      clock.nav += 30;
      return store.readPage(e, s, p);
    },
    async authCheckedAt(e, p) {
      clock.nav += 5;
      return store.authCheckedAt(e, p);
    },
  };
  const timedBridge: DesktopCachedFirstPaintBridge = {
    ...bridge,
    async key(...args) {
      clock.nav += 70;
      return bridge.key(...args);
    },
  };
  const reader = createCachedFirstPaint({ ...deps(timed, timedBridge, world), sinceNavigation: () => clock.nav });
  await reader.boot("conversation", target());
  const attrs = reader.bootAttrs("latest");
  assert.equal(attrs.cached_paint, "shadow_ready");
  assert.deepEqual(
    [attrs.cached_start_ms, attrs.cached_key_ms, attrs.cached_read_ms, attrs.cached_decrypt_ms, attrs.cached_build_ms, attrs.cached_rows, attrs.cached_paint_ms],
    [100, 70, 35, 0, 0, 2, 205],
  );
});

test("a read still running at the report (shadow_late) is reported once when it settles: when, how late, each step", async () => {
  const { store } = memoryStore();
  const { bridge } = fakeBridge();
  const world = newWorld();
  await writePage(store, bridge, world, [message(1), message(2)]);
  const clock = { nav: 100 };
  const { slow, release } = slowRead(store, clock);
  const late: CachedPaintLateAttrs[] = [];
  const reader = createCachedFirstPaint({ ...deps(slow, bridge, world), sinceNavigation: () => clock.nav, reportLate: (attrs) => late.push(attrs) });
  const booting = reader.boot("conversation", target());
  reader.pageLanded(landed([message(1), message(2)]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  clock.nav = 700;
  const attrs = reader.bootAttrs("latest");
  assert.equal(attrs.cached_paint, "shadow_late");
  assert.equal(attrs.cached_paint_ms, null);
  assert.deepEqual([attrs.cached_start_ms, attrs.cached_key_ms, attrs.cached_read_ms], [100, 0, null], "at the report, the page read was still running");
  assert.deepEqual(late, [], "nothing until it settles");
  release();
  await booting;
  assert.deepEqual(late, [
    {
      cached_paint: "shadow_ready",
      cached_paint_ms: 1_600,
      boot_reported_ms: 700,
      cached_age_bucket: "<1h",
      cached_start_ms: 100,
      cached_key_ms: 0,
      cached_read_ms: 1_500,
      cached_decrypt_ms: 0,
      cached_build_ms: 0,
      cached_rows: 2,
    },
  ]);
  // Still shadow only: nothing is shown, and the late read is reported once.
  assert.equal(reader.bootAttrs("latest").cached_paint, "shadow_ready");
  assert.equal(late.length, 1, "once");
});

test("a late read that settles as a miss says so; an in-time read, a link boot or no report sends no late event", async () => {
  const world = newWorld();
  const run = async (options: { kind?: "latest" | "remembered"; corrupt?: boolean; report?: boolean; inTime?: boolean }) => {
    const { store, messages } = memoryStore();
    const { bridge } = fakeBridge();
    await writePage(store, bridge, world, [message(1)]);
    if (options.corrupt) messages[0]!.seq = 7;
    const clock = { nav: 100 };
    const { slow, release } = slowRead(store, clock);
    const late: CachedPaintLateAttrs[] = [];
    const reader = createCachedFirstPaint({ ...deps(slow, bridge, world), sinceNavigation: () => clock.nav, reportLate: (attrs) => late.push(attrs) });
    const booting = reader.boot("conversation", target());
    if (options.inTime) {
      release();
      await booting;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (options.report !== false) reader.bootAttrs(options.kind ?? "latest");
    release();
    await booting;
    return late;
  };
  const missed = await run({ corrupt: true });
  assert.deepEqual(missed.map((attrs) => [attrs.cached_paint, attrs.cached_paint_ms, attrs.boot_reported_ms, attrs.cached_decrypt_ms, attrs.cached_rows]), [["miss_decrypt", 1_000, 100, null, null]]);
  assert.deepEqual(await run({ inTime: true }), []);
  assert.deepEqual(await run({ kind: "remembered" }), [], "skipped_link: not a latest-page boot");
  assert.deepEqual(await run({ report: false }), []);
});
