// The Feishu bridge's control plane against the fake Feishu server (F1), for
// tests: a generated test keyring (never a real key), the Open API pointed at
// the fake, an in-memory token cache, and a rate limiter that admits unless a
// test passes its own.
import { randomBytes } from "node:crypto";

import type { Database } from "../db/index";
import { createFeishuBridgeControlPlane, type FeishuBridgeControlPlane } from "../services/feishuBridgeControlPlane";
import type { FeishuCredentialAdmission } from "../services/feishuBridgeCredentialRateLimit";
import type { FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuMemberSync, type FeishuMemberSync } from "../services/feishuBridgeMemberSync";
import { createFeishuSyncClaims } from "../services/feishuBridgeSyncClaims";
import { createFeishuOpenApi, type FeishuOpenApi } from "../services/feishuBridgeOpenApi";
import { createFeishuBridgeSecretCipher, type FeishuBridgeSecretCipher } from "../services/feishuBridgeSecretCipher";
import { createFeishuTenantTokenCache, type FeishuTenantTokenCache } from "../services/feishuBridgeTenantToken";

export const FEISHU_TEST_EVENTS_BASE_URL = "https://api.raft.test/api/im-bridges/feishu/events";

export function feishuTestCipher(keys: ReadonlyMap<string, Buffer> = new Map([["k1", randomBytes(32)]]), activeKeyId = "k1"): FeishuBridgeSecretCipher {
  return createFeishuBridgeSecretCipher({ keys, activeKeyId });
}

export interface FeishuTestRuntime {
  cipher: FeishuBridgeSecretCipher;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
  controlPlane: FeishuBridgeControlPlane;
  memberSync: FeishuMemberSync;
}

export function createFeishuTestRuntime(db: Database, fake: FakeFeishuServer, options: {
  cipher?: FeishuBridgeSecretCipher;
  admit?: (input: { serverId: string; userId: string }) => Promise<FeishuCredentialAdmission>;
  tokens?: FeishuTenantTokenCache;
  /** F6b: whether Feishu outbound counts as installed for a first enable (default true); a function is asked each time. */
  outboundReady?: boolean | (() => boolean);
  admitPairCheck?: (input: { serverId: string }) => Promise<FeishuCredentialAdmission>;
  /** F6b: wrap the member sync's pending-pair check (a test's failure injection). */
  wrapPairChecks?: (memberSync: FeishuMemberSync) => Pick<FeishuMemberSync, "checkPendingPair">;
} = {}): FeishuTestRuntime {
  const cipher = options.cipher ?? feishuTestCipher();
  const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const tokens = options.tokens ?? createFeishuTenantTokenCache({ db, cipher, api, nowMs: () => fake.now() });
  // F6b's preflight and enable read groups through a member sync of their own here (in a deployment, the
  // inbound runtime's: feishuBridgeServerRuntime.ts).
  const memberSync = createFeishuMemberSync({ db, api, tokens, claims: createFeishuSyncClaims({ nowMs: () => fake.now() }) });
  const outboundReady = options.outboundReady ?? true;
  const isOutboundReady = typeof outboundReady === "function" ? outboundReady : () => outboundReady;
  const controlPlane = createFeishuBridgeControlPlane({
    db,
    credentials: { environment: "test", eventsBaseUrl: FEISHU_TEST_EVENTS_BASE_URL, cipher, api, tokens },
    admitCredentialEntry: options.admit ?? (async () => ({ admitted: true })),
    admitPairCheck: options.admitPairCheck ?? (async () => ({ admitted: true })),
    pairChecks: options.wrapPairChecks ? options.wrapPairChecks(memberSync) : memberSync,
    memberNotes: memberSync,
    outboundReady: isOutboundReady,
  });
  return { cipher, api, tokens, controlPlane, memberSync };
}

export function fakeAppCredentials(fake: FakeFeishuServer) {
  return {
    appId: fake.app.appId,
    appSecret: fake.app.appSecret,
    encryptKey: `encrypt-${fake.app.appId}-key`,
    verificationToken: `token-${fake.app.appId}-value`,
  };
}
