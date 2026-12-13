import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));
// The test address below fails `connect()` synchronously (as ENETUNREACH does on
// an IPv4-only host). It is not public, so only this file lets it past vetting.
const SYNC_FAILING_V6 = "ff02::1";
vi.mock("./appWebhookConfigService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./appWebhookConfigService")>();
  return {
    ...actual,
    isPublicWebhookAddress: (address: string) => address === "ff02::1" || actual.isPublicWebhookAddress(address),
  };
});
const httpsOptions = vi.hoisted(() => [] as Array<{ lookup?: unknown }>);
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  const request = ((options: { lookup?: unknown }, callback: never) => {
    httpsOptions.push(options);
    return actual.request(options as never, callback);
  }) as typeof actual.request;
  return { ...actual, request, default: { ...actual, request } };
});

import {
  WebhookPostError,
  createAppWebhookPinnedLookup,
  pickPinnedWebhookAddress,
  postPublicHttps,
} from "./appNotificationDeliveryService";

afterEach(() => {
  dnsLookup.mockReset();
  httpsOptions.length = 0;
});

function pinnedAddressOf(options: { lookup?: unknown }): Promise<unknown[]> {
  const lookup = options.lookup as ReturnType<typeof createAppWebhookPinnedLookup>;
  return new Promise((resolve) => lookup("hooks.example.com", { all: false }, (...args) => resolve(args)));
}

test("pinning prefers the A record among vetted A+AAAA answers", () => {
  const v6 = { address: "2606:4700:4700::1111", family: 6 };
  const v4 = { address: "203.0.113.10", family: 4 };
  assert.equal(pickPinnedWebhookAddress([v6, v4]), v4);
  assert.equal(pickPinnedWebhookAddress([v4, v6]), v4);
  // IPv6-only hosts keep their first (vetted) answer.
  assert.equal(pickPinnedWebhookAddress([v6]), v6);
  assert.throws(() => pickPinnedWebhookAddress([]));
});

test("the pinned lookup calls back asynchronously, like dns.lookup", async () => {
  const pinned = { address: "203.0.113.10", family: 4 };
  const lookup = createAppWebhookPinnedLookup(pinned);
  const calls: unknown[][] = [];
  lookup("hooks.example.com", { all: false }, (...args) => { calls.push(args); });
  lookup("hooks.example.com", 0, (...args) => { calls.push(args); });
  lookup("hooks.example.com", { all: true }, (...args) => { calls.push(args); });
  assert.equal(calls.length, 0, "callback must not run synchronously");
  await new Promise<void>((resolve) => process.nextTick(resolve));
  assert.deepEqual(calls, [
    [null, pinned.address, pinned.family],
    [null, pinned.address, pinned.family],
    [null, [pinned]],
  ]);
});

test("an AAAA-only host that fails to connect is a delivery failure, not an unhandled error", async () => {
  dnsLookup.mockResolvedValue([{ address: SYNC_FAILING_V6, family: 6 }]);
  const unhandled: unknown[] = [];
  const onUncaught = (error: unknown) => { unhandled.push(error); };
  process.on("uncaughtException", onUncaught);
  try {
    await assert.rejects(
      postPublicHttps({ endpointUrl: "https://hooks.example.com/raft", body: "{}", headers: {}, timeoutMs: 1500 }),
      (error: unknown) => error instanceof WebhookPostError,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assert.deepEqual(unhandled, []);
});

test("an A+AAAA host is dialled on its A record", async () => {
  dnsLookup.mockResolvedValue([
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "8.8.8.8", family: 4 },
  ]);
  // Port 1 never answers HTTPS: the post fails, but only the pinned address matters here.
  await assert.rejects(
    postPublicHttps({ endpointUrl: "https://hooks.example.com:1/raft", body: "{}", headers: {}, timeoutMs: 300 }),
    (error: unknown) => error instanceof WebhookPostError,
  );
  assert.equal(httpsOptions.length, 1);
  assert.deepEqual(await pinnedAddressOf(httpsOptions[0]!), [null, "8.8.8.8", 4]);
});

test("preferring IPv4 does not widen vetting: one non-public answer refuses the host", async () => {
  dnsLookup.mockResolvedValue([
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "127.0.0.1", family: 4 },
  ]);
  await assert.rejects(
    postPublicHttps({ endpointUrl: "https://hooks.example.com/raft", body: "{}", headers: {}, timeoutMs: 300 }),
    /private or special-use/,
  );
  assert.equal(httpsOptions.length, 0);
});

test("a webhook is dialled on its endpoint's port (443 when it names none)", async () => {
  dnsLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  for (const [endpointUrl, port] of [["https://hooks.example.com:1/raft", 1], ["https://hooks.example.com/raft", 443]] as const) {
    httpsOptions.length = 0;
    const post = postPublicHttps({ endpointUrl, body: "{}", headers: {}, timeoutMs: 1 });
    await assert.rejects(post, (error: unknown) => error instanceof WebhookPostError);
    assert.equal((httpsOptions[0] as { port?: number }).port, port, endpointUrl);
  }
});
