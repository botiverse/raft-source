// slock_long_connections_by_ingress{kind="app"} (#371 relay sizing): a
// Socket.IO client counts once, with the ingress and country of its handshake,
// from connection to disconnect.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { vi } from "vitest";

import { ORIGIN_VERIFY_HEADER_VALUES_ENV } from "../lib/requestIngress";
import { longConnectionsByIngress } from "../metrics";
import { seedThreadFixture } from "../routes/channels.api.fixtures";
import { createApiTest } from "../test/integration/apiTest";

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { io: clientIo } = requireWeb("socket.io-client");
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const SECRET = "0123456789abcdef0123456789abcdef";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function gauge(ingress: string, country: string): Promise<number> {
  const metric = await longConnectionsByIngress.get();
  return metric.values
    .filter((value) => value.labels.kind === "app" && value.labels.ingress === ingress && value.labels.country === country)
    .reduce((sum, value) => sum + value.value, 0);
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function connect(baseUrl: string, auth: { token: string; serverId: string }, extraHeaders: Record<string, string>) {
  const socket = clientIo(baseUrl, { auth, transports: ["websocket"], extraHeaders, autoConnect: false, reconnection: false });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no connect")), 4_000);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
    socket.once("connect_error", (error: Error) => { clearTimeout(timer); reject(error); });
    socket.connect();
  });
  return socket;
}

test("an app socket counts under its handshake's ingress and CloudFront country, and stops counting at disconnect", async ({ app }) => {
  vi.stubEnv(ORIGIN_VERIFY_HEADER_VALUES_ENV, SECRET);
  const f = await seedThreadFixture(app.baseUrl);
  const before = await gauge("cloudfront", "HK");
  const socket = await connect(app.baseUrl, { token: f.ownerToken, serverId: f.serverId }, {
    "x-origin-verify": SECRET,
    "cloudfront-viewer-country": "HK",
  });
  try {
    await waitFor(async () => (await gauge("cloudfront", "HK")) === before + 1, "the connect increment");
  } finally {
    socket.disconnect();
  }
  await waitFor(async () => (await gauge("cloudfront", "HK")) === before, "the disconnect decrement");
});

test("an app socket with no usable country counts as none", async ({ app }) => {
  vi.stubEnv(ORIGIN_VERIFY_HEADER_VALUES_ENV, SECRET);
  const f = await seedThreadFixture(app.baseUrl);
  const auth = { token: f.ownerToken, serverId: f.serverId };
  const cloudfrontNone = await gauge("cloudfront", "none");
  const directNone = await gauge("direct", "none");
  // Our CloudFront without a country header, and a spoofed country without the secret.
  const viaCloudFront = await connect(app.baseUrl, auth, { "x-origin-verify": SECRET });
  const spoofed = await connect(app.baseUrl, auth, { "cloudfront-viewer-country": "CN" });
  try {
    await waitFor(async () => (await gauge("cloudfront", "none")) === cloudfrontNone + 1, "the cloudfront/none increment");
    await waitFor(async () => (await gauge("direct", "none")) === directNone + 1, "the direct/none increment");
    assert.equal(await gauge("direct", "CN"), 0, "a spoofed country is never a label");
  } finally {
    viaCloudFront.disconnect();
    spoofed.disconnect();
  }
  await waitFor(async () => (await gauge("cloudfront", "none")) === cloudfrontNone && (await gauge("direct", "none")) === directNone, "the decrements");
});
