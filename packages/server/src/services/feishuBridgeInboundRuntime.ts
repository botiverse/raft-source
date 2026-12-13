/**
 * The Feishu bridge's inbound loops (design "飞书 bridge MVP" 4.1; F4), one
 * per server process. `feishu_bridge_v0` gates callbacks and hand-offs; an
 * event already handed off commits while its pair is live:
 * 1. the Feishu inbound worker (feishuBridgeInboundWorker.ts): F3's callback
 *    inbox → the shared inbound queue, and lifecycle events → the pair;
 * 2. the shared inbound worker for Feishu rows only (providerScope "feishu"),
 *    with the Feishu decryptor and pair check below. The Slack runtime's
 *    loops never claim a Feishu row.
 * Every tick takes up to `batch` rows of each (design: 250 ms, 16 rows, as
 * slackVerifiedIngressRuntime.ts).
 * 3. ② inbound, when given its dependencies (feishuBridgeServerRuntime.ts):
 *    the inbound attachment worker for Feishu files only, on its own loop
 *    (a download never holds up the two above). A message with files is
 *    then handed off with them; without it, files keep their placeholders.
 */
import { randomUUID } from "node:crypto";

import { clearClockInterval, setClockInterval } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import type { Database } from "../db/index";
import { externalAppRegistrations, externalChannelBindings, type messages } from "../db/schema";
import {
  createExternalInboundAttachmentWorkerRuntime,
  processExternalInboundAttachmentOnce,
  type ExternalInboundAttachmentWorkerDependencies,
  type ExternalInboundAttachmentWorkerResult,
} from "./externalInboundAttachmentWorkerService";
import {
  processExternalInboundEventOnce,
  type ExternalInboundWorkerDependencies,
} from "./externalInboundWorkerService";
import { createFeishuInboundWorker, type FeishuIngressWorkResult } from "./feishuBridgeInboundWorker";
import type { FeishuOpenApi } from "./feishuBridgeOpenApi";
import type { FeishuBridgeSecretCipher, FeishuInboundPayloadAad } from "./feishuBridgeSecretCipher";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { installFeishuMemberRefresher } from "./feishuBridgeMemberRefresh";
import { createFeishuMemberSync } from "./feishuBridgeMemberSync";
import { createFeishuSyncClaims, type FeishuSyncClaims } from "./feishuBridgeSyncClaims";
import { feishuInboundPairState, FeishuPayloadKeyUnavailable } from "./feishuInboundSharedEvents";

export const FEISHU_INBOUND_INTERVAL_MS = 250;
export const FEISHU_INBOUND_BATCH = 16;
/** F4b: how often each process runs the member sweep and the daily chat check (claims keep it to one replica a pair). */
export const FEISHU_MEMBER_MAINTENANCE_INTERVAL_MS = 60_000;
/** Pairs one maintenance pass looks at (oldest first). */
export let FEISHU_MEMBER_MAINTENANCE_BATCH = 200;
/** Tests: a smaller page, to walk several. */
export function __setFeishuMemberMaintenanceBatchForTests(size: number): () => void {
  const previous = FEISHU_MEMBER_MAINTENANCE_BATCH;
  FEISHU_MEMBER_MAINTENANCE_BATCH = size;
  return () => { FEISHU_MEMBER_MAINTENANCE_BATCH = previous; };
}
/** The longest a hand-off waits for the member sync that names its sender. */
export const FEISHU_HANDOFF_MEMBER_SYNC_MS = 10_000;

export interface FeishuInboundRuntimeOptions {
  db: Database;
  cipher: FeishuBridgeSecretCipher;
  environment: "test" | "production";
  api?: FeishuOpenApi | null;
  tokens?: FeishuTenantTokenCache | null;
  leaseOwner?: string;
  intervalMs?: number;
  batch?: number;
  now?(): Date;
  log?(line: string): void;
  /** A Feishu message committed into Raft: show it in open clients and deliver it to the channel's Agents. */
  onMessageCommitted?(input: { eventId: string; messageId: string }): Promise<void> | void;
  /** ③ A Feishu person's reaction changed a Raft message's reactions: show it in open clients. */
  onReactionCommitted?(input: { eventId: string; messageId: string }): Promise<void> | void;
  onNotices?(notices: readonly (typeof messages.$inferSelect)[]): Promise<void> | void;
  /** F4b: the cross-replica claims of the member sync and chat check (Redis; memory without it). */
  claims?: FeishuSyncClaims;
  memberMaintenanceIntervalMs?: number;
  memberSyncTimeoutMs?: number;
  /** ② inbound: the Feishu inbound attachment worker's dependencies (adapter, storage, plan limit); null: none. */
  attachments?: ExternalInboundAttachmentWorkerDependencies | null;
  attachmentIntervalMs?: number;
}

/** The shared inbound worker's dependencies for a Feishu row. */
export function feishuSharedInboundDependencies(options: FeishuInboundRuntimeOptions): ExternalInboundWorkerDependencies {
  const log = options.log ?? ((line: string) => console.error(line));
  return {
    async decryptNormalizedPayload(request) {
      if (request.aad.provider !== "feishu" || request.aad.schemaVersion !== 5) throw new Error("Feishu inbound payload is not Feishu's");
      if (!options.cipher.holdsEnvelopeKey(request.envelopeKeyId)) throw new FeishuPayloadKeyUnavailable();
      const plaintext = options.cipher.openInboundPayload(request.aad as FeishuInboundPayloadAad, {
        encryptedPayload: request.ciphertext,
        envelopeKeyId: request.envelopeKeyId,
      });
      if (plaintext === null) throw new Error("Feishu inbound payload did not open");
      return plaintext;
    },
    async resolveCurrentRuntime(input) {
      const frozen = input.frozenAuthority;
      if (frozen.provider !== "feishu" || input.signal?.aborted) return null;
      // The pair the event was handed off for, still live: its frozen coordinates are the authority. The
      // launch switch is not read here: it stops callbacks and hand-offs, while what was already handed off
      // still commits, so switching it off drains the shared queue without loss (rollback precondition
      // feishu-bridge-inbound-r1, peng #72).
      const state = await feishuInboundPairState(options.db, frozen, { lock: false });
      return state === "active" ? { ...frozen } : null;
    },
    ...(options.onMessageCommitted ? { onMessageCommitted: options.onMessageCommitted } : {}),
    onMessageCommittedError: (error: unknown) => {
      log(`[feishu-bridge] inbound realtime_failed ${error instanceof Error ? error.name : "error"}`);
    },
    ...(options.onReactionCommitted ? { onReactionCommitted: options.onReactionCommitted } : {}),
    onReactionCommittedError: (error: unknown) => {
      log(`[feishu-bridge] inbound reaction_realtime_failed ${error instanceof Error ? error.name : "error"}`);
    },
    ...(options.now ? { now: options.now } : {}),
  };
}

export function createFeishuInboundRuntime(options: FeishuInboundRuntimeOptions) {
  const leaseOwner = options.leaseOwner ?? `feishu-inbound:${randomUUID()}`;
  const batch = options.batch ?? FEISHU_INBOUND_BATCH;
  const intervalMs = options.intervalMs ?? FEISHU_INBOUND_INTERVAL_MS;
  const log = options.log ?? ((line: string) => console.error(line));
  const memberSync = options.api && options.tokens
    ? createFeishuMemberSync({
      db: options.db,
      api: options.api,
      tokens: options.tokens,
      claims: options.claims ?? createFeishuSyncClaims(),
      log,
      ...(options.now ? { now: options.now } : {}),
      ...(options.onNotices ? { onNotices: options.onNotices } : {}),
    })
    : null;
  const ingress = createFeishuInboundWorker({
    db: options.db,
    cipher: options.cipher,
    environment: options.environment,
    leaseOwner,
    api: options.api ?? null,
    tokens: options.tokens ?? null,
    log,
    ...(options.now ? { now: options.now } : {}),
    ...(options.onNotices ? { onNotices: options.onNotices } : {}),
    // The hand-off's sync shares one deadline with the hand-off's own wait (well under the 60 s lease).
    ...(memberSync ? { syncMembers: (bindingId: string) => memberSync.syncPair(bindingId, { deadlineMs: options.memberSyncTimeoutMs ?? FEISHU_HANDOFF_MEMBER_SYNC_MS }) } : {}),
    ...(options.memberSyncTimeoutMs ? { memberSyncTimeoutMs: options.memberSyncTimeoutMs } : {}),
    attachments: Boolean(options.attachments),
  });
  const shared = feishuSharedInboundDependencies(options);
  const attachmentLeaseOwner = `feishu-inbound-attachment:${randomUUID()}`;
  const observeAttachment = (result: ExternalInboundAttachmentWorkerResult) => {
    // A reason code and the job id only: never a file name, key or message id.
    if (result.kind === "retry" || result.kind === "unavailable") log(`[feishu-bridge] inbound attachment_${result.kind} reason=${result.reason} job=${result.jobId}`);
  };
  // Feishu's files only (Slack's worker takes Slack's): the loop and processAttachmentOnce claim with this.
  const attachmentWork = options.attachments
    ? { db: options.db, leaseOwner: attachmentLeaseOwner, dependencies: options.attachments, provider: "feishu" }
    : null;
  const attachmentWorker = attachmentWork
    ? createExternalInboundAttachmentWorkerRuntime({
      ...attachmentWork,
      ...(options.attachmentIntervalMs ? { intervalMs: options.attachmentIntervalMs } : {}),
      onResult: observeAttachment,
      onError: (error: unknown) => {
        log(`[feishu-bridge] inbound attachment_tick_failed ${error instanceof Error ? error.name : "error"}`);
      },
    })
    : null;
  /** ② inbound: one attachment job (tests drive the worker with this; the loop runs it on its own timer). */
  const processAttachmentOnce = async (signal?: AbortSignal): Promise<ExternalInboundAttachmentWorkerResult> => {
    if (!attachmentWork) return { kind: "empty" };
    const result = await processExternalInboundAttachmentOnce({ ...attachmentWork, ...(signal ? { signal } : {}) });
    observeAttachment(result);
    return result;
  };

  /**
   * F4b: one maintenance pass (design 6.2, 4.4): each active pair's member sync when its 30-minute window
   * is free, and its daily chat check when due; then the unverified-pairs metric.
   */
  const maintainOnce = async (signal?: AbortSignal): Promise<{ synced: number; checked: number; unverified: number }> => {
    if (!memberSync) return { synced: 0, checked: 0, unverified: 0 };
    let synced = 0;
    let checked = 0;
    let unverified = 0;
    // Every active pair, a page at a time by id (Tenny #72 a2b03e9f): none is left unchecked however many.
    for (let afterId: string | null = null; !signal?.aborted;) {
      const pairs = await memberSync.activePairs(FEISHU_MEMBER_MAINTENANCE_BATCH, afterId);
      for (const bindingId of pairs) {
        if (signal?.aborted) break;
        const sync = await memberSync.syncPair(bindingId, signal ? { signal } : {});
        if (sync === "synced" || sync === "synced_partial") synced += 1;
        if (signal?.aborted) break;
        const check = await memberSync.checkPair(bindingId, signal ? { signal } : {});
        if (check === "checked") checked += 1;
      }
      if (signal?.aborted) break;
      unverified += await memberSync.countUnverified(pairs);
      if (pairs.length < FEISHU_MEMBER_MAINTENANCE_BATCH) {
        memberSync.reportUnverified(unverified);
        break;
      }
      afterId = pairs[pairs.length - 1]!;
    }
    return { synced, checked, unverified };
  };

  /** One pass: up to `batch` inbox heads, then up to `batch` shared Feishu events. */
  const runOnce = async (signal?: AbortSignal): Promise<{ ingress: FeishuIngressWorkResult[]; shared: number }> => {
    const ingressResults: FeishuIngressWorkResult[] = [];
    for (let i = 0; i < batch && !signal?.aborted; i += 1) {
      const result = await ingress.processOnce();
      if (result.kind === "empty") break;
      ingressResults.push(result);
    }
    let sharedCount = 0;
    for (let i = 0; i < batch && !signal?.aborted; i += 1) {
      const result = await processExternalInboundEventOnce({
        db: options.db,
        leaseOwner,
        dependencies: shared,
        providerScope: "feishu",
        ...(signal ? { signal } : {}),
      });
      if (result.kind === "empty" || result.kind === "disabled") break;
      sharedCount += 1;
    }
    return { ingress: ingressResults, shared: sharedCount };
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<unknown> | null = null;
  let controller: AbortController | null = null;
  const tick = () => {
    if (running) return;
    const tickController = new AbortController();
    controller = tickController;
    running = runOnce(tickController.signal)
      .catch((error: unknown) => {
        // A failure's class name only: an error from the database or Feishu can quote the data it was about.
        if (!tickController.signal.aborted) log(`[feishu-bridge] inbound tick_failed ${error instanceof Error ? error.name : "error"}`);
      })
      .finally(() => { running = null; controller = null; });
  };
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let maintaining: Promise<unknown> | null = null;
  let maintenanceController: AbortController | null = null;
  const maintenanceTick = () => {
    if (maintaining) return;
    const tickController = new AbortController();
    maintenanceController = tickController;
    maintaining = maintainOnce(tickController.signal)
      .catch((error: unknown) => {
        if (!tickController.signal.aborted) log(`[feishu-bridge] member_maintenance_failed ${error instanceof Error ? error.name : "error"}`);
      })
      .finally(() => { maintaining = null; maintenanceController = null; });
  };
  /** F5b: the members of `channelId`'s active Feishu pair, refreshed within the sync's window (outbound @ candidates). */
  const refreshChannelMembers = async (channelId: string) => {
    if (!memberSync) return;
    const [pair] = await options.db.select({ id: externalChannelBindings.id }).from(externalChannelBindings)
      .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
      .where(and(
        eq(externalChannelBindings.channelId, channelId),
        eq(externalChannelBindings.state, "active"),
        eq(externalAppRegistrations.provider, "feishu"),
      )).limit(1);
    if (pair) await memberSync.syncPair(pair.id);
  };
  let uninstallRefresher: (() => void) | null = null;
  let workersStopped = false;
  let workersStopPromise: Promise<void> | null = null;
  const stopWorkers = (): Promise<void> => {
    workersStopped = true;
    workersStopPromise ??= (async () => {
      if (timer) clearClockInterval(timer);
      if (maintenanceTimer) clearClockInterval(maintenanceTimer);
      timer = null;
      maintenanceTimer = null;
      controller?.abort();
      maintenanceController?.abort();
      await Promise.all([running?.catch(() => undefined), maintaining?.catch(() => undefined), attachmentWorker?.stop()]);
    })();
    return workersStopPromise;
  };
  return {
    runOnce,
    processAttachmentOnce,
    maintainOnce,
    memberSync,
    refreshChannelMembers,
    start() {
      if (timer) return;
      if (memberSync && !uninstallRefresher) uninstallRefresher = installFeishuMemberRefresher(refreshChannelMembers);
      if (workersStopped) return;
      tick();
      timer = setClockInterval(tick, intervalMs) as ReturnType<typeof setInterval>;
      timer.unref?.();
      attachmentWorker?.start();
      if (memberSync) {
        maintenanceTimer = setClockInterval(maintenanceTick, options.memberMaintenanceIntervalMs ?? FEISHU_MEMBER_MAINTENANCE_INTERVAL_MS) as ReturnType<typeof setInterval>;
        maintenanceTimer.unref?.();
      }
    },
    stopWorkers,
    async stop() {
      uninstallRefresher?.();
      uninstallRefresher = null;
      await stopWorkers();
    },
  };
}
