// Real-PostgreSQL teeth for the Feishu bridge's concurrent writers (PGlite runs
// every transaction on one connection, so only a multi-connection Postgres
// shows a race). Env-gated like the other lock-order teeth:
// CHANNEL_CONVERSION_REAL_PG_URL (an empty PostgreSQL 17 database); skipped
// without it. The PGlite cases are feishuBridgeControlPlane.db.test.ts and
// slackBridgeProvisioningControlPlane.db.test.ts.
//
// 1. One channel, one IM: a Slack save (its channel lock and cross-provider
//    check, externalBridgeChannelExclusivity.ts) and a Feishu pair on the same
//    channel at the same time: exactly one live binding; and the same race
//    without the Slack lock does produce two (the lock is what holds it).
// 2. Two admins connecting two different App IDs at once: one active
//    registration.
// 3. Two admins pairing one Feishu group with two different Raft channels at
//    once (different channel locks): the bindings' unique index settles it,
//    and the loser gets 409 chat_already_paired, not a 503. And two admins
//    changing one channel's link at once (#87 option A): one change lands,
//    the other is link_changed under the channel's lock.
// 4. F3 callback inbox (#botiverse-raft-IM-bridge:#71): concurrent deliveries
//    of one event and of one message under new event ids leave one row and
//    one position; a redelivery while compaction moves the row into dedupe
//    (holding the chat's partition lock) is a duplicate taking no position.
// 5. F3 thread-root waits (peng): registering the same reply twice at once
//    keeps the first deadline; a wake-up started while a registration is in
//    flight waits for it and finds it; a root and a timeout racing at the
//    deadline leave exactly one result; another generation finds nothing.
// 6. F4 thread-root waits on the real inbound path (peng #72): the root's
//    commit and the reply's timeout at the deadline leave exactly one reply
//    (in the thread or top-level with the notice) and a redelivered root
//    sends nothing again; a worker dying with the reply's lease is recovered;
//    a pair removed and re-paired while its reply times out never puts the
//    reply in the new channel.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pg from "pg";
import { test } from "vitest";

import { closeDatabase, getDb, initDatabase } from "../db/index";
import {
  channels,
  externalActorProjections,
  externalMentionFacts,
  externalAddressabilityProjections,
  externalAppIngressEndpoints,
  externalAppInstalls,
  externalAppRegistrations,
  externalAppServerGrants,
  externalChannelBindings,
  externalInboundEvents,
  externalIngressDiscardReceipts,
  feishuIngressDedupe,
  feishuIngressEvents,
  feishuIngressPartitions,
  feishuThreadRootWaits,
  externalMessageLinks,
  messages,
  oauthClients,
  serverMembers,
  users,
} from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { enableFeishuLaunchFlag } from "../test/feishuBridgeInboundFixture";
import { createFeishuInboundRuntime } from "./feishuBridgeInboundRuntime";
import { createFeishuMemberSync } from "./feishuBridgeMemberSync";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuSyncClaims, feishuPairGenerationKey } from "./feishuBridgeSyncClaims";
import { createFeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { createFeishuInboundWorker, upsertFeishuActor } from "./feishuBridgeInboundWorker";
import { FEISHU_THREAD_ROOT_MISSING_NOTICE } from "./feishuInboundRenderer";
import { migrateRealPgTestDatabase } from "../test/integration/realPgMigrate";
import { createChannel, addHuman } from "./channelService";
import { createMessage } from "./messageService";
import { channelsBridgedElsewhere, lockBridgeChannels } from "./externalBridgeChannelExclusivity";
import { FeishuBridgeError } from "./feishuBridgeControlPlane";
import { createImBridgeChannelLinks } from "./imBridgeChannelLinks";
import { createFeishuImBridgeAdapter } from "./imBridgeProviderAdapters";
import { createImBridgeProviderRegistry, ImBridgeError } from "./imBridgeProviderRegistry";
import { createFakeFeishuServer, createFeishuEventSender, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuIngressHandler } from "./feishuBridgeIngress";
import { createFeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import { pruneFeishuIngress } from "./feishuBridgeIngressRetention";
import {
  FEISHU_THREAD_ROOT_WAIT_MS,
  findFeishuThreadRootWaiters,
  registerFeishuThreadRootWait,
  settleFeishuThreadRootWait,
} from "./feishuBridgeThreadRootWaits";
import { addMember, createServer } from "./serverService";

const REAL_PG_URL = process.env.CHANNEL_CONVERSION_REAL_PG_URL;
const REAL_PG_REQUIRED = process.env.CHANNEL_CONVERSION_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));
const TIMEOUT_MS = 120_000;

async function withRealPg(run: () => Promise<void>): Promise<void> {
  if (!REAL_PG_URL) {
    if (REAL_PG_REQUIRED) throw new Error("CHANNEL_CONVERSION_REAL_PG_REQUIRED=1 but CHANNEL_CONVERSION_REAL_PG_URL is unset");
    return;
  }
  const pool = new pg.Pool({ connectionString: REAL_PG_URL, max: 4 });
  await migrateRealPgTestDatabase(pool, MIGRATIONS_FOLDER);
  await initDatabase(REAL_PG_URL);
  try {
    await run();
  } finally {
    await closeDatabase();
    await pool.end();
  }
}

async function human(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [row] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`, name: `${label}-${suffix}`, passwordHash: "x", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return row!;
}

/** A server with a Slack registration and install of its own (the other IM). */
async function seedServerWithSlack() {
  const db = getDb();
  const owner = await human("owner");
  const admin = await human("admin");
  const server = await createServer("Race", `race-${randomUUID().slice(0, 8)}`, owner.id);
  await addMember(server.id, admin.id);
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, admin.id)));
  const suffix = randomUUID().slice(0, 8);
  const [client] = await db.insert(oauthClients).values({ serverId: server.id, clientId: `slack-${suffix}`, clientSecretHash: "x", appType: "slock_builtin", name: "Slack", createdByUserId: owner.id }).returning();
  const [registration] = await db.insert(externalAppRegistrations).values({
    oauthClientId: client!.id, provider: "slack", environment: "test", providerAppId: `A${suffix}`, providerOAuthClientId: `c-${suffix}`,
    capabilityManifestVersion: 1, capabilityManifestHash: "m", requiredCapabilities: [],
  }).returning();
  const [grant] = await db.insert(externalAppServerGrants).values({ serverId: server.id, registrationId: registration!.id, grantedManifestVersion: 1, grantedManifestHash: "m", grantedByType: "human", grantedById: owner.id }).returning();
  const [install] = await db.insert(externalAppInstalls).values({
    serverId: server.id, registrationId: registration!.id, serverGrantId: grant!.id, grantEpoch: 1, state: "active", providerAppId: `A${suffix}`,
    providerTeamId: `T${suffix}`, authorityType: "team", providerAuthorityId: `T${suffix}`,
  }).returning();
  return { owner, admin, server, slack: { registrationId: registration!.id, installId: install!.id } };
}

/** The Slack save's writer section (slackBridgeProvisioningControlPlane.ts saveChannelPairs), with a pause before its insert. */
async function slackSave(input: { serverId: string; channelId: string; registrationId: string; installId: string; ownerId: string; lock: boolean; holdMs: number; conversationId: string }): Promise<"saved" | "refused"> {
  return getDb().transaction(async (tx) => {
    if (input.lock) await lockBridgeChannels(tx, { serverId: input.serverId, channelIds: [input.channelId], mode: "slack_save" });
    if ((await channelsBridgedElsewhere(tx, { serverId: input.serverId, channelIds: [input.channelId], registrationId: input.registrationId })).size > 0) return "refused";
    await tx.execute(sql`SELECT pg_sleep(${input.holdMs / 1000})`);
    await tx.insert(externalChannelBindings).values({
      serverId: input.serverId, registrationId: input.registrationId, installId: input.installId, channelId: input.channelId,
      providerConversationId: input.conversationId, providerConversationKind: "public_channel", privacyClass: "public",
      state: "paused", stateReason: "provisioning_preflight_pending", grantEpoch: 1, connectionEpoch: 1,
      consentedByType: "human", consentedById: input.ownerId, consentedAt: new Date(),
    });
    return "saved";
  });
}

const liveBindings = async (channelId: string) => getDb().select().from(externalChannelBindings).where(and(
  eq(externalChannelBindings.channelId, channelId), inArray(externalChannelBindings.state, ["active", "paused", "quarantined"])));

test("a Slack save and a Feishu pair racing for one channel leave exactly one live binding; without the Slack lock both would win", async () => {
  await withRealPg(async () => {
    const s = await seedServerWithSlack();
    const fake = await createFakeFeishuServer();
    try {
      const feishu = createFeishuTestRuntime(getDb(), fake).controlPlane;
      const as = { serverId: s.server.id, requestingUserId: s.owner.id };
      await feishu.connect({ ...as, request: { ...fakeAppCredentials(fake) } });
      for (let round = 0; round < 8; round += 1) {
        const channel = await createChannel(s.server.id, `race-${round}-${randomUUID().slice(0, 6)}`);
        await addHuman(channel.id, s.owner.id);
        const chatId = `oc_race_${round}`;
        fake.addChat({ chatId, name: `Race ${round}`, external: false, chatType: "public", chatMode: "group", members: [] });
        // Alternate who starts first; the Slack side holds its lock across a pause.
        const slackFirst = round % 2 === 0;
        const slack = (async () => {
          if (!slackFirst) await sleep(30);
          return slackSave({ serverId: s.server.id, channelId: channel.id, ...s.slack, ownerId: s.owner.id, lock: true, holdMs: 300, conversationId: `C_${round}` });
        })();
        const pair = (async () => {
          if (slackFirst) await sleep(30);
          try {
            await feishu.pair({ ...as, raftChannelId: channel.id, feishuChatId: chatId });
            return "paired" as const;
          } catch (error) {
            if (error instanceof FeishuBridgeError && error.code === "channel_already_bridged") return "refused" as const;
            throw error;
          }
        })();
        const [slackOutcome, pairOutcome] = await Promise.all([slack, pair]);
        const live = await liveBindings(channel.id);
        assert.equal(live.length, 1, `round ${round}: one live binding (slack ${slackOutcome}, feishu ${pairOutcome})`);
        assert.equal([slackOutcome, pairOutcome].filter((outcome) => outcome === "refused").length, 1, `round ${round}: one refused`);
      }

      // Teeth: the Slack writer without its channel lock checks, pauses, and inserts after the Feishu pair committed.
      const channel = await createChannel(s.server.id, `race-unlocked-${randomUUID().slice(0, 6)}`);
      await addHuman(channel.id, s.owner.id);
      fake.addChat({ chatId: "oc_race_unlocked", name: "Unlocked", external: false, chatType: "public", chatMode: "group", members: [] });
      const unlocked = slackSave({ serverId: s.server.id, channelId: channel.id, ...s.slack, ownerId: s.owner.id, lock: false, holdMs: 1500, conversationId: "C_UNLOCKED" });
      await sleep(200);
      await feishu.pair({ ...as, raftChannelId: channel.id, feishuChatId: "oc_race_unlocked" });
      assert.equal(await unlocked, "saved");
      assert.equal((await liveBindings(channel.id)).length, 2, "without the lock the check alone does not hold");
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("two admins connecting two different App IDs at once leave one active registration", async () => {
  await withRealPg(async () => {
    const s = await seedServerWithSlack();
    const first = await createFakeFeishuServer({ app: { appId: `cli_racea${randomUUID().slice(0, 6).replace(/-/gu, "")}`, tenantKey: "tenant-a" } });
    const second = await createFakeFeishuServer({ app: { appId: `cli_raceb${randomUUID().slice(0, 6).replace(/-/gu, "")}`, tenantKey: "tenant-b" } });
    try {
      const outcomes = await Promise.all([
        [first, s.owner] as const,
        [second, s.admin] as const,
      ].map(async ([fake, user]) => {
        try {
          await createFeishuTestRuntime(getDb(), fake).controlPlane.connect({ serverId: s.server.id, requestingUserId: user.id, request: { ...fakeAppCredentials(fake) } });
          return "connected";
        } catch (error) {
          if (error instanceof FeishuBridgeError) return error.code;
          throw error;
        }
      }));
      assert.deepEqual([...outcomes].sort(), ["already_connected", "connected"]);
      const active = await getDb().select().from(externalAppRegistrations).where(and(
        eq(externalAppRegistrations.ownerServerId, s.server.id), eq(externalAppRegistrations.state, "active")));
      assert.equal(active.length, 1);
    } finally {
      await first.close();
      await second.close();
    }
  });
}, TIMEOUT_MS);

test("two admins pairing one Feishu group with two different channels at once: one pair, the other 409 chat_already_paired", async () => {
  await withRealPg(async () => {
    const s = await seedServerWithSlack();
    // Its own App ID: the cases share one database, and an App ID registers once.
    const fake = await createFakeFeishuServer({ app: { appId: `cli_samegroup${randomUUID().slice(0, 8).replace(/-/gu, "")}` } });
    try {
      const feishu = createFeishuTestRuntime(getDb(), fake).controlPlane;
      await feishu.connect({ serverId: s.server.id, requestingUserId: s.owner.id, request: fakeAppCredentials(fake) });
      for (let round = 0; round < 6; round += 1) {
        const chatId = `oc_same_${round}`;
        fake.addChat({ chatId, name: `Same ${round}`, external: false, chatType: "public", chatMode: "group", members: [] });
        const channels = [];
        for (const user of [s.owner, s.admin]) {
          const channel = await createChannel(s.server.id, `same-${round}-${randomUUID().slice(0, 6)}`);
          await addHuman(channel.id, user.id);
          channels.push({ channel, user });
        }
        const outcomes = await Promise.all(channels.map(async ({ channel, user }) => {
          try {
            await feishu.pair({ serverId: s.server.id, requestingUserId: user.id, raftChannelId: channel.id, feishuChatId: chatId });
            return "paired";
          } catch (error) {
            if (error instanceof FeishuBridgeError) return error.code;
            throw error;
          }
        }));
        assert.deepEqual([...outcomes].sort(), ["chat_already_paired", "paired"], `round ${round}`);
        const live = await getDb().select().from(externalChannelBindings).where(and(
          eq(externalChannelBindings.providerConversationId, chatId), inArray(externalChannelBindings.state, ["active", "paused", "quarantined"])));
        assert.equal(live.length, 1);
      }
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("two admins changing the same channel's link at once (#87 option A): one change lands, the other is 409 link_changed under the channel's lock; never two links or none", async () => {
  await withRealPg(async () => {
    const s = await seedServerWithSlack();
    const fake = await createFakeFeishuServer({ app: { appId: `cli_replace${randomUUID().slice(0, 8).replace(/-/gu, "")}` } });
    try {
      const feishu = createFeishuTestRuntime(getDb(), fake).controlPlane;
      const as = { serverId: s.server.id, requestingUserId: s.owner.id };
      const { response } = await feishu.connect({ ...as, request: fakeAppCredentials(fake) });
      await feishu.stateGroupMsgApproval({ ...as, expectedRegistrationId: response.connection!.registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch });
      // Both changes pass every check before the transaction, then start it together: each prepared pair waits for
      // the other before its transaction opens.
      let racing = false;
      const arrived: Array<() => void> = [];
      const both = () => new Promise<void>((resolve) => {
        arrived.push(resolve);
        if (arrived.length === 2) for (const release of arrived.splice(0)) release();
      });
      const controlPlane = new Proxy(feishu, {
        get: (target, key) => key === "preparePair"
          ? async (input: Parameters<typeof feishu.preparePair>[0]) => {
            const prepared = await target.preparePair(input);
            if (racing) await both();
            return prepared;
          }
          : Reflect.get(target, key),
      });
      const links = createImBridgeChannelLinks({
        registry: createImBridgeProviderRegistry({ adapters: [createFeishuImBridgeAdapter({ controlPlane, isLaunchEnabled: async () => true })] }),
      });
      for (let round = 0; round < 6; round += 1) {
        const channel = await createChannel(s.server.id, `replace-${round}-${randomUUID().slice(0, 6)}`);
        for (const user of [s.owner, s.admin]) await addHuman(channel.id, user.id);
        const chats = ["a", "b", "c"].map((name) => `oc_replace_${round}_${name}`);
        for (const chatId of chats) fake.addChat({ chatId, name: chatId, external: false, chatType: "public", chatMode: "group", members: [] });
        racing = false;
        await links.link({ ...as, now: new Date() }, channel.id, { provider: "feishu", conversationId: chats[0]! });
        const [old] = await liveBindings(channel.id);
        const replaces = { bindingId: old!.id, bindingEpoch: old!.bindingEpoch };
        racing = true;
        const outcomes = await Promise.all([[s.owner, chats[1]!], [s.admin, chats[2]!]].map(async ([user, chatId]) => {
          try {
            await links.link({ serverId: s.server.id, requestingUserId: (user as { id: string }).id, now: new Date() }, channel.id, {
              provider: "feishu", conversationId: chatId as string, replaces,
            });
            return "changed";
          } catch (error) {
            if (error instanceof ImBridgeError) return error.code;
            throw error;
          }
        }));
        assert.deepEqual([...outcomes].sort(), ["changed", "link_changed"], `round ${round}`);
        const live = await liveBindings(channel.id);
        assert.equal(live.length, 1, `round ${round}: one link`);
        assert.ok(chats.slice(1).includes(live[0]!.providerConversationId), `round ${round}: the change that landed`);
      }
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("a disconnect while a change of link holds the old binding (#87 option A, peng #18680): no deadlock; the change lands first and the disconnect then ends it", async () => {
  await withRealPg(async () => {
    const s = await seedServerWithSlack();
    for (let round = 0; round < 3; round += 1) {
      // A connection of its own per round (the disconnect ends it).
      const fake = await createFakeFeishuServer({ app: { appId: `cli_rdisc${round}${randomUUID().slice(0, 8).replace(/-/gu, "")}` } });
      try {
        const feishu = createFeishuTestRuntime(getDb(), fake).controlPlane;
        const as = { serverId: s.server.id, requestingUserId: s.owner.id };
        const { response } = await feishu.connect({ ...as, request: fakeAppCredentials(fake) });
        const connection = { expectedRegistrationId: response.connection!.registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch };
        await feishu.stateGroupMsgApproval({ ...as, ...connection });
        // The change's writes wait, inside its transaction (its locks taken), until the disconnect has started.
        let inside: (() => void) | null = null;
        const changeInside = new Promise<void>((resolve) => { inside = resolve; });
        let holding = false;
        const controlPlane = new Proxy(feishu, {
          get: (target, key) => key === "preparePair" && holding
            ? async (input: Parameters<typeof feishu.preparePair>[0]) => {
              const prepared = await target.preparePair(input);
              return { ...prepared, write: async (tx: Parameters<typeof prepared.write>[0]) => {
                inside!();
                await tx.execute(sql`SELECT pg_sleep(0.4)`);
                return prepared.write(tx);
              } };
            }
            : Reflect.get(target, key),
        });
        const links = createImBridgeChannelLinks({
          registry: createImBridgeProviderRegistry({ adapters: [createFeishuImBridgeAdapter({ controlPlane, isLaunchEnabled: async () => true })] }),
        });
        const channel = await createChannel(s.server.id, `rdisc-${round}-${randomUUID().slice(0, 6)}`);
        for (const user of [s.owner, s.admin]) await addHuman(channel.id, user.id);
        const [from, to] = [`oc_rdisc_${round}_a`, `oc_rdisc_${round}_b`];
        for (const chatId of [from, to]) fake.addChat({ chatId, name: chatId, external: false, chatType: "public", chatMode: "group", members: [] });
        await links.link({ ...as, now: new Date() }, channel.id, { provider: "feishu", conversationId: from });
        const [old] = await liveBindings(channel.id);
        holding = true;
        const change = links.link({ ...as, now: new Date() }, channel.id, {
          provider: "feishu", conversationId: to, replaces: { bindingId: old!.id, bindingEpoch: old!.bindingEpoch },
        });
        await changeInside;
        const disconnect = feishu.disconnect({ serverId: s.server.id, requestingUserId: s.admin.id, ...connection });
        const [changed, disconnected] = await Promise.allSettled([change, disconnect]);
        assert.equal(disconnected.status, "fulfilled", `round ${round}: disconnect ${disconnected.status === "rejected" ? String(disconnected.reason) : ""}`);
        // The change committed first (its first enable after commit may refuse: the connection is gone by then).
        assert.equal(changed.status, "fulfilled", `round ${round}: change ${changed.status === "rejected" ? String(changed.reason) : ""}`);
        const rows = await getDb().select().from(externalChannelBindings).where(eq(externalChannelBindings.channelId, channel.id));
        assert.deepEqual(rows.map((row) => [row.providerConversationId, row.state]).sort(), [[from, "revoked"], [to, "revoked"]], `round ${round}`);
      } finally {
        await fake.close();
      }
    }
  });
}, TIMEOUT_MS);

/** A connected, paired Feishu registration on its own App ID, and its callback (F3). */
async function pairedIngress(fake: FakeFeishuServer, chatId: string) {
  const s = await seedServerWithSlack();
  const runtime = createFeishuTestRuntime(getDb(), fake);
  const credentials = fakeAppCredentials(fake);
  const as = { serverId: s.server.id, requestingUserId: s.owner.id };
  const { response } = await runtime.controlPlane.connect({ ...as, request: credentials });
  const channel = await createChannel(s.server.id, `ingress-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, s.owner.id);
  fake.addChat({ chatId, name: "Ingress", external: false, chatType: "public", chatMode: "group", members: [] });
  await runtime.controlPlane.pair({ ...as, raftChannelId: channel.id, feishuChatId: chatId });
  const registrationId = response.connection!.registrationId;
  const [endpoint] = await getDb().select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, registrationId));
  const sender = createFeishuEventSender({ encryptKey: credentials.encryptKey, verificationToken: credentials.verificationToken, appId: credentials.appId, tenantKey: fake.app.tenantKey });
  const handlerFor = (db: ReturnType<typeof getDb>) => createFeishuIngressHandler({ db, cipher: runtime.cipher, limiter: createFeishuIngressLimiter(), isLaunchEnabled: async () => true, log: () => undefined });
  const ingress = handlerFor(getDb());
  const deliverWith = async (handler: typeof ingress, input: { messageId: string; eventId: string; rootId?: string; chatId?: string }) => {
    const request = sender.request(sender.messageReceived({ messageId: input.messageId, chatId: input.chatId ?? chatId, senderOpenId: "ou_race", content: { text: "race" }, ...(input.rootId ? { rootId: input.rootId } : {}) }, { eventId: input.eventId }));
    return handler({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.9" });
  };
  const deliver = (input: { messageId: string; eventId: string; rootId?: string }) => deliverWith(ingress, input);
  /** A text message from this tenant's member (F4). */
  const deliverText = async (input: { messageId: string; text: string; rootId?: string }) => {
    const request = sender.request(sender.messageReceived({ messageId: input.messageId, chatId, senderOpenId: "ou_race", content: { text: input.text }, ...(input.rootId ? { rootId: input.rootId } : {}) }));
    return ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.9" });
  };
  /** A text message from `senderOpenId` naming `mentions` (F4b member writes). */
  const deliverMentions = async (input: { messageId: string; senderOpenId: string; mentions: Array<{ openId: string; name: string }>; chatId?: string }) => {
    const mentions = input.mentions.map((mention, index) => ({ key: `@_user_${index + 1}`, ...mention }));
    const request = sender.request(sender.messageReceived({
      messageId: input.messageId, chatId: input.chatId ?? chatId, senderOpenId: input.senderOpenId, content: { text: mentions.map((mention) => mention.key).join(" ") }, mentions,
    }));
    return ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.9" });
  };
  /** Remove the pair (F2's unpair). */
  const unpair = async (expectedBindingEpoch: number) => {
    const [binding] = await getDb().select().from(externalChannelBindings).where(and(
      eq(externalChannelBindings.registrationId, registrationId), eq(externalChannelBindings.providerConversationId, chatId),
      inArray(externalChannelBindings.state, ["active", "paused", "quarantined"])));
    await runtime.controlPlane.unpair({ ...as, bindingId: binding!.id, expectedBindingEpoch });
  };
  /** Pair this group again, with a new channel, enabled; its id. */
  const repairTo = async (groupId: string) => {
    const other = await createChannel(s.server.id, `ingress-${randomUUID().slice(0, 6)}`);
    await addHuman(other.id, s.owner.id);
    await runtime.controlPlane.pair({ ...as, raftChannelId: other.id, feishuChatId: groupId });
    await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null })
      .where(and(eq(externalChannelBindings.channelId, other.id), eq(externalChannelBindings.providerConversationId, groupId)));
    return other.id;
  };
  const disconnect = () => runtime.controlPlane.disconnect({ ...as, expectedRegistrationId: registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch });
  /** Pair another Feishu group with a new channel. */
  const pairChat = async (otherChatId: string) => {
    const other = await createChannel(s.server.id, `ingress-${randomUUID().slice(0, 6)}`);
    await addHuman(other.id, s.owner.id);
    fake.addChat({ chatId: otherChatId, name: "Later", external: false, chatType: "public", chatMode: "group", members: [] });
    await runtime.controlPlane.pair({ ...as, raftChannelId: other.id, feishuChatId: otherChatId });
  };
  return { registrationId, channelId: channel.id, ownerId: s.owner.id, cipher: runtime.cipher, deliver, deliverText, deliverMentions, deliverWith, handlerFor, disconnect, pairChat, unpair, repairTo };
}

const appIdFor = (label: string) => `cli_${label}${randomUUID().slice(0, 8).replace(/-/gu, "")}`;

test("F3 inbox: concurrent redeliveries leave one row and one position; a redelivery during compaction is a duplicate", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("inbox") } });
    try {
      const chatId = "oc_inbox_race";
      const p = await pairedIngress(fake, chatId);
      for (let round = 0; round < 5; round += 1) {
        const messageId = `om_race_${round}`;
        const outcomes = await Promise.all([0, 1, 2, 3, 4, 5].map((index) => p.deliver({ messageId, eventId: index < 3 ? `ev_race_${round}` : `ev_race_${round}_${index}` })));
        assert.ok(outcomes.every((outcome) => outcome.status === 200), JSON.stringify(outcomes.map((outcome) => outcome.outcome)));
        assert.equal(outcomes.filter((outcome) => outcome.outcome === "accepted").length, 1, `round ${round}`);
        const rows = await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
        assert.equal(rows.length, 1);
        const [partition] = await getDb().select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, rows[0]!.partitionId));
        assert.equal(partition!.lastPosition, round + 1, "a duplicate takes no position");
      }

      // Compaction (the retention step's moves, held open) vs a redelivery by event id and by message id.
      const [row] = await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_race_0"));
      await getDb().update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null }).where(eq(feishuIngressEvents.id, row!.id));
      const compaction = getDb().transaction(async (tx) => {
        await tx.select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, row!.partitionId)).for("update");
        await tx.insert(feishuIngressDedupe).values({ registrationId: row!.registrationId, eventId: row!.eventId, providerMessageId: row!.providerMessageId, receivedAt: row!.receivedAt });
        await tx.delete(feishuIngressEvents).where(eq(feishuIngressEvents.id, row!.id));
        await tx.execute(sql`SELECT pg_sleep(0.5)`);
      });
      await sleep(100);
      const [byEvent, byMessage] = await Promise.all([
        p.deliver({ messageId: "om_race_0", eventId: "ev_race_0" }),
        p.deliver({ messageId: "om_race_0", eventId: "ev_race_0_late" }),
      ]);
      await compaction;
      assert.deepEqual([byEvent.outcome, byMessage.outcome], ["duplicate", "duplicate"]);
      const [partition] = await getDb().select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, row!.partitionId));
      assert.equal(partition!.lastPosition, 5);
      assert.equal((await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_race_0"))).length, 0);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F3 thread-root waits: one deadline per reply, a wake-up finds an in-flight registration, root vs timeout leaves one result, generations are separate", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("waits") } });
    try {
      const chatId = "oc_waits_race";
      const p = await pairedIngress(fake, chatId);
      const handedOff = async (messageId: string) => {
        assert.equal((await p.deliver({ messageId, eventId: `ev_${messageId}`, rootId: "om_root_race" })).outcome, "accepted");
        const [row] = await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
        const inbound = randomUUID();
        await getDb().insert(externalInboundEvents).values({
          id: inbound, provider: "feishu", environment: "test", appRegistrationId: row!.registrationId, installId: randomUUID(), workspaceId: "t",
          providerAuthorityId: "t", providerConversationId: chatId, providerEventId: messageId, bindingId: row!.bindingId, bindingEpoch: row!.bindingEpoch,
          connectionEpoch: row!.connectionEpoch, runtimeRevision: "r", raftChannelId: p.channelId, privacyClass: "public", status: "queued",
          normalizedPayloadDigest: createHash("sha256").update(inbound).digest("hex"), encryptedPayload: "s", envelopeKeyId: "k",
          payloadSchemaVersion: 5, payloadExpiresAt: new Date(Date.now() + 600_000),
        });
        await getDb().update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound })
          .where(eq(feishuIngressEvents.id, row!.id));
        return { row: row!, inbound };
      };
      const [binding] = await getDb().select({ installId: externalChannelBindings.installId }).from(externalChannelBindings)
        .where(and(eq(externalChannelBindings.providerConversationId, chatId), inArray(externalChannelBindings.state, ["active", "paused"])));
      const installId = binding!.installId;
      const scope = (row: typeof feishuIngressEvents.$inferSelect) => ({
        registrationId: row.registrationId, installId, bindingId: row.bindingId, bindingEpoch: row.bindingEpoch,
        connectionEpoch: row.connectionEpoch, providerRootId: "om_root_race",
      });

      // Two registrations of one reply at once (two workers): one row, the first deadline.
      const first = await handedOff("om_wait_dup");
      const t0 = new Date("2026-12-01T10:00:00Z");
      const slowFirst = getDb().transaction(async (tx) => {
        const row = await registerFeishuThreadRootWait(tx, { ingressEventId: first.row.id, at: t0 });
        await tx.execute(sql`SELECT pg_sleep(0.4)`);
        return row;
      });
      await sleep(100);
      const second = getDb().transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: first.row.id, at: new Date(t0.getTime() + 5 * 60_000) }));
      const [a, b] = (await Promise.all([slowFirst, second])) as [NonNullable<Awaited<typeof slowFirst>>, NonNullable<Awaited<typeof second>>];
      assert.equal(a.id, b.id);
      assert.equal(b.deadlineAt.getTime(), t0.getTime() + FEISHU_THREAD_ROOT_WAIT_MS, "the deadline did not move");

      // A wake-up (root linked) started while a registration is still in flight waits for it and finds it.
      const late = await handedOff("om_wait_inflight");
      const registering = getDb().transaction(async (tx) => {
        await registerFeishuThreadRootWait(tx, { ingressEventId: late.row.id, at: t0 });
        await tx.execute(sql`SELECT pg_sleep(0.4)`);
      });
      await sleep(100);
      const woken = await getDb().transaction((tx) => findFeishuThreadRootWaiters(tx, scope(late.row)));
      await registering;
      assert.ok(woken.some((wait) => wait.ingressEventId === late.row.id), "the root's wake-up saw the registration that was in flight");
      // Another generation never sees it.
      assert.deepEqual(await getDb().transaction((tx) => findFeishuThreadRootWaiters(tx, { ...scope(late.row), bindingEpoch: late.row.bindingEpoch + 1 })), []);
      assert.deepEqual(await getDb().transaction((tx) => findFeishuThreadRootWaiters(tx, { ...scope(late.row), connectionEpoch: late.row.connectionEpoch + 1 })), []);

      // The root's commit (link, then wake its waiters) and a timeout scan, on separate connections, each
      // holding the scope lock across a pause: whichever takes it first decides, and the other follows it.
      const rootLink = async (tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0], reply: { row: typeof feishuIngressEvents.$inferSelect }, message: { id: string }, acceptedAt?: Date) => {
        await tx.insert(externalMessageLinks).values({
          provider: "feishu", installId, providerAuthorityId: fake.app.tenantKey, providerConversationId: chatId, providerMessageId: "om_root_race",
          bindingId: reply.row.bindingId, bindingEpoch: reply.row.bindingEpoch, connectionEpoch: reply.row.connectionEpoch, raftMessageId: message.id,
          firstDirection: "provider_inbound", payloadFingerprint: "d".repeat(64), outcomeState: "accepted", authorityState: "active",
          ...(acceptedAt ? { createdAt: acceptedAt, updatedAt: acceptedAt } : {}),
        });
      };
      for (const rootFirst of [true, false]) {
        await getDb().delete(externalMessageLinks).where(eq(externalMessageLinks.providerMessageId, "om_root_race"));
        const reply = await handedOff(`om_wait_race_${rootFirst}`);
        // Real clock. Root first: the root's transaction starts about 300 ms before the deadline and the scan
        // 100 ms after it. Scan first: the deadline passed 50 ms before the scan, and the root comes 150 ms later.
        const message = await createMessage(p.channelId, "user", p.ownerId, "root");
        const registeredAt = new Date(Date.now() - FEISHU_THREAD_ROOT_WAIT_MS + (rootFirst ? 300 : -50));
        const wait = (await getDb().transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: reply.row.id, at: registeredAt })))!;
        assert.equal(wait.state, "waiting");
        const root = async () => {
          if (!rootFirst) await sleep(150);
          return getDb().transaction(async (tx) => {
            await rootLink(tx, reply, message);
            const waiters = await findFeishuThreadRootWaiters(tx, scope(reply.row));
            const settled = await Promise.all(waiters.map((waiter) => settleFeishuThreadRootWait(tx, { waitId: waiter.id, at: new Date() })));
            await tx.execute(sql`SELECT pg_sleep(0.8)`);
            return settled.find((row) => row?.id === wait.id)?.state ?? "not_found";
          });
        };
        const timeout = async () => {
          if (rootFirst) await sleep(400);
          return getDb().transaction(async (tx) => {
            const settled = await settleFeishuThreadRootWait(tx, { waitId: wait.id, at: new Date() });
            await tx.execute(sql`SELECT pg_sleep(0.4)`);
            return settled!.state;
          });
        };
        const [rootSaw, timeoutSaw] = await Promise.all([root(), timeout()]);
        const [final] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, wait.id));
        if (rootFirst) {
          assert.deepEqual([rootSaw, timeoutSaw, final!.state], ["root_linked", "root_linked", "root_linked"], "the scan waited and followed the root");
        } else {
          assert.deepEqual([rootSaw, timeoutSaw, final!.state], ["not_found", "timed_out", "timed_out"], "the root's wake-up waited and found nothing left to wake");
        }
      }

      // A root committed in time that woke nobody (e.g. a path without the wake-up): a late scan still links.
      await getDb().delete(externalMessageLinks).where(eq(externalMessageLinks.providerMessageId, "om_root_race"));
      const unwoken = await handedOff("om_wait_unwoken");
      const t1 = new Date(Date.now() - 60 * 60_000);
      const waitU = (await getDb().transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: unwoken.row.id, at: t1 })))!;
      const unwokenRoot = await createMessage(p.channelId, "user", p.ownerId, "root");
      await getDb().transaction((tx) => rootLink(tx, unwoken, unwokenRoot, new Date(t1.getTime() + 60_000)));
      assert.equal((await getDb().transaction((tx) => settleFeishuThreadRootWait(tx, { waitId: waitU.id, at: new Date() })))!.state, "root_linked");
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F3 inbox: a disconnect racing a callback whose write is in flight either waits for it and then discards the row, or wins and the callback writes nothing", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("inflight") } });
    try {
      const p = await pairedIngress(fake, "oc_inflight_race");
      // The callback's transaction stays open 500 ms after its write; the disconnect starts 150 ms in.
      const slowDb = new Proxy(getDb(), {
        get(target, key, receiver) {
          if (key === "transaction") {
            return (run: Parameters<ReturnType<typeof getDb>["transaction"]>[0]) => target.transaction(async (tx) => {
              const result = await run(tx);
              await tx.execute(sql`SELECT pg_sleep(0.5)`);
              return result;
            });
          }
          return Reflect.get(target, key, receiver);
        },
      }) as ReturnType<typeof getDb>;
      const inFlight = p.deliverWith(p.handlerFor(slowDb), { messageId: "om_inflight_pg", eventId: "ev_inflight_pg" });
      await sleep(150);
      const started = Date.now();
      await p.disconnect();
      const waitedMs = Date.now() - started;
      const answer = await inFlight;
      const rows = await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_inflight_pg"));
      if (answer.outcome === "accepted") {
        assert.ok(waitedMs >= 200, `the disconnect waited for the in-flight write (${waitedMs} ms)`);
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0]!.state, rows[0]!.encryptedPayload], ["discarded", null], "then its cleanup discarded the row");
      } else {
        assert.equal(answer.outcome, "authority_changed");
        assert.equal(rows.length, 0);
      }
      // Either way: no payload left after the disconnect.
      const live = await getDb().select().from(feishuIngressEvents).where(and(
        eq(feishuIngressEvents.registrationId, p.registrationId), inArray(feishuIngressEvents.state, ["queued", "processing", "quarantined"])));
      assert.deepEqual(live, []);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F3 retention: the real compaction, holding its locks, against a redelivery and a wait registration: duplicates stay duplicates, a row that can still register a wait is kept", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("prune") } });
    try {
      const chatId = "oc_prune_race";
      const p = await pairedIngress(fake, chatId);
      const old = new Date(Date.now() - 31 * 24 * 60 * 60_000);
      const handOff = async (messageId: string, status: "queued" | "dead") => {
        assert.equal((await p.deliver({ messageId, eventId: `ev_${messageId}`, rootId: "om_prune_root" })).outcome, "accepted");
        const [row] = await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
        const inbound = randomUUID();
        const finished = status === "dead";
        await getDb().insert(externalInboundEvents).values({
          id: inbound, provider: "feishu", environment: "test", appRegistrationId: row!.registrationId, installId: randomUUID(), workspaceId: "t",
          providerAuthorityId: "t", providerConversationId: chatId, providerEventId: messageId, bindingId: row!.bindingId, bindingEpoch: row!.bindingEpoch,
          connectionEpoch: row!.connectionEpoch, runtimeRevision: "r", raftChannelId: p.channelId, privacyClass: "public", status,
          normalizedPayloadDigest: createHash("sha256").update(inbound).digest("hex"),
          ...(finished
            ? { encryptedPayload: null, envelopeKeyId: null, payloadExpiresAt: null, payloadErasedAt: new Date(), payloadTombstoneDigest: "0".repeat(64), outcomeReason: "test_finished" }
            : { encryptedPayload: "s", envelopeKeyId: "k", payloadExpiresAt: new Date(Date.now() + 600_000) }),
          payloadSchemaVersion: 5,
        });
        await getDb().update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound, updatedAt: old })
          .where(eq(feishuIngressEvents.id, row!.id));
        return row!;
      };
      const finished = await handOff("om_prune_done", "dead");
      const pending = await handOff("om_prune_pending", "queued");
      const [before] = await getDb().select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, finished.partitionId));

      // Each retention transaction stays open 500 ms after its work (locks held).
      const slowDb = new Proxy(getDb(), {
        get(target, key, receiver) {
          if (key === "transaction") {
            return (run: Parameters<ReturnType<typeof getDb>["transaction"]>[0]) => target.transaction(async (tx) => {
              const result = await run(tx);
              await tx.execute(sql`SELECT pg_sleep(0.5)`);
              return result;
            });
          }
          return Reflect.get(target, key, receiver);
        },
      }) as ReturnType<typeof getDb>;
      const prune = pruneFeishuIngress({ db: slowDb });
      await sleep(700);
      const [byEvent, byMessage, registered] = await Promise.all([
        p.deliver({ messageId: "om_prune_done", eventId: "ev_om_prune_done" }),
        p.deliver({ messageId: "om_prune_done", eventId: "ev_om_prune_done_again" }),
        getDb().transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: pending.id, at: new Date() })),
      ]);
      const result = await prune;
      assert.equal(result.compacted, 1, "only the finished row");
      assert.deepEqual([byEvent.outcome, byMessage.outcome], ["duplicate", "duplicate"]);
      assert.equal(registered?.state, "waiting", "the row that could still register a wait was kept and registered");
      assert.equal((await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.id, finished.id))).length, 0);
      assert.equal((await getDb().select().from(feishuIngressDedupe).where(eq(feishuIngressDedupe.eventId, finished.eventId))).length, 1);
      assert.equal((await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.id, pending.id))).length, 1);
      const [after] = await getDb().select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, finished.partitionId));
      assert.equal(after!.lastPosition, before!.lastPosition, "no redelivery took a position");
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F3 inbox: an unpaired first delivery still committing, a new pair and Feishu's retry overlapping: only the discard receipt, never a stored body", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("unpaired") } });
    try {
      const p = await pairedIngress(fake, "oc_unpaired_main");
      // The first delivery's transaction stays open 800 ms after writing its receipt.
      const slowDb = new Proxy(getDb(), {
        get(target, key, receiver) {
          if (key === "transaction") {
            return (run: Parameters<ReturnType<typeof getDb>["transaction"]>[0]) => target.transaction(async (tx) => {
              const result = await run(tx);
              await tx.execute(sql`SELECT pg_sleep(0.8)`);
              return result;
            });
          }
          return Reflect.get(target, key, receiver);
        },
      }) as ReturnType<typeof getDb>;
      const event = { messageId: "om_unpaired_race", eventId: "ev_unpaired_race", chatId: "oc_unpaired_later" };
      const first = p.deliverWith(p.handlerFor(slowDb), event);
      await sleep(150);
      await p.pairChat("oc_unpaired_later");
      const retry = await p.deliver(event);
      const original = await first;
      assert.deepEqual([original.outcome, retry.outcome], ["discarded_unpaired", "duplicate"]);
      assert.equal((await getDb().select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, "ev_unpaired_race"))).length, 0, "no body stored");
      const receipts = await getDb().select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.providerEventId, "ev_unpaired_race"));
      assert.deepEqual(receipts.map((row) => row.outcomeReason), ["conversation_unpaired"]);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

// ── F4 (peng #71/#72): the thread-root wait on the real inbound path ──
// Callbacks through the real F3 handler, then the real inbound runtime
// (feishuBridgeInboundRuntime.ts: the inbox worker and the shared worker's
// Feishu loop), two of them on separate connections where it is a race.

async function pairedInbound(fake: FakeFeishuServer, chatId: string) {
  const p = await pairedIngress(fake, chatId);
  const [binding] = await getDb().select().from(externalChannelBindings).where(and(
    eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatId)));
  await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: binding!.bindingEpoch + 1 })
    .where(eq(externalChannelBindings.id, binding!.id));
  await enableFeishuLaunchFlag(getDb());
  return { ...p, bindingId: binding!.id };
}

function inboundRuntime(cipher: Parameters<typeof createFeishuInboundRuntime>[0]["cipher"], offset: { ms: number }, batch?: number) {
  return createFeishuInboundRuntime({ db: getDb(), cipher, environment: "test", now: () => new Date(Date.now() + offset.ms), log: () => undefined, ...(batch ? { batch } : {}) });
}

async function runUntilIdle(runtime: ReturnType<typeof createFeishuInboundRuntime>) {
  for (let round = 0; round < 20; round += 1) {
    const pass = await runtime.runOnce();
    if (pass.ingress.length === 0 && pass.shared === 0) return;
  }
}

const repliesWith = async (content: string) => getDb().select().from(messages).where(sql`${messages.content} LIKE ${`%${content}`}`);

test("F4 thread on the real path: the root's commit and the reply's timeout racing at the deadline leave exactly one reply; a later root sends nothing again", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4race") } });
    try {
      const chatId = "oc_f4_race";
      const p = await pairedInbound(fake, chatId);
      const outcomes: string[] = [];
      for (let round = 0; round < 6; round += 1) {
        const offset = { ms: 0 };
        const a = inboundRuntime(p.cipher, offset);
        const b = inboundRuntime(p.cipher, offset);
        const root = `om_f4_root_${round}`;
        const replyText = `reply-${round}-${randomUUID()}`;
        assert.equal((await p.deliverText({ messageId: `om_f4_reply_${round}`, text: replyText, rootId: root })).outcome, "accepted");
        await runUntilIdle(a);
        const [wait] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.providerRootId, root));
        assert.equal(wait?.state, "waiting");
        // Both workers at the deadline (alternately just before and just after it), the root arriving now.
        offset.ms = wait!.deadlineAt.getTime() - Date.now() + (round % 2 === 0 ? -150 : 150);
        assert.equal((await p.deliverText({ messageId: root, text: `root-${round}` })).outcome, "accepted");
        await Promise.all([runUntilIdle(a), runUntilIdle(b)]);
        offset.ms += FEISHU_THREAD_ROOT_WAIT_MS;
        await Promise.all([runUntilIdle(a), runUntilIdle(b)]);
        const replies = await repliesWith(replyText);
        assert.equal(replies.length, 1, `round ${round}: exactly one reply`);
        const [settled] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, wait!.id));
        const [rootLink] = await getDb().select().from(externalMessageLinks).where(eq(externalMessageLinks.providerMessageId, root));
        const [replyChannel] = await getDb().select().from(channels).where(eq(channels.id, replies[0]!.channelId));
        if (settled!.state === "root_linked") {
          assert.equal(replyChannel!.parentMessageId, rootLink!.raftMessageId, `round ${round}: linked, so in the root's thread`);
          assert.equal(replies[0]!.content, replyText);
        } else {
          assert.equal(settled!.state, "timed_out");
          assert.equal(replyChannel!.type === "thread", false, `round ${round}: timed out, so top-level`);
          assert.equal(replies[0]!.content, `${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\n${replyText}`);
        }
        assert.ok(settled!.deliveredAt);
        outcomes.push(settled!.state);
        // A redelivered root (lost acknowledgement) sends nothing again.
        await p.deliverText({ messageId: root, text: `root-${round}` });
        await runUntilIdle(a);
        assert.equal((await repliesWith(replyText)).length, 1);
        assert.equal((await getDb().select().from(messages).where(eq(messages.content, `root-${round}`))).length, 1);
      }
      assert.ok(outcomes.includes("root_linked") || outcomes.includes("timed_out"), outcomes.join(","));
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F4 thread on the real path: a worker that dies holding the reply's lease is recovered by another after the lease: one reply, in the thread", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4restart") } });
    try {
      const chatId = "oc_f4_restart";
      const p = await pairedInbound(fake, chatId);
      const offset = { ms: 0 };
      // One row a pass, so the test can stop it between the root's commit and the reply's.
      const first = inboundRuntime(p.cipher, offset, 1);
      const replyText = `restart-reply-${randomUUID()}`;
      await p.deliverText({ messageId: "om_f4_r_reply", text: replyText, rootId: "om_f4_r_root" });
      await runUntilIdle(first);
      await p.deliverText({ messageId: "om_f4_r_root", text: "restart root" });
      // The root commits and settles the wait; then a worker takes the reply's lease and dies before committing.
      await first.runOnce();
      const [replyShared] = await getDb().select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, "om_f4_r_reply"));
      assert.equal(replyShared!.status, "queued", "the root committed, the reply not yet");
      const [settledWait] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.providerRootId, "om_f4_r_root"));
      assert.equal(settledWait!.state, "root_linked", "the root's commit settled the wait, durably, before any reply commit");
      await getDb().update(externalInboundEvents).set({ status: "processing", leaseOwner: "dead-worker", leaseExpiresAt: new Date(Date.now() + 30_000), leaseGeneration: replyShared!.leaseGeneration + 1 })
        .where(eq(externalInboundEvents.id, replyShared!.id));
      const second = inboundRuntime(p.cipher, offset);
      await runUntilIdle(second);
      assert.equal((await repliesWith(replyText)).length, 0, "not while the dead worker's lease holds");
      offset.ms = 60_000;
      await runUntilIdle(second);
      const replies = await repliesWith(replyText);
      assert.equal(replies.length, 1);
      const [rootLink] = await getDb().select().from(externalMessageLinks).where(eq(externalMessageLinks.providerMessageId, "om_f4_r_root"));
      const [replyChannel] = await getDb().select().from(channels).where(eq(channels.id, replies[0]!.channelId));
      assert.equal(replyChannel!.parentMessageId, rootLink!.raftMessageId);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F4 thread on the real path: a waiting reply whose pair is removed and re-paired to another channel, racing its own timeout, never lands in the new channel", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4rebind") } });
    try {
      const chatId = "oc_f4_rebind";
      const p = await pairedInbound(fake, chatId);
      const offset = { ms: 0 };
      const runtime = inboundRuntime(p.cipher, offset);
      const replyText = `rebind-reply-${randomUUID()}`;
      await p.deliverText({ messageId: "om_f4_b_reply", text: replyText, rootId: "om_f4_b_root" });
      await runUntilIdle(runtime);
      const [wait] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.providerRootId, "om_f4_b_root"));
      offset.ms = wait!.deadlineAt.getTime() - Date.now() + 50;
      const [binding] = await getDb().select().from(externalChannelBindings).where(eq(externalChannelBindings.id, p.bindingId));
      // The timeout commit and the unpair + re-pair on separate connections.
      const [, newChannelId] = await Promise.all([
        runUntilIdle(runtime),
        (async () => {
          await p.unpair(binding!.bindingEpoch);
          return p.repairTo(chatId);
        })(),
      ]);
      await runUntilIdle(runtime);
      const replies = await repliesWith(replyText);
      assert.ok(replies.every((reply) => reply.channelId !== newChannelId), "never in the new channel");
      assert.ok(replies.length <= 1);
      const [ended] = await getDb().select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, wait!.id));
      if (replies.length === 0) assert.equal(ended!.state, "binding_changed");
      else assert.equal(replies[0]!.channelId, p.channelId, "committed before the unpair, in the old channel");
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

/** Hand every queued inbox row of the registration to the shared queue (the inbox loop only). */
async function handOffOnly(cipher: Parameters<typeof createFeishuInboundRuntime>[0]["cipher"], count: number) {
  const inbox = createFeishuInboundWorker({ db: getDb(), cipher, environment: "test", leaseOwner: `inbox-${randomUUID()}` });
  for (let index = 0; index < count; index += 1) assert.equal((await inbox.processOnce()).kind, "handed_off");
}

/** Wait until `n` more sessions of this database wait on a lock than before. */
async function waitForLockWaiters(client: pg.Client, n: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((result.rows[0]?.n ?? 0) >= n) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${n} sessions ever waited on a lock`);
}

test("F4 disconnect racing delivery on the real path: no deadlock; each message is either committed before the disconnect or ended by it, never after", async () => {
  await withRealPg(async () => {
    for (let round = 0; round < 4; round += 1) {
      const fake = await createFakeFeishuServer({ app: { appId: appIdFor(`f4disc${round}`) } });
      try {
        const chatId = `oc_f4_disc_${round}`;
        const p = await pairedInbound(fake, chatId);
        const offset = { ms: 0 };
        const texts = [0, 1, 2].map((index) => `disc-${round}-${index}-${randomUUID()}`);
        for (const [index, body] of texts.entries()) await p.deliverText({ messageId: `om_f4_disc_${round}_${index}`, text: body });
        // Only the hand-off first: the race is the shared worker's commits against the disconnect.
        await handOffOnly(p.cipher, 3);
        const queued = await getDb().select().from(externalInboundEvents).where(and(
          eq(externalInboundEvents.appRegistrationId, p.registrationId), eq(externalInboundEvents.status, "queued")));
        assert.equal(queued.length, 3, "all three handed off and still queued");
        const workers = [inboundRuntime(p.cipher, offset), inboundRuntime(p.cipher, offset)];
        const settled = await Promise.allSettled([
          runUntilIdle(workers[0]!),
          runUntilIdle(workers[1]!),
          (async () => {
            await sleep(round * 15);
            return p.disconnect();
          })(),
        ]);
        for (const [index, outcome] of settled.entries()) {
          assert.equal(outcome.status, "fulfilled", `round ${round}: party ${index} finished (no deadlock): ${outcome.status === "rejected" ? String(outcome.reason) : ""}`);
        }
        await Promise.all(workers.map((worker) => runUntilIdle(worker)));
        const shared = await getDb().select().from(externalInboundEvents).where(and(
          eq(externalInboundEvents.provider, "feishu"), eq(externalInboundEvents.appRegistrationId, p.registrationId)));
        for (const row of shared) {
          assert.ok(row.status === "committed" || (row.status === "revoked" && row.outcomeReason === "registration_disconnected"),
            `round ${round}: ${row.status} ${row.outcomeReason}`);
        }
        const committed = shared.filter((row) => row.status === "committed").length;
        const messagesIn = (await getDb().select().from(messages).where(eq(messages.channelId, p.channelId)))
          .filter((message) => texts.includes(message.content)).length;
        assert.equal(messagesIn, committed, `round ${round}: a Raft message for exactly each committed event`);
      } finally {
        await fake.close();
      }
    }
  });
}, TIMEOUT_MS);

test("F4 disconnect and delivery in a fixed order on the real path (peng #72): delivery first leaves one message, also after a retry; disconnect first leaves a revoked event and no message", async () => {
  await withRealPg(async () => {
    const observer = new pg.Client({ connectionString: REAL_PG_URL });
    await observer.connect();
    try {
      for (const deliveryFirst of [true, false]) {
        const fake = await createFakeFeishuServer({ app: { appId: appIdFor(deliveryFirst ? "f4dfirst" : "f4xfirst") } });
        try {
          const chatId = `oc_f4_order_${deliveryFirst}`;
          const p = await pairedInbound(fake, chatId);
          const body = `order-${deliveryFirst}-${randomUUID()}`;
          await p.deliverText({ messageId: `om_f4_order_${deliveryFirst}`, text: body });
          await handOffOnly(p.cipher, 1);
          const [event] = await getDb().select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, `om_f4_order_${deliveryFirst}`));
          assert.equal(event!.status, "queued");
          // A third transaction holds the registration row, so both parties queue behind it in the order started.
          const holder = new pg.Client({ connectionString: REAL_PG_URL });
          await holder.connect();
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM external_app_registrations WHERE id = $1 FOR UPDATE", [p.registrationId]);
          const baseline = (await observer.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0]!.n;
          const worker = inboundRuntime(p.cipher, { ms: 0 });
          const deliver = () => worker.runOnce();
          const disconnect = () => p.disconnect();
          const first = deliveryFirst ? deliver() : disconnect();
          await waitForLockWaiters(observer, baseline + 1);
          const second = deliveryFirst ? disconnect() : deliver();
          await waitForLockWaiters(observer, baseline + 2);
          await holder.query("COMMIT");
          await holder.end();
          const results = await Promise.allSettled([first, second]);
          for (const outcome of results) assert.equal(outcome.status, "fulfilled", String(outcome.status === "rejected" ? outcome.reason : ""));
          // A retry (the worker again, after the lease) changes nothing.
          await runUntilIdle(inboundRuntime(p.cipher, { ms: 120_000 }));
          const [after] = await getDb().select().from(externalInboundEvents).where(eq(externalInboundEvents.id, event!.id));
          const landed = (await getDb().select().from(messages).where(eq(messages.content, body))).length;
          if (deliveryFirst) {
            assert.deepEqual([after!.status, landed], ["committed", 1], "delivery first: one message, also after a retry");
          } else {
            assert.deepEqual([after!.status, after!.outcomeReason, landed], ["revoked", "registration_disconnected", 0], "disconnect first: nothing written");
          }
        } finally {
          await fake.close();
        }
      }
    } finally {
      await observer.end();
    }
  });
}, TIMEOUT_MS);

test("F4b member sync on the real path: two groups of one install sharing 32 members, listed in opposite orders, refreshed at once: both succeed (no deadlock)", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4bshared") } });
    try {
      const p = await pairedInbound(fake, "oc_f4b_a");
      await p.pairChat("oc_f4b_b");
      await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null })
        .where(and(eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, "oc_f4b_b")));
      const shared = Array.from({ length: 32 }, (_, n) => ({ openId: `ou_shared${String(n).padStart(4, "0")}`, name: `S${n}`, tenantKey: fake.app.tenantKey }));
      fake.chats.get("oc_f4b_a")!.members = [...shared];
      fake.chats.get("oc_f4b_b")!.members = [...shared].reverse();
      const bindings = await getDb().select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.state, "active")));
      assert.equal(bindings.length, 2);
      for (let round = 0; round < 3; round += 1) {
        const syncs = bindings.map(() => {
          const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
          return createFeishuMemberSync({ db: getDb(), api, tokens: createFeishuTenantTokenCache({ db: getDb(), cipher: p.cipher, api }), claims: createFeishuSyncClaims() });
        });
        const outcomes = await Promise.all(bindings.map((binding, index) => syncs[index]!.syncPair(binding.id)));
        assert.deepEqual(outcomes, ["synced", "synced"], `round ${round}`);
      }
      const rows = await getDb().select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.appRegistrationId, p.registrationId));
      assert.equal(rows.filter((row) => row.state === "active").length, 64);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F4b group read on the real path: a read whose deadline passes while its transaction waits for the binding writes nothing (no privacy, no checked-mark)", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4bstale") } });
    try {
      const p = await pairedInbound(fake, "oc_f4b_stale");
      const [binding] = await getDb().select().from(externalChannelBindings).where(eq(externalChannelBindings.id, p.bindingId));
      const proof = new Date(Date.now() + 3_600_000);
      await getDb().update(externalChannelBindings).set({ privacyClass: "public", privacyFreshUntil: proof }).where(eq(externalChannelBindings.id, binding!.id));
      fake.chats.get("oc_f4b_stale")!.chatType = "private"; // the read sees a mismatch: it would cut the proof
      const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
      const claims = createFeishuSyncClaims();
      const sync = createFeishuMemberSync({ db: getDb(), api, tokens: createFeishuTenantTokenCache({ db: getDb(), cipher: p.cipher, api }), claims });
      // Another transaction holds the binding row past the read's deadline.
      const holder = new pg.Client({ connectionString: REAL_PG_URL });
      await holder.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM external_channel_bindings WHERE id = $1 FOR UPDATE", [binding!.id]);
      const syncing = sync.syncPair(binding!.id, { deadlineMs: 1_500 });
      await sleep(2_500);
      await holder.query("COMMIT");
      await holder.end();
      assert.equal(await syncing, "chat_unverified");
      const [after] = await getDb().select().from(externalChannelBindings).where(eq(externalChannelBindings.id, binding!.id));
      assert.equal(after!.privacyFreshUntil.getTime(), proof.getTime(), "the stale read did not touch the newer proof");
      assert.equal(await claims.isMarked(feishuPairGenerationKey("chat-checked", { bindingId: binding!.id, bindingEpoch: after!.bindingEpoch, connectionEpoch: after!.connectionEpoch })), false);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F4b batched member writes on the real path (peng #73): group A's 250-member refresh (three batches, half its members new) races hand-offs in group B of the same install that write the same members one by one, an existing member then a new one: both succeed", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4bbatch") } });
    try {
      const chatA = "oc_f4b_batch_a";
      const chatB = "oc_f4b_batch_b";
      const p = await pairedInbound(fake, chatA);
      await p.pairChat(chatB);
      await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null })
        .where(and(eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const [bindingB] = await getDb().select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const openId = (n: number) => `ou_batch${String(n).padStart(5, "0")}`;
      const member = (n: number, name: string) => ({ openId: openId(n), name, tenantKey: fake.app.tenantKey });
      const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
      const sync = () => createFeishuMemberSync({ db: getDb(), api, tokens: createFeishuTenantTokenCache({ db: getDb(), cipher: p.cipher, api }), claims: createFeishuSyncClaims() });
      let delivered = 0;
      for (let round = 0; round < 4; round += 1) {
        const block = Array.from({ length: 250 }, (_, n) => round * 1000 + n);
        // The odd members of this round's block exist already, from an earlier list of group A.
        fake.chats.get(chatA)!.members = block.filter((n) => n % 2 === 1).map((n) => member(n, `Old ${n}`));
        assert.equal(await sync().syncPair(p.bindingId), "synced");
        fake.chats.get(chatA)!.members = block.map((n) => member(n, `New ${n}`));
        // Group B's hand-offs each write an existing member, then a new one right after it (open_id order), inside
        // one of A's batches or across a batch edge (99|100, 199|200): the order a lock-order regression deadlocks on.
        for (const n of [1, 3, 49, 51, 97, 99, 101, 147, 149, 151, 197, 199, 201, 247]) {
          const a = round * 1000 + n;
          const accepted = await p.deliverMentions({
            chatId: chatB, messageId: `om_f4b_batch_${round}_${n}`, senderOpenId: openId(a),
            mentions: [{ openId: openId(a + 1), name: `B ${a + 1}` }],
          });
          assert.equal(accepted.outcome, "accepted");
          delivered += 1;
        }
        const runtime = inboundRuntime(p.cipher, { ms: 0 });
        const [outcome] = await Promise.all([sync().syncPair(p.bindingId), runUntilIdle(runtime)]);
        assert.equal(outcome, "synced", `round ${round}`);
      }
      const posted = await getDb().select().from(messages).where(and(eq(messages.channelId, bindingB!.channelId), eq(messages.senderType, "external_projection")));
      assert.equal(posted.length, delivered, "every hand-off in group B committed");
      const actors = await getDb().select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, p.registrationId));
      assert.equal(actors.length, 1000);
      const active = await getDb().select().from(externalAddressabilityProjections).where(and(
        eq(externalAddressabilityProjections.bindingId, p.bindingId), eq(externalAddressabilityProjections.state, "active")));
      assert.equal(active.length, 250, "group A lists the last round's block");
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F4b batched member writes on the real path (peng #73): a hand-off in group B holding an existing member and then writing a new one meets group A's refresh batch holding both: both commit (the batch locks in open_id order and does not hold the new member while waiting)", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f4bmeet") } });
    try {
      const chatA = "oc_f4b_meet_a";
      const chatB = "oc_f4b_meet_b";
      const p = await pairedInbound(fake, chatA);
      await p.pairChat(chatB);
      await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null })
        .where(and(eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const [bindingB] = await getDb().select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const [install] = await getDb().select().from(externalAppInstalls).where(eq(externalAppInstalls.id, bindingB!.installId));
      const openId = (n: number) => `ou_meet${String(n).padStart(5, "0")}`;
      const member = (n: number, name: string) => ({ openId: openId(n), name, tenantKey: fake.app.tenantKey });
      const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
      const sync = () => createFeishuMemberSync({ db: getDb(), api, tokens: createFeishuTenantTokenCache({ db: getDb(), cipher: p.cipher, api }), claims: createFeishuSyncClaims() });
      // For each spot (inside a batch, and across the edge of the first two), the member at `n` exists and `n + 1` is new.
      for (const [spot, k] of [41, 99, 149].entries()) {
        // Each spot its own block of members: all of them new but one.
        const n = spot * 1000 + k;
        const existing = openId(n);
        const fresh = openId(n + 1);
        fake.chats.get(chatA)!.members = [member(n, `Old ${n}`)];
        assert.equal(await sync().syncPair(p.bindingId), "synced");
        fake.chats.get(chatA)!.members = Array.from({ length: 200 }, (_, j) => member(spot * 1000 + j, `New ${spot * 1000 + j}`));
        let lockedExisting: () => void = () => undefined;
        const existingLocked = new Promise<void>((resolve) => { lockedExisting = resolve; });
        let release: () => void = () => undefined;
        const proceed = new Promise<void>((resolve) => { release = resolve; });
        // Group B's hand-off writer: holds B's pair FOR SHARE (as the hand-off does), the existing member, then the new one.
        const handoff = getDb().transaction(async (tx) => {
          await tx.select({ id: externalChannelBindings.id }).from(externalChannelBindings).where(eq(externalChannelBindings.id, bindingB!.id)).for("share");
          const at = new Date();
          const input = { registrationId: p.registrationId, installId: bindingB!.installId, tenantKey: install!.providerAuthorityId, at };
          // The sender, named by nothing in the message: locked (FOR UPDATE), not rewritten.
          await upsertFeishuActor(tx, { ...input, openId: existing, name: null });
          lockedExisting();
          await proceed;
          await upsertFeishuActor(tx, { ...input, openId: fresh, name: `B ${n + 1}` });
        });
        await existingLocked;
        const syncing = sync().syncPair(p.bindingId);
        // The refresh reaches the existing member and waits there, in its member upsert (`WITH v(id, open_id, name)`;
        // pg_stat_activity keeps only the first 1 KB of a statement).
        let waited = false;
        let seen = "";
        try {
          for (let poll = 0; poll < 50 && !waited; poll += 1) {
            await sleep(100);
            const activity = await getDb().execute(sql`SELECT wait_event_type, left(query, 60) AS query,
              query LIKE '%WITH v(id, open_id, name) AS (VALUES%' AS upsert, cardinality(pg_blocking_pids(pid)) AS blockers FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
            const rows = (activity as unknown as { rows: Array<{ wait_event_type: string | null; query: string; upsert: boolean; blockers: number }> }).rows;
            seen = JSON.stringify(rows);
            waited = rows.some((row) => row.wait_event_type === "Lock" && row.blockers > 0 && row.upsert);
          }
        } finally {
          release();
          await handoff;
        }
        assert.ok(waited, `the refresh met the hand-off at the member rows (spot ${n}): ${seen}`);
        assert.equal(await syncing, "synced", `spot ${n}`);
        const names = await getDb().select({ id: externalActorProjections.externalActorId, name: externalActorProjections.displayName })
          .from(externalActorProjections).where(and(eq(externalActorProjections.appRegistrationId, p.registrationId),
            inArray(externalActorProjections.externalActorId, [existing, fresh])));
        assert.deepEqual(names.map((row) => row.name).sort(), [`New ${n}`, `New ${n + 1}`], "the refresh, which committed last, named both");
      }
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);

test("F5a mention facts on the real path (peng #73): a message in group B picking two members in reverse order meets group A's refresh holding the first of them (the sync's open_id order): both commit, two facts, no deadlock", async () => {
  await withRealPg(async () => {
    const fake = await createFakeFeishuServer({ app: { appId: appIdFor("f5afacts") } });
    try {
      const chatA = "oc_f5a_facts_a";
      const chatB = "oc_f5a_facts_b";
      const p = await pairedInbound(fake, chatA);
      await p.pairChat(chatB);
      await getDb().update(externalChannelBindings).set({ state: "active", stateReason: null })
        .where(and(eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const [bindingB] = await getDb().select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.registrationId, p.registrationId), eq(externalChannelBindings.providerConversationId, chatB)));
      const people = [{ openId: "ou_lockorder01", name: "Alpha" }, { openId: "ou_lockorder02", name: "Beta" }]
        .map((person) => ({ ...person, tenantKey: fake.app.tenantKey }));
      fake.chats.get(chatA)!.members = [...people];
      fake.chats.get(chatB)!.members = [...people];
      const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
      const sync = () => createFeishuMemberSync({ db: getDb(), api, tokens: createFeishuTenantTokenCache({ db: getDb(), cipher: p.cipher, api }), claims: createFeishuSyncClaims() });
      assert.equal(await sync().syncPair(p.bindingId), "synced");
      assert.equal(await sync().syncPair(bindingB!.id), "synced");
      const actors = await getDb().select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, p.registrationId));
      const id = (openId: string) => actors.find((actor) => actor.externalActorId === openId)!.id;

      // Group A's refresh, as the member sync locks: the first member (open_id order), then the second.
      let lockedFirst: () => void = () => undefined;
      const firstLocked = new Promise<void>((resolve) => { lockedFirst = resolve; });
      let release: () => void = () => undefined;
      const proceed = new Promise<void>((resolve) => { release = resolve; });
      const refresh = getDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM external_actor_projections WHERE id = ${id("ou_lockorder01")} FOR UPDATE`);
        lockedFirst();
        await proceed;
        await tx.execute(sql`SELECT id FROM external_actor_projections WHERE id = ${id("ou_lockorder02")} FOR UPDATE`);
      });
      await firstLocked;
      const { broadcastAndDeliver } = await import("./messageService");
      const { withChannelDelivery } = await import("../test/orchestratorStub");
      const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
      const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
      const [owner] = await getDb().select().from(users).where(eq(users.id, p.ownerId));
      const sending = broadcastAndDeliver(io, orchestrator, {
        channelId: bindingB!.channelId, senderType: "user", senderId: p.ownerId, senderName: owner!.name,
        content: "@Beta and @Alpha", mentions: [{ type: "external", id: id("ou_lockorder02"), name: "Beta" }, { type: "external", id: id("ou_lockorder01"), name: "Alpha" }],
      });
      let waited = false;
      try {
        for (let poll = 0; poll < 50 && !waited; poll += 1) {
          await sleep(100);
          const activity = await getDb().execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`);
          waited = Number((activity as unknown as { rows: Array<{ n: number }> }).rows[0]?.n ?? 0) > 0;
        }
      } finally {
        release();
        await refresh;
      }
      assert.ok(waited, "the message's transaction waited on the refresh's member");
      const message = await sending;
      const facts = await getDb().select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, message.id));
      assert.deepEqual(facts.map((fact) => fact.externalActorId).sort(), ["ou_lockorder01", "ou_lockorder02"]);
    } finally {
      await fake.close();
    }
  });
}, TIMEOUT_MS);
