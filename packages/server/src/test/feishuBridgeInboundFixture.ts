// A paired Feishu group for the inbound tests (F4): connected and paired
// through the real control plane against the fake Feishu server, the pair
// enabled, `feishu_bridge_v0` on, callbacks delivered through the real F3
// handler (signed and encrypted by the fake's event sender), and the real
// inbound runtime (both loops) on a clock the test moves.
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../db/index";
import { agents, channelAgents, channels, externalAppIngressEndpoints, externalChannelBindings, externalInboundEvents, featureFlags } from "../db/schema";
import { createFeishuInboundAttachmentWorkerDependencies } from "../services/feishuInboundAttachmentAdapter";
import type { StorageBackend } from "../services/storageService";
import { FEISHU_BRIDGE_FEATURE_FLAG_KEY, FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createFeishuIngressHandler, type FeishuIngressResult } from "../services/feishuBridgeIngress";
import { createFeishuIngressLimiter } from "../services/feishuBridgeIngressRateLimit";
import { createFeishuInboundRuntime } from "../services/feishuBridgeInboundRuntime";
import { createFeishuSyncClaims, type FeishuSyncClaims } from "../services/feishuBridgeSyncClaims";
import type { FakeFeishuServer, FeishuEventSender } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuEventSender } from "../services/feishuBridgeFakeServer.testkit";
import { revealAllChannelForTest } from "./allChannelFixture";
import { createFeishuTestRuntime, fakeAppCredentials, type FeishuTestRuntime } from "./feishuBridgeFixture";
import type { createSeed } from "./integration/seed";

type Seed = ReturnType<typeof createSeed>;

export interface FeishuInboundHarness {
  db: Database;
  runtime: FeishuTestRuntime;
  credentials: ReturnType<typeof fakeAppCredentials>;
  registrationId: string;
  endpointId: string;
  serverId: string;
  ownerId: string;
  channelId: string;
  bindingId: string;
  chatId: string;
  sender: FeishuEventSender;
  /** Every log line the ingress handler and the inbound runtime wrote. */
  logs: string[];
  /** Messages the shared worker committed, in order (onMessageCommitted). */
  committed: string[];
  /** ③ Raft messages whose reactions a Feishu reaction changed, in order (onReactionCommitted). */
  reactionsCommitted: string[];
  /** The inbound runtime's clock: the wall clock plus what the test moved it by. */
  now(): Date;
  advance(ms: number): void;
  deliver(payload: Record<string, unknown>): Promise<FeishuIngressResult>;
  /** A fresh inbound runtime (a restart: a new lease owner, nothing in memory). */
  restart(): void;
  /** Run both loops until neither has work (bounded). */
  drain(): Promise<void>;
  addAgent(name: string): Promise<string>;
  /** The current inbound runtime (its member sync and maintenance pass, F4b). */
  inbound(): ReturnType<typeof createFeishuInboundRuntime>;
  /** The member sync's claims, shared by every runtime of this harness (the replicas' Redis), on its clock. */
  claims: FeishuSyncClaims;
  /** ② inbound (with `attachments`): what the attachment worker stored, by storage key. */
  stored: Map<string, Buffer>;
  /**
   * ② inbound: run both loops and the attachment worker until nothing is left to do. A message waiting for its
   * files is claimed again 30 s after it was released: the clock moves on between passes.
   */
  drainWithFiles(): Promise<void>;
}

export async function enableFeishuLaunchFlag(db: Database): Promise<void> {
  await db.insert(featureFlags).values({
    key: FEISHU_BRIDGE_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    defaultEnabled: true,
    enabled: true,
    salt: "feishu-inbound-test",
  }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true, enabled: true, killSwitch: false } });
}

/** ② inbound: `feishu_bridge_inbound_files_v0` for every server (on: files are handed off as attachments). */
export async function setFeishuInboundFilesFlag(db: Database, on: boolean): Promise<void> {
  await db.insert(featureFlags).values({
    key: FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    defaultEnabled: on,
    enabled: on,
    salt: "feishu-inbound-files-test",
  }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on, enabled: on, killSwitch: false } });
}

export async function createFeishuInboundHarness(seed: Seed, db: Database, fake: FakeFeishuServer, options: {
  chatId: string;
  /** Leave the pair as pairing left it (paused, waiting for preflight). */
  keepPending?: boolean;
  /** One keyring for every registration, as a deployment has (a second harness in the same test). */
  cipher?: FeishuTestRuntime["cipher"];
  /** The inbound runtime's token cache (the control plane keeps its own): e.g. one that never answers. */
  inboundTokens?: FeishuTestRuntime["tokens"];
  /** The hand-off's member-sync deadline. */
  memberSyncTimeoutMs?: number;
  /** Pair the server's #all, revealed as a team's is (its agents are the server's, with no channel_agents rows). */
  pairAllChannel?: boolean;
  /**
   * ② inbound: run the Feishu inbound attachment worker (memory storage; this plan file limit, default 20 MB) and
   * turn `feishu_bridge_inbound_files_v0` on, unless `filesFlag` is false.
   */
  attachments?: {
    maximumFileSizeBytes?: number;
    filesFlag?: boolean;
    /** Called inside each object-storage write, before it lands (a slow write). */
    onPut?: () => void | Promise<void>;
  };
}): Promise<FeishuInboundHarness> {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  let channel: { id: string };
  if (options.pairAllChannel) {
    await revealAllChannelForTest(server.id, db);
    const [all] = await db.select({ id: channels.id }).from(channels)
      .where(and(eq(channels.serverId, server.id), eq(channels.name, "all"), eq(channels.type, "channel")));
    if (!all) throw new Error("the server has no #all to reveal");
    channel = all;
  } else {
    channel = await seed.channel({ server, members: [owner] });
  }
  const runtime = createFeishuTestRuntime(db, fake, options.cipher ? { cipher: options.cipher } : {});
  const credentials = fakeAppCredentials(fake);
  const as = { serverId: server.id, requestingUserId: owner.id };
  const { response } = await runtime.controlPlane.connect({ ...as, request: { ...credentials } });
  await runtime.controlPlane.pair({ ...as, raftChannelId: channel.id, feishuChatId: options.chatId });
  const registrationId = response.connection!.registrationId;
  const [endpoint] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, registrationId));
  const [binding] = await db.select().from(externalChannelBindings).where(and(
    eq(externalChannelBindings.registrationId, registrationId),
    eq(externalChannelBindings.providerConversationId, options.chatId),
  ));
  // Most suites start from an enabled pair (F6b's enable is tested in feishuBridgePairEnable.db.test.ts).
  if (!options.keepPending) {
    await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: binding!.bindingEpoch + 1 })
      .where(eq(externalChannelBindings.id, binding!.id));
  }
  await enableFeishuLaunchFlag(db);
  if (options.attachments) await setFeishuInboundFilesFlag(db, options.attachments.filesFlag ?? true);
  const sender = createFeishuEventSender({
    encryptKey: credentials.encryptKey,
    verificationToken: credentials.verificationToken,
    appId: credentials.appId,
    tenantKey: fake.app.tenantKey,
  });
  const logs: string[] = [];
  const committed: string[] = [];
  const reactionsCommitted: string[] = [];
  let offsetMs = 0;
  const now = () => new Date(Date.now() + offsetMs);
  const ingress = createFeishuIngressHandler({
    db,
    cipher: runtime.cipher,
    limiter: createFeishuIngressLimiter(),
    isLaunchEnabled: async () => true,
    log: (line) => logs.push(line),
  });
  const claims = createFeishuSyncClaims({ nowMs: () => now().getTime() });
  const stored = new Map<string, Buffer>();
  const storage: StorageBackend = {
    async put(key, data) {
      await options.attachments?.onPut?.();
      stored.set(key, Buffer.from(data));
    },
    async get(key) {
      const value = stored.get(key);
      if (!value) throw new Error("missing");
      return Readable.from(value);
    },
    async delete(key) { stored.delete(key); },
  };
  const attachments = options.attachments
    ? createFeishuInboundAttachmentWorkerDependencies({
      db,
      cipher: runtime.cipher,
      api: runtime.api,
      tokens: options.inboundTokens ?? runtime.tokens,
      storage,
      maximumFileSizeBytes: async () => options.attachments!.maximumFileSizeBytes ?? 20 * 1024 * 1024,
      now,
    })
    : null;
  const build = () => createFeishuInboundRuntime({
    claims,
    db,
    cipher: runtime.cipher,
    environment: "test",
    api: runtime.api,
    tokens: options.inboundTokens ?? runtime.tokens,
    ...(options.memberSyncTimeoutMs ? { memberSyncTimeoutMs: options.memberSyncTimeoutMs } : {}),
    leaseOwner: `feishu-inbound-test:${randomUUID()}`,
    attachments,
    now,
    log: (line) => logs.push(line),
    onMessageCommitted: ({ messageId }) => { committed.push(messageId); },
    onReactionCommitted: ({ messageId }) => { reactionsCommitted.push(messageId); },
  });
  let inbound = build();
  return {
    db, runtime, credentials, registrationId, endpointId: endpoint!.id, serverId: server.id, ownerId: owner.id,
    channelId: channel.id, bindingId: binding!.id, chatId: options.chatId, sender, logs, committed, reactionsCommitted, now,
    advance: (ms) => { offsetMs += ms; },
    deliver: async (payload) => {
      const request = sender.request(payload);
      return ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.9" });
    },
    restart: () => { inbound = build(); },
    drain: async () => {
      for (let round = 0; round < 20; round += 1) {
        const pass = await inbound.runOnce();
        if (pass.ingress.length === 0 && pass.shared === 0) return;
      }
      throw new Error("Feishu inbound runtime did not settle");
    },
    inbound: () => inbound,
    claims,
    stored,
    drainWithFiles: async () => {
      for (let round = 0; round < 40; round += 1) {
        const pass = await inbound.runOnce();
        let files = 0;
        while ((await inbound.processAttachmentOnce()).kind !== "empty") {
          files += 1;
          if (files > 200) throw new Error("Feishu inbound attachment worker did not settle");
        }
        if (pass.ingress.length === 0 && pass.shared === 0 && files === 0) {
          const [waiting] = await db.select({ id: externalInboundEvents.id }).from(externalInboundEvents).where(and(
            eq(externalInboundEvents.provider, "feishu"),
            eq(externalInboundEvents.appRegistrationId, registrationId),
            inArray(externalInboundEvents.status, ["queued", "processing"]),
          )).limit(1);
          if (!waiting) return;
        }
        offsetMs += 31_000;
      }
      const events = await db.select({ status: externalInboundEvents.status, reason: externalInboundEvents.outcomeReason }).from(externalInboundEvents)
        .where(eq(externalInboundEvents.appRegistrationId, registrationId));
      throw new Error(`Feishu inbound runtime did not settle with files: ${JSON.stringify(events)} ${logs.slice(-10).join(" | ")}`);
    },
    addAgent: async (name) => {
      const [agent] = await db.insert(agents).values({ serverId: server.id, name, runtime: "codex" }).returning();
      await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent!.id });
      return agent!.id;
    },
  };
}
