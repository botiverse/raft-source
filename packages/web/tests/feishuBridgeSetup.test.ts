// Settings › IM bridges › Feishu (design "飞书 bridge MVP" 1.1-1.3): the
// card's steps, its form checks, and its client for
// /api/im-bridges/feishu/provisioning (components/settings/feishuBridgeSetup.ts,
// feishuBridgeProvisioningApi.ts). The card itself is in
// feishuBridgeCard.behavior.test.tsx.
import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { test } from "vitest";
import type { FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import {
  feishuBridgeConnectErrors,
  feishuBridgeReplaceErrors,
  feishuBridgeStage,
  feishuBridgeStepNumber,
} from "../src/components/settings/feishuBridgeSetup";
import {
  createFeishuBridgeProvisioningClient,
  feishuBridgeErrorMessageId,
  feishuBridgeRetryAfterSeconds,
  isFeishuBridgeAuthorityRefused,
  isFeishuBridgeStaleForm,
} from "../src/components/settings/feishuBridgeProvisioningApi";

const REGISTRATION_ID = "5b0c7a52-9a35-4d55-8d3e-3f3f6e0c1a01";

function response(overrides: Partial<NonNullable<FeishuBridgeProvisioningResponse["connection"]>> | null, viewer: "manager" | "member" = "manager"): FeishuBridgeProvisioningResponse {
  return {
    protocolVersion: 1,
    viewer,
    connection: overrides === null ? null : {
      registrationId: REGISTRATION_ID,
      appId: "cli_test01",
      tenantName: "Acme",
      installState: "active",
      connectionEpoch: 1,
      callbackUrl: viewer === "manager" ? "https://api.example.test/api/im-bridges/feishu/events/endpoint-1" : null,
      callbackVerifiedAt: null,
      credentials: [],
      ...overrides,
    },
    pairs: [],
  };
}

test("no connection: the person moves between building the app and entering credentials", () => {
  assert.deepEqual(feishuBridgeStage(response(null), "build"), { kind: "setup", step: "build" });
  assert.deepEqual(feishuBridgeStage(response(null), "credentials"), { kind: "setup", step: "credentials" });
  assert.equal(feishuBridgeStepNumber({ kind: "setup", step: "build" }), 1);
  assert.equal(feishuBridgeStepNumber({ kind: "setup", step: "credentials" }), 2);
});

test("connected: the callback step until Feishu verifies the URL, then connected", () => {
  // The person's own choice no longer matters once the server has a connection.
  assert.deepEqual(feishuBridgeStage(response({}), "build"), { kind: "callback" });
  assert.equal(feishuBridgeStepNumber({ kind: "callback" }), 3);
  assert.deepEqual(feishuBridgeStage(response({ callbackVerifiedAt: "2026-12-02T03:00:00.000Z" }), "build"), { kind: "connected" });
  // A member never sees the callback (the server sends none): their card is the connection.
  assert.deepEqual(feishuBridgeStage(response({}, "member"), "build"), { kind: "connected" });
});

test("connect form: App ID shape, every credential required and at most 256 bytes", () => {
  const good = { appId: "cli_a1b2", appSecret: "s", encryptKey: "k", verificationToken: "t" };
  assert.deepEqual(feishuBridgeConnectErrors(good), {});
  assert.deepEqual(feishuBridgeConnectErrors({ ...good, appId: "" }), { appId: "settings.feishuBridge.field.required" });
  assert.deepEqual(feishuBridgeConnectErrors({ ...good, appId: "app_123" }), { appId: "settings.feishuBridge.field.appIdInvalid" });
  assert.deepEqual(feishuBridgeConnectErrors({ ...good, appSecret: "", verificationToken: "" }), {
    appSecret: "settings.feishuBridge.field.required",
    verificationToken: "settings.feishuBridge.field.required",
  });
  // Bytes, not characters: 86 three-byte characters are 258 bytes.
  assert.deepEqual(feishuBridgeConnectErrors({ ...good, encryptKey: "钥".repeat(86) }), { encryptKey: "settings.feishuBridge.field.tooLong" });
  assert.deepEqual(feishuBridgeConnectErrors({ ...good, encryptKey: "k".repeat(256) }), {});
});

test("replace form: empty fields keep the stored value, but one must be filled in", () => {
  assert.deepEqual(feishuBridgeReplaceErrors({ appSecret: "", encryptKey: "", verificationToken: "" }), { none: true });
  assert.deepEqual(feishuBridgeReplaceErrors({ appSecret: "new", encryptKey: "", verificationToken: "" }), {});
  assert.deepEqual(feishuBridgeReplaceErrors({ appSecret: "", encryptKey: "x".repeat(257), verificationToken: "" }), {
    encryptKey: "settings.feishuBridge.field.tooLong",
  });
});

function recordingClient(answer: unknown) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const reply = async () => ({ data: answer });
  return {
    calls,
    http: {
      get: (url: string) => { calls.push({ method: "get", url }); return reply(); },
      post: (url: string, body?: unknown) => { calls.push({ method: "post", url, body }); return reply(); },
      put: (url: string, body?: unknown) => { calls.push({ method: "put", url, body }); return reply(); },
    },
  };
}

test("the client sends each request to its route and parses the answer strictly", async () => {
  const { calls, http } = recordingClient(response({}));
  const client = createFeishuBridgeProvisioningClient(http);
  const connected = await client.connect({ appId: "cli_a1", appSecret: "secret-1", encryptKey: "key-1", verificationToken: "token-1" });
  assert.equal(connected.connection?.appId, "cli_test01");
  await client.disconnect({ registrationId: REGISTRATION_ID, connectionEpoch: 2 });
  assert.deepEqual(calls, [
    { method: "post", url: "/im-bridges/feishu/provisioning/credentials", body: { appId: "cli_a1", appSecret: "secret-1", encryptKey: "key-1", verificationToken: "token-1" } },
    { method: "post", url: "/im-bridges/feishu/provisioning/disconnect", body: { expectedRegistrationId: REGISTRATION_ID, expectedConnectionEpoch: 2 } },
  ]);

  // An answer carrying anything else (a credential, say) is refused, never shown.
  const leaky = recordingClient({ ...response({}), appSecret: "secret-1" });
  await assert.rejects(createFeishuBridgeProvisioningClient(leaky.http).load());
});

test("replacing sends only the credentials the person filled in, with the connection they saw", async () => {
  const { calls, http } = recordingClient(response({}));
  await createFeishuBridgeProvisioningClient(http).replaceCredentials(
    { registrationId: REGISTRATION_ID, connectionEpoch: 3 },
    { appSecret: "", encryptKey: "key-2", verificationToken: "" },
  );
  assert.deepEqual(calls, [{
    method: "put",
    url: "/im-bridges/feishu/provisioning/credentials",
    body: { expectedRegistrationId: REGISTRATION_ID, expectedConnectionEpoch: 3, encryptKey: "key-2" },
  }]);
});

function refusal(status: number, data: unknown, headers: Record<string, string> = {}): AxiosError {
  const error = new AxiosError("refused", "ERR_BAD_REQUEST");
  error.response = { status, statusText: "", headers, config: { headers: new AxiosHeaders() }, data };
  return error;
}

test("a refusal shows Raft's own sentence for its code, never the server's text", () => {
  assert.equal(feishuBridgeErrorMessageId(refusal(409, { code: "feishu_app_already_registered", error: "server text" })), "settings.feishuBridge.error.appAlreadyRegistered");
  assert.equal(feishuBridgeErrorMessageId(refusal(409, { code: "channel_already_bridged" })), "settings.feishuBridge.error.channelAlreadyBridged");
  assert.equal(feishuBridgeErrorMessageId(refusal(409, { code: "feishu_chat_already_paired" })), "settings.feishuBridge.error.chatAlreadyPaired");
  assert.equal(feishuBridgeErrorMessageId(refusal(429, { code: "feishu_credentials_rate_limited" })), "settings.feishuBridge.error.rateLimited");
  // A 429 from anything in front of the API (no Feishu code) still says to wait.
  assert.equal(feishuBridgeErrorMessageId(refusal(429, "Too Many Requests")), "settings.feishuBridge.error.rateLimited");
  // Unknown codes and inherited object keys fall back to the generic sentence.
  assert.equal(feishuBridgeErrorMessageId(refusal(400, { code: "toString" })), "settings.feishuBridge.error.generic");
  assert.equal(feishuBridgeErrorMessageId(new Error("network")), "settings.feishuBridge.error.generic");
});

test("a stale form is told apart from a conflict with another owner; a 429 carries its wait", () => {
  for (const code of ["feishu_state_changed", "feishu_not_connected", "feishu_already_connected"]) {
    assert.equal(isFeishuBridgeStaleForm(refusal(409, { code })), true, code);
  }
  for (const code of ["feishu_app_already_registered", "feishu_app_reserved_elsewhere", "channel_already_bridged", "feishu_chat_already_paired"]) {
    assert.equal(isFeishuBridgeStaleForm(refusal(409, { code })), false, code);
  }
  assert.equal(isFeishuBridgeAuthorityRefused(refusal(403, { code: "feishu_bridge_not_authorized" })), true);
  assert.equal(isFeishuBridgeAuthorityRefused(refusal(403, { code: "feishu_bridge_disabled" })), false);
  assert.equal(feishuBridgeRetryAfterSeconds(refusal(429, { code: "feishu_credentials_rate_limited" }, { "retry-after": "90" })), 90);
  assert.equal(feishuBridgeRetryAfterSeconds(refusal(429, { code: "feishu_credentials_rate_limited" })), null);
  assert.equal(feishuBridgeRetryAfterSeconds(refusal(429, {}, { "retry-after": "soon" })), null);
  assert.equal(feishuBridgeRetryAfterSeconds(refusal(409, {}, { "retry-after": "90" })), null);
});
