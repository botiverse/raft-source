// The Feishu event callback over HTTP (POST /api/im-bridges/feishu/events/
// :endpointId; design "飞书 bridge MVP" v5, 2.1): the raw body reaches the
// signature check byte for byte, no session is needed, the unsigned path's
// failures are byte-identical on the wire (status, body and content type),
// a spoofed viewer header does not move the per-IP budget, and the route
// answers 503 without a runtime. The checks themselves:
// services/feishuBridgeIngress.db.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { getDb } from "../db/index";
import { externalAppIngressEndpoints, feishuIngressEvents } from "../db/schema";
import { resetFeishuCredentialRateLimitForTests } from "../services/feishuBridgeCredentialRateLimit";
import {
  createFakeFeishuServer,
  createFeishuEventSender,
  encryptFeishuPayload,
  type FakeFeishuServer,
  type FeishuCallbackRequest,
} from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuIngressHandler, FEISHU_INGRESS_REJECTED, FEISHU_INGRESS_UNAVAILABLE } from "../services/feishuBridgeIngress";
import { createFeishuIngressLimiter, FEISHU_INGRESS_UNSIGNED_IP_LIMIT } from "../services/feishuBridgeIngressRateLimit";
import { createFeishuTestRuntime, fakeAppCredentials, feishuTestCipher } from "../test/feishuBridgeFixture";
import { createApiTest } from "../test/integration/apiTest";
import type { FeishuBridgeRouteDependencies } from "./feishuBridge";

const PATH = "/api/im-bridges/feishu/events";
const CHAT = "oc_http01";
const cipher = feishuTestCipher();
const state: { fake: FakeFeishuServer | null } = { fake: null };

const test = createApiTest({
  feishuBridgeFactory: (): FeishuBridgeRouteDependencies => {
    const runtime = () => createFeishuTestRuntime(getDb(), state.fake!, { cipher });
    const ingress = createFeishuIngressHandler({
      db: getDb(), cipher, limiter: createFeishuIngressLimiter(), isLaunchEnabled: async () => true, log: () => undefined,
    });
    return {
      controlPlane: new Proxy({} as FeishuBridgeRouteDependencies["controlPlane"], { get: (_target, key) => Reflect.get(runtime().controlPlane, key) }),
      isLaunchEnabled: async () => true,
      ingress,
    };
  },
});
const unconfiguredTest = createApiTest();

beforeEach(async () => {
  state.fake = await createFakeFeishuServer();
  state.fake.addChat({ chatId: CHAT, name: "HTTP group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await state.fake?.close();
});

function post(baseUrl: string, endpointId: string, request: FeishuCallbackRequest, headers: Record<string, string> = {}) {
  return fetch(new URL(`${PATH}/${endpointId}`, baseUrl), {
    method: "POST",
    headers: { ...request.headers, ...headers },
    body: new Uint8Array(request.rawBody),
  });
}

test("over HTTP: a signed event is stored; unsigned failures are identical on the wire; a spoofed viewer header does not reset the IP budget", async ({ seed, app }) => {
  const db = getDb();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const runtime = createFeishuTestRuntime(db, state.fake!, { cipher });
  const credentials = fakeAppCredentials(state.fake!);
  const as = { serverId: server.id, requestingUserId: owner.id };
  const { response } = await runtime.controlPlane.connect({ ...as, request: { ...credentials } });
  await runtime.controlPlane.pair({ ...as, raftChannelId: channel.id, feishuChatId: CHAT });
  const [endpoint] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, response.connection!.registrationId));
  const sender = createFeishuEventSender({ encryptKey: credentials.encryptKey, verificationToken: credentials.verificationToken, appId: credentials.appId, tenantKey: state.fake!.app.tenantKey });

  const stored = await post(app.baseUrl, endpoint!.id, sender.request(sender.messageReceived({ messageId: "om_http01", chatId: CHAT, senderOpenId: "ou_h1", content: { text: "over http" } })));
  assert.equal(stored.status, 200, await stored.clone().text());
  assert.equal(stored.headers.get("cache-control"), "no-store");
  assert.equal((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_http01"))).length, 1);

  const challenge = await post(app.baseUrl, endpoint!.id, sender.request(sender.urlVerification("http-challenge"), { unsigned: true }));
  assert.equal(challenge.status, 200);
  assert.deepEqual(await challenge.json(), { challenge: "http-challenge" });

  const failures = [
    sender.request(sender.urlVerification("c", { token: "wrong" }), { unsigned: true }),
    { headers: { "content-type": "application/json" }, rawBody: Buffer.from(JSON.stringify({ encrypt: encryptFeishuPayload("not json", credentials.encryptKey) })) },
    { headers: { "content-type": "application/json" }, rawBody: Buffer.from(JSON.stringify({ encrypt: "AAAA" })) },
    sender.request(sender.urlVerification("x".repeat(4097)), { unsigned: true }),
  ];
  const wire: string[] = [];
  for (const request of failures) {
    const answer = await post(app.baseUrl, endpoint!.id, request);
    wire.push(JSON.stringify([answer.status, answer.headers.get("content-type"), await answer.text()]));
  }
  assert.equal(new Set(wire).size, 1, wire.join("\n"));
  assert.equal(JSON.parse(wire[0]!)[2], FEISHU_INGRESS_REJECTED);

  // The unsigned per-IP budget: a client-sent viewer header (no CloudFront origin secret) is not believed. A fresh
  // endpoint id each time, so the endpoint's own 10-a-minute window is not what stops them.
  let limited = false;
  for (let index = 0; index < FEISHU_INGRESS_UNSIGNED_IP_LIMIT + 5 && !limited; index += 1) {
    const answer = await post(app.baseUrl, randomUUID(), sender.request(sender.urlVerification("c"), { unsigned: true }), {
      "cloudfront-viewer-address": `198.51.100.${index % 250}:443`,
    });
    limited = answer.status === 429;
    if (limited) assert.ok(Number(answer.headers.get("retry-after")) >= 1);
  }
  assert.ok(limited, "spoofed viewer addresses share one budget");
});

unconfiguredTest("without a Feishu runtime the callback answers 503 with its fixed body", async ({ app }) => {
  const answer = await fetch(new URL(`${PATH}/00000000-0000-4000-8000-000000000000`, app.baseUrl), {
    method: "POST", headers: { "content-type": "application/json" }, body: "{\"encrypt\":\"AAAA\"}",
  });
  assert.equal(answer.status, 503);
  assert.equal(await answer.text(), FEISHU_INGRESS_UNAVAILABLE);
});
