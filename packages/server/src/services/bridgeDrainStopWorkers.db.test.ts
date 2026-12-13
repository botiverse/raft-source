import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests,
  installOrdinaryMessageOutboundRuntime,
} from "./externalDeliveryOutboxService";
import { __resetExternalReactionCommandHandlerForTests } from "./externalReactionCommandRuntime";
import { __resetFeishuMemberRefreshForTests } from "./feishuBridgeMemberRefresh";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuBridgeServerRuntimeFromEnv } from "./feishuBridgeServerRuntime";
import { createSlackBridgeServerRuntimeFromEnv } from "./slackBridgeServerRuntime";

const SLACK_ENV: NodeJS.ProcessEnv = {
  SLACK_BRIDGE_ENVIRONMENT: "production",
  SLACK_BRIDGE_REGISTRATION_ID: "11111111-1111-4111-8111-111111111111",
  SLACK_BRIDGE_PROVIDER_APP_ID: "A_DRAIN_TEST",
  SLACK_BRIDGE_PROVIDER_OAUTH_CLIENT_ID: "drain-test-client",
  SLACK_BRIDGE_OAUTH_REDIRECT_URI: "https://raft.example/api/slack-bridge/oauth/callback",
  SLACK_BRIDGE_EVENTS_REQUEST_URL: "https://bridge.example/api/slack-bridge/events",
  SLACK_BRIDGE_SIGNING_SECRET: "signing-secret",
  SLACK_BRIDGE_OAUTH_CLIENT_SECRET: "oauth-client-secret",
  SLACK_BRIDGE_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SLACK_BRIDGE_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
  APP_URL: "https://raft.example/",
};

const FEISHU_ENV: NodeJS.ProcessEnv = {
  FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ k1: randomBytes(32).toString("base64") }),
  FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "k1",
  FEISHU_BRIDGE_ENVIRONMENT: "test",
  FEISHU_BRIDGE_EVENTS_BASE_URL: "https://api.raft.test/api/im-bridges/feishu/events",
};

function assertProviderAdmissionInstalled(provider: "slack" | "feishu") {
  assert.throws(
    () => installOrdinaryMessageOutboundRuntime({
      provider,
      authorizationResolver: async () => null,
      reconciliationMarkerMinter: () => "marker",
    }),
    /already installed/i,
  );
}

function assertProviderAdmissionNotInstalled(provider: "slack" | "feishu") {
  const uninstall = installOrdinaryMessageOutboundRuntime({
    provider,
    authorizationResolver: async () => null,
    reconciliationMarkerMinter: () => "marker",
  });
  uninstall();
}

afterEach(() => {
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  __resetExternalReactionCommandHandlerForTests();
  __resetFeishuMemberRefreshForTests();
});

test("Slack bridge stopWorkers stops polling loops while preserving HTTP outbound admission until stop()", async ({ db }) => {
  let lifecycleReceipts = 0;
  const runtime = await createSlackBridgeServerRuntimeFromEnv(SLACK_ENV, {
    db,
    lifecycleIntervalMs: 20,
    outboundWorkerIntervalMs: 20,
    inboundWorkerIntervalMs: 20,
    verifiedIngressWorkerIntervalMs: 20,
    inboundAttachmentWorkerIntervalMs: 20,
    reactionWorkerIntervalMs: 20,
    cardEditWorkerIntervalMs: 20,
    queueMetricsIntervalMs: 20,
    onLifecycleReceipt: () => { lifecycleReceipts += 1; },
  });
  assert.ok(runtime);

  runtime.start();
  try {
    assertProviderAdmissionInstalled("slack");

    // ECS drain start: stop polling loops only; HTTP admission stays installed.
    await runtime.stopWorkers();
    await runtime.stopWorkers();
    const receiptsAfterDrain = lifecycleReceipts;
    assertProviderAdmissionInstalled("slack");

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(lifecycleReceipts, receiptsAfterDrain, "no further lifecycle ticks after stopWorkers()");
  } finally {
    await runtime.stop();
  }

  // SIGTERM stop(): HTTP admission is cleanly uninstalled.
  assertProviderAdmissionNotInstalled("slack");
});

test("Feishu bridge stopWorkers stops polling loops while preserving outbound readiness and admission until stop()", async ({ db }) => {
  const runtime = createFeishuBridgeServerRuntimeFromEnv(FEISHU_ENV, {
    db,
    api: createFeishuOpenApi({ region: "feishu", originOverride: "http://127.0.0.1:1" }),
    storage: null,
    log: () => {},
  });
  assert.ok(runtime.inbound);
  assert.ok(runtime.outbound);

  runtime.inbound.start();
  runtime.outbound.start();
  try {
    assert.equal(runtime.outbound.isReady(), true);
    assertProviderAdmissionInstalled("feishu");

    // ECS drain start: stop polling loops only; readiness and admission remain intact.
    await Promise.all([runtime.inbound.stopWorkers(), runtime.outbound.stopWorkers()]);
    await Promise.all([runtime.inbound.stopWorkers(), runtime.outbound.stopWorkers()]);
    assert.equal(runtime.outbound.isReady(), true);
    assertProviderAdmissionInstalled("feishu");
  } finally {
    await Promise.all([runtime.inbound.stop(), runtime.outbound.stop()]);
  }

  // SIGTERM stop(): readiness is false and admission is uninstalled.
  assert.equal(runtime.outbound.isReady(), false);
  assertProviderAdmissionNotInstalled("feishu");
});
