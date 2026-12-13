import { randomBytes, randomUUID } from "node:crypto";

import type { Database } from "../db/index";
import { getDb } from "../db/index";
import type { messages } from "../db/schema";
import type { FeishuBridgeRouteDependencies } from "../routes/feishuBridge";
import { getAttachmentFileSizeLimitBytes } from "./attachmentUploadPolicy";
import type { ExternalInboundAttachmentWorkerDependencies } from "./externalInboundAttachmentWorkerService";
import { getFileUploadQuotaSummary } from "./fileUploadQuotaService";
import {
  createFeishuBridgeControlPlane,
  type FeishuBridgeCredentialRuntime,
  markFeishuInstallReauthRequired,
} from "./feishuBridgeControlPlane";
import { createFeishuDeliveryAdmin } from "./feishuBridgeDeliveryAdmin";
import { createFeishuIngressHandler } from "./feishuBridgeIngress";
import { createFeishuInboundRuntime } from "./feishuBridgeInboundRuntime";
import { createFeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import { createFeishuOpenApi, type FeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuBridgeOutboundRuntime } from "./feishuBridgeOutboundRuntime";
import { createFeishuReactionWorkerRuntime } from "./feishuBridgeReactionWorker";
import { installExternalReactionCommandHandler } from "./externalReactionCommandRuntime";
import { enqueueFeishuReactionAggregateTransition } from "./externalReactionSyncService";
import { feishuBridgeSecretCipherFromEnv } from "./feishuBridgeSecretCipher";
import { createFeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { createFeishuInboundAttachmentWorkerDependencies } from "./feishuInboundAttachmentAdapter";
import { getStorage, type StorageBackend } from "./storageService";
import { evaluateFeatureFlag, FEISHU_BRIDGE_FEATURE_FLAG_KEY } from "./featureFlagService";

// The Feishu bridge's settings runtime from the process env (design "飞书
// bridge MVP" v5, 1.2). Reading the state, disconnecting, unpairing and
// pausing always work (they need no secret). Connecting, replacing
// credentials, listing groups, pairing and resuming answer 503 (Slack is
// unaffected) unless all of these are set:
// - FEISHU_BRIDGE_SECRET_KEYS, FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: the
//   registration-secret keyring (feishuBridgeSecretCipher.ts);
// - FEISHU_BRIDGE_ENVIRONMENT: `test` or `production`;
// - FEISHU_BRIDGE_EVENTS_BASE_URL: the public https URL callbacks reach,
//   ending `/api/im-bridges/feishu/events` (a registration's callback URL is
//   it plus `/<endpointId>`).
// A partial or invalid configuration logs which variable is wrong (never a
// value) and leaves those operations off. The Open API origin is fixed in code
// (open.feishu.cn); only tests inject another.

export function createFeishuBridgeRouteDependenciesFromEnv(
  env: NodeJS.ProcessEnv,
  options: { db?: Database; api?: FeishuOpenApi; log?: (line: string) => void } = {},
): FeishuBridgeRouteDependencies {
  return createFeishuBridgeServerRuntimeFromEnv(env, options).routes;
}

export interface FeishuBridgeServerRuntime {
  routes: FeishuBridgeRouteDependencies;
  /** The inbound loops (F4); null when the keyring and environment are not fully configured. */
  inbound: ReturnType<typeof createFeishuInboundRuntime> | null;
  /** The outbound sender (F5): Raft messages to paired groups; null when not fully configured, as `inbound`. */
  outbound: ReturnType<typeof createFeishuBridgeOutboundRuntime> | null;
}

/**
 * The routes and the inbound loops, sharing one keyring, Open API client and
 * token cache. The inbound loops need the same full configuration as
 * connecting; without it the callback still stores events (F3), which wait.
 */
export function createFeishuBridgeServerRuntimeFromEnv(
  env: NodeJS.ProcessEnv,
  options: {
    db?: Database;
    api?: FeishuOpenApi;
    log?: (line: string) => void;
    onInboundMessageCommitted?: (input: { eventId: string; messageId: string }) => Promise<void> | void;
    /** ③ A Feishu person's reaction changed a Raft message's reactions. */
    onInboundReactionCommitted?: (input: { eventId: string; messageId: string }) => Promise<void> | void;
    onInboundNotices?: (notices: readonly (typeof messages.$inferSelect)[]) => Promise<void> | void;
    /**
     * Whether this process sends Feishu messages. Default: the outbound runtime below is running
     * (`outbound.isReady()`); a pair's first enable waits for it (F6b, peng #74).
     */
    isOutboundReady?: () => boolean;
    /** ② inbound: where Feishu files are stored as Raft attachments. Default: the attachment storage (getStorage). */
    storage?: StorageBackend | null;
  } = {},
): FeishuBridgeServerRuntime {
  const log = options.log ?? ((line: string) => console.error(line));
  const db = options.db ?? getDb();
  const isLaunchEnabled = async (serverId: string) =>
    (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId }, db)).enabled;
  const credentials = credentialRuntimeFromEnv(env, db, options.api, log);
  // ② inbound (#botiverse-raft-IM-bridge:#81): the Feishu inbound attachment adapter and worker, registered as the
  // Slack bridge registers its own: Feishu files only, stored under the recipient plan's file limit, while the
  // event's pair is current. Without attachment storage (uploads disabled) files keep their placeholders.
  const storage = !credentials ? null : options.storage === undefined ? getStorage() : options.storage;
  if (credentials && !storage) log("[feishu-bridge] inbound attachments unavailable: no attachment storage");
  const attachments: ExternalInboundAttachmentWorkerDependencies | null = credentials && storage
    ? createFeishuInboundAttachmentWorkerDependencies({
      db,
      cipher: credentials.cipher,
      api: credentials.api,
      tokens: credentials.tokens,
      storage,
      maximumFileSizeBytes: async (serverId, at) => {
        const quota = await getFileUploadQuotaSummary(serverId, at);
        return getAttachmentFileSizeLimitBytes(quota.plan, at);
      },
      // A refused App Secret marks the install, as the sender does (design 3.3).
      onCredentialsInvalid: async ({ authority, result }) => {
        await markFeishuInstallReauthRequired(db, {
          registrationId: authority.appRegistrationId,
          installId: authority.installId,
          connectionEpoch: authority.connectionEpoch,
          appSecretRowId: result.appSecretRowId,
          appSecretRevision: result.appSecretRevision,
          reasonCode: result.reasonCode,
          now: new Date(),
        });
      },
    })
    : null;
  const inbound = credentials
    ? createFeishuInboundRuntime({
      db,
      cipher: credentials.cipher,
      environment: credentials.environment,
      api: credentials.api,
      tokens: credentials.tokens,
      attachments,
      log,
      ...(options.onInboundMessageCommitted ? { onMessageCommitted: options.onInboundMessageCommitted } : {}),
      ...(options.onInboundReactionCommitted ? { onReactionCommitted: options.onInboundReactionCommitted } : {}),
      ...(options.onInboundNotices ? { onNotices: options.onInboundNotices } : {}),
    })
    : null;
  const sender = credentials
    ? createFeishuBridgeOutboundRuntime({
      db,
      api: credentials.api,
      tokens: credentials.tokens,
      // Feishu never sends the marker (5.6 reconciles by uuid); the outbox needs a unique one per delivery.
      reconciliationKey: randomBytes(32),
      log,
      ...(options.onInboundNotices ? { onNotices: options.onInboundNotices } : {}),
    })
    : null;
  // ③ (#botiverse-raft-IM-bridge:#81): Raft reactions to Feishu run with the sender: queued while it runs, sent by
  // their own worker.
  const reactions = credentials
    ? createFeishuReactionWorkerRuntime({
      db,
      api: credentials.api,
      tokens: credentials.tokens,
      leaseOwner: `feishu-reaction:${randomUUID()}`,
      log,
      onError: (error) => log(`[feishu-bridge] reaction worker tick failed: ${error instanceof Error ? error.name : "error"}`),
    })
    : null;
  let uninstallReactions: (() => void) | null = null;
  let outboundWorkersStopped = false;
  let outboundWorkersStopPromise: Promise<void> | null = null;
  const outbound: FeishuBridgeServerRuntime["outbound"] = sender && reactions
    ? {
      ...sender,
      start() {
        sender.start();
        if (!uninstallReactions) {
          uninstallReactions = installExternalReactionCommandHandler("feishu", enqueueFeishuReactionAggregateTransition);
          if (!outboundWorkersStopped) reactions.start();
        }
      },
      stopWorkers() {
        outboundWorkersStopped = true;
        outboundWorkersStopPromise ??= Promise.all([reactions.stop(), sender.stopWorkers()]).then(() => undefined);
        return outboundWorkersStopPromise;
      },
      async stop() {
        uninstallReactions?.();
        uninstallReactions = null;
        outboundWorkersStopped = true;
        outboundWorkersStopPromise ??= Promise.all([reactions.stop(), sender.stopWorkers()]).then(() => undefined);
        await Promise.all([outboundWorkersStopPromise, sender.stop()]);
      },
    }
    : null;
  // A pair's first enable waits for this process to send to Feishu (F6b, peng #74): F5's outbound runtime
  // started and its admission installed. A caller may say otherwise (tests).
  const outboundReady = options.isOutboundReady ?? (() => outbound?.isReady() ?? false);
  return {
    routes: {
      // F6b: preflight and first enable read groups through the inbound runtime's member sync (one
      // `chat-read` lock and claim store per process).
      controlPlane: createFeishuBridgeControlPlane({
        db,
        credentials,
        pairChecks: inbound?.memberSync ?? null,
        memberNotes: inbound?.memberSync ?? null,
        outboundReady,
      }),
      deliveries: createFeishuDeliveryAdmin({ db }),
      isLaunchEnabled: ({ serverId }) => isLaunchEnabled(serverId),
      // The event callback needs only the keyring (to open the Encrypt Key and token, and seal payloads).
      ingress: createFeishuIngressHandler({
        db,
        cipher: credentials?.cipher ?? null,
        limiter: createFeishuIngressLimiter(),
        isLaunchEnabled,
      }),
    },
    inbound,
    outbound,
  };
}

/** The keyring, callback base and Feishu API; null (connect, pair and the rest answer 503) when not fully configured. */
function credentialRuntimeFromEnv(
  env: NodeJS.ProcessEnv,
  db: Database,
  api: FeishuOpenApi | undefined,
  log: (line: string) => void,
): FeishuBridgeCredentialRuntime | null {
  const cipherConfig = feishuBridgeSecretCipherFromEnv(env);
  if (cipherConfig.kind === "absent") return null;
  if (cipherConfig.kind === "invalid") {
    log(`[feishu-bridge] credentials unavailable: ${cipherConfig.reason}`);
    return null;
  }
  const environment = env.FEISHU_BRIDGE_ENVIRONMENT?.trim();
  if (environment !== "test" && environment !== "production") {
    log("[feishu-bridge] credentials unavailable: FEISHU_BRIDGE_ENVIRONMENT must be test or production");
    return null;
  }
  const eventsBaseUrl = env.FEISHU_BRIDGE_EVENTS_BASE_URL?.trim() ?? "";
  let validUrl = false;
  try {
    const url = new URL(eventsBaseUrl);
    validUrl = url.protocol === "https:" && !url.search && !url.hash && !url.username && !url.password
      && url.pathname.replace(/\/+$/u, "").endsWith("/api/im-bridges/feishu/events");
  } catch {
    validUrl = false;
  }
  if (!validUrl) {
    log("[feishu-bridge] credentials unavailable: FEISHU_BRIDGE_EVENTS_BASE_URL must be an https URL ending /api/im-bridges/feishu/events");
    return null;
  }
  const openApi = api ?? createFeishuOpenApi({ region: "feishu" });
  return {
    environment,
    eventsBaseUrl,
    cipher: cipherConfig.cipher,
    api: openApi,
    tokens: createFeishuTenantTokenCache({ db, cipher: cipherConfig.cipher, api: openApi }),
  };
}
